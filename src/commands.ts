// MIT License
// Copyright (c) 2024 rory Walsh
// See the LICENSE file for details.

import * as vscode from 'vscode';
import { ExtensionUtils } from './extensionUtils';
import { DEFAULT_CABBAGE_MANUFACTURER, readProInfo } from './cabbageResourcePath';
import * as cp from "child_process";
import { promisify } from 'util';
import { Settings } from './settings';
// @ts-ignore
import { setCabbageMode, getCabbageMode, setVSCode } from './cabbage/sharedState.js';
import * as path from 'path';
import { formatJsonText } from './utils/jsonFormat';
import {
    getWidgetsPath,
    parseCabbageJson as parseCabbageJSON,
    reconcileJsonDocument,
    reorderJsoncArrayValues,
    widgetMatchesId,
} from './utils/jsonc';
import { DetectedChannel, scanCabbageChannels } from './utils/channelScanner';
import {
    bottomOfWidgets,
    channelToWidget,
    fitFormHeight,
    inferWidgetType,
    layoutWidgets,
} from './utils/channelToWidget';
import {
    applyKitWidgetImportOverrides,
    buildKitImportOverrides,
    buildKitWidgetShims,
    BUILT_IN_WIDGET_CLASS_NAMES,
} from './utils/widgetKitExport';
import { scanForWidgetKits, WidgetKit } from './utils/widgetScan';
import {
    buildHiddenProps,
    buildKitWidgetSource,
    EditablePropEntry,
    flattenPropsForPicker,
    toKitPresetProps,
} from './utils/kitPreset';

function getPackageConfig(root: any, formWidget?: any): any {
    if (root && !Array.isArray(root) && typeof root === 'object' && root.package && typeof root.package === 'object') {
        return root.package;
    }
    if (formWidget && formWidget.package && typeof formWidget.package === 'object') {
        return formWidget.package;
    }
    return undefined;
}

/**
 * Resolve the pluginId from the root of the Cabbage JSON object, falling back
 * to the form widget for older documents that stored it there.
 */
function getPluginId(root: any, formWidget?: any): string | undefined {
    if (root && !Array.isArray(root) && typeof root === 'object' && typeof root.pluginId === 'string' && root.pluginId.trim()) {
        return root.pluginId;
    }
    if (formWidget && typeof formWidget.pluginId === 'string' && formWidget.pluginId.trim()) {
        return formWidget.pluginId;
    }
    return undefined;
}

/**
 * Update keys in a macOS bundle Info.plist using the system plutil tool.
 *
 * The plist <dict> is an alternating key/value list, so XML-to-object
 * round-tripping (xml2js) loses the pairing and produces an invalid plist.
 */
async function updateMacBundlePlist(
    plistPath: string,
    updates: { key: string; value: string }[],
): Promise<void> {
    const execFileAsync = promisify(cp.execFile);
    for (const { key, value } of updates) {
        try {
            await execFileAsync('plutil', ['-replace', key, '-string', value, plistPath]);
        } catch {
            await execFileAsync('plutil', ['-insert', key, '-string', value, plistPath]);
        }
    }
}

/**
 * Removes plaintext project resources after a Pro .cabz archive has been
 * created, leaving only the archive itself so the source CSD/UI cannot be
 * shipped accidentally alongside it.
 */
async function removePlaintextResources(resourcesDir: string, keepFilePath: string): Promise<number> {
    const keepResolved = path.resolve(keepFilePath);
    const entries = await fs.promises.readdir(resourcesDir);
    let removed = 0;
    for (const entry of entries) {
        const entryPath = path.resolve(resourcesDir, entry);
        if (entryPath === keepResolved) {
            continue;
        }
        await fs.promises.rm(entryPath, { recursive: true, force: true });
        removed++;
    }
    return removed;
}

export let cabbageStatusBarItem: vscode.StatusBarItem;
let cabbageStatusBarRunning = false;
import fs from 'fs';
import os from 'os';
import { reorderWidgets } from './utils/widgetSorter';
import { convertCabbage2ToCabbage3 } from './utils/cabbage2converter';
import { isCompatibleArch, readBinaryArch } from './utils/binaryArch';
import { readGlibcRequirements } from './utils/elfGlibc';
import { getJsSourceDirs } from './utils/cabbageSettings';
import { ensurePluginExtension, pluginNameFromPath } from './utils/pluginExportPath';
import { normalizePackageIncludeEntry, packageIncludeBase } from './utils/packageInclude';
import { runAllChecks, formatReport, summarize, ValidationEnv, PluginBinarySpec } from './validateInstallation';
// setupWebSocketServer no longer needed - using pipes

const CABBAGE_STATUS_ICON = '$(cabbage-logo)';

function isLightTheme(): boolean {
    const kind = vscode.window.activeColorTheme.kind;
    return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
}

function updateCabbageStatusBar(running: boolean) {
    if (!cabbageStatusBarItem) {
        return;
    }
    cabbageStatusBarRunning = running;
    cabbageStatusBarItem.text = `${CABBAGE_STATUS_ICON} ${running ? 'Stop' : 'Start'} Cabbage`;
    // charts.green is too dark to read on a light status bar, so fall back to
    // the theme's status bar foreground (white on a classic blue bar, dark on
    // the modern light bars).
    cabbageStatusBarItem.color = isLightTheme()
        ? new vscode.ThemeColor('statusBar.foreground')
        : new vscode.ThemeColor('charts.green');
    cabbageStatusBarItem.tooltip = running
        ? 'Cabbage server is running. Click to stop it.'
        : 'Cabbage server is stopped. Click to start it.';
    cabbageStatusBarItem.show();
}

/**
 * Result of processing the package.include entries.
 */
interface PackageIncludeResult {
    ok: boolean;
    filesCopied: number;
    warnings: number;
}

/**
 * The Commands class encapsulates the functionalities of the VSCode extension,
 * managing backend communications, document manipulations, UI interactions,
 * and processes related to the Cabbage extension.
 */
export class Commands {
    private static vscodeOutputChannel: vscode.OutputChannel;
    private static portNumber: number = 0;
    private static processes: (cp.ChildProcess | undefined)[] = [];
    private static lastSavedFileName: string | undefined;
    private static lastFileDialogDirectory: string | undefined;
    private static highlightDecorationType: vscode.TextEditorDecorationType;
    private static panel: vscode.WebviewPanel | undefined;
    // websocket communication removed; use stdin/stdout pipes via sendMessageToCabbageApp
    private static cabbageServerStarted: boolean | false;
    private static diagnosticCollection: vscode.DiagnosticCollection;
    private static diagnosticCollectionCsound: vscode.DiagnosticCollection;
    private static lastCsoundErrorMessage: string | undefined;
    private static compilationFailed: boolean = false;
    // Saves initiated by "compile from the UI" already trigger an explicit
    // compile. Suppress the automatic compile-on-save for that URI so the
    // document is not compiled twice.
    private static programmaticCompileUris = new Set<string>();
    private static panelRevealTimeout: NodeJS.Timeout | undefined;
    private static onEnterPerformanceModeTimeout: NodeJS.Timeout | undefined;
    private static editQueue: Promise<void> = Promise.resolve();
    private static widgetPropsDebounceTimer: NodeJS.Timeout | undefined;
    // Pending debounced widget-props update (single update or batch). The
    // debounce collapses rapid non-identity updates (drag moves), but
    // identity changes (channel renames via oldId) must never be collapsed
    // away or reordered — dropping an intermediate rename orphans the oldId
    // chain and the renamed widget gets duplicated.
    private static pendingWidgetProps: { kind: 'single', rawText: string, oldId: string | undefined } | { kind: 'batch', texts: string[] } | null = null;
    private static recordingStatusBarItem: vscode.StatusBarItem | undefined;
    private static recordingStartTime: number = 0;
    private static recordingTimer: NodeJS.Timeout | undefined;
    private static recordingFilepath: string | undefined;
    appendOutput: Boolean = true;

    /**
     * Reorders widgets in the active CSD file based on their visual hierarchy.
     * Grouped widgets are placed immediately after their parent GroupBox.
     */
    static async reorderWidgets() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showErrorMessage('No active editor found.');
            return;
        }

        const document = editor.document;
        const text = document.getText();

        // Find <Cabbage> section
        const cabbageRegex = /<Cabbage>([\s\S]*?)<\/Cabbage>/;
        const match = text.match(cabbageRegex);

        if (!match) {
            vscode.window.showErrorMessage('No <Cabbage> section found in the file.');
            return;
        }

        const jsonContent = match[1];

        try {
            // Parsing is JSONC-aware (comments are allowed).
            const { root, widgets } = parseCabbageJSON(jsonContent);
            const reorderedWidgets = reorderWidgets(widgets);

            // reorderWidgets returns the same widget objects in a new order.
            // Convert that to a new-position -> old-position map so the source
            // text of each widget (including comments inside it) can be moved.
            const order = reorderedWidgets.map(widget => widgets.indexOf(widget));
            if (order.some(index => index < 0)) {
                throw new Error('Unable to match reordered widgets to the original document');
            }

            // Get formatting settings from configuration
            const config = vscode.workspace.getConfiguration("cabbage");
            const indentSpaces = config.get("jsonIndentSpaces", 4);
            const maxLength = config.get("jsonMaxLength", 120);

            // Reorder the values in the existing text, then reformat with the
            // comment-preserving formatter. Comments between widgets stay in
            // their original positions; comments inside a widget move with it.
            const reorderedJson = reorderJsoncArrayValues(jsonContent, getWidgetsPath(root), order);
            const newJsonContent = formatJsonText(reorderedJson, { maxLength: maxLength, indent: indentSpaces });

            // Replace in editor
            const startPos = document.positionAt(match.index! + "<Cabbage>".length);
            const endPos = document.positionAt(match.index! + "<Cabbage>".length + jsonContent.length);

            await editor.edit(editBuilder => {
                editBuilder.replace(new vscode.Range(startPos, endPos), '\n' + newJsonContent + '\n');
            });

            vscode.window.showInformationMessage('Widgets reordered successfully.');

        } catch (error) {
            console.error('Error reordering widgets:', error);
            vscode.window.showErrorMessage('Failed to reorder widgets. Please ensure the Cabbage JSON is valid.');
        }
    }

    /**
     * Generates widgets for the Cabbage channels referenced in the orchestra.
     *
     * Scans the active .csd for cabbageGetValue / cabbageSetValue / cabbageGet
     * / cabbageSet calls, infers a widget type for each channel (honouring an
     * optional inline `@widget` hint) and lets the user pick which channels to
     * add before writing them into the <Cabbage> section.
     */
    static async generateUi() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showErrorMessage('Cabbage: No active editor found.');
            return;
        }

        const document = editor.document;
        const text = document.getText();
        const scan = scanCabbageChannels(text);
        const skippedSuffix = scan.skipped.length > 0
            ? ` (${scan.skipped.length} dynamic channel reference(s) skipped)`
            : '';

        if (scan.channels.length === 0) {
            vscode.window.showInformationMessage(`Cabbage: No widget channels found in this file${skippedSuffix}.`);
            return;
        }

        // Parse the existing <Cabbage> section, if there is one.
        const cabbageMatch = text.match(/<Cabbage>([\s\S]*?)<\/Cabbage>/);
        let existingRoot: any;
        let existingWidgets: any[] = [];
        let cabbageContent = '';

        if (cabbageMatch) {
            cabbageContent = cabbageMatch[1].trim();
            // An empty <Cabbage></Cabbage> is valid but not parseable as JSON;
            // treat it as an empty widget array so we can populate it.
            if (cabbageContent === '') {
                cabbageContent = '[]';
            }
            try {
                const parsed = parseCabbageJSON(cabbageContent);
                existingRoot = parsed.root;
                existingWidgets = parsed.widgets;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`Cabbage: Could not parse the existing <Cabbage> section: ${message}`);
                return;
            }
        }

        // Only offer channels that do not already have a widget.
        const candidates = scan.channels.filter(channel =>
            !existingWidgets.some(widget => widgetMatchesId(widget, channel.channel))
        );

        if (candidates.length === 0) {
            vscode.window.showInformationMessage('Cabbage: Every referenced channel already has a widget.');
            return;
        }

        interface ChannelPickItem extends vscode.QuickPickItem {
            detected: DetectedChannel;
            widgetType: string;
            picked: boolean;
        }

        const items: ChannelPickItem[] = candidates.map(detected => {
            const widgetType = detected.hint?.type || inferWidgetType(detected.channel, detected.valueType);
            const references = `${detected.refCount} reference${detected.refCount === 1 ? '' : 's'}`;
            return {
                label: detected.channel,
                description: `→ ${widgetType}`,
                detail: detected.hint ? `${references} • @widget hint` : references,
                picked: true,
                detected,
                widgetType,
            };
        });

        const picked = await vscode.window.showQuickPick(items, {
            canPickMany: true,
            title: 'Generate UI from channels',
            placeHolder: 'Select the channels to turn into widgets',
        });

        if (!picked || picked.length === 0) {
            return;
        }

        // Build the new widgets and lay them out below any existing content.
        const newWidgets = picked.map(item => channelToWidget(item.detected));
        const existingForm = existingWidgets.find(widget => widget?.type === 'form');
        const formWidth = existingForm?.size?.width ?? 600;
        const startY = bottomOfWidgets(existingWidgets) + 10;
        layoutWidgets(newWidgets, formWidth, startY);

        let widgets = existingWidgets.slice();
        let form = existingForm;
        if (!form) {
            form = {
                type: 'form',
                caption: path.basename(document.fileName, path.extname(document.fileName)) || 'Generated UI',
                size: { width: formWidth, height: 300 },
            };
            widgets.unshift(form);
        }
        widgets = widgets.concat(newWidgets);
        fitFormHeight(form, newWidgets);

        const config = vscode.workspace.getConfiguration('cabbage');
        const options = {
            maxLength: config.get('jsonMaxLength', 120),
            indent: config.get('jsonIndentSpaces', 4),
        };

        const edit = new vscode.WorkspaceEdit();

        if (cabbageMatch) {
            const updatedRoot = Array.isArray(existingRoot)
                ? widgets
                : { ...existingRoot, widgets };
            const reconciled = reconcileJsonDocument(cabbageContent, updatedRoot, options);
            const formatted = formatJsonText(reconciled, options);
            edit.replace(
                document.uri,
                new vscode.Range(
                    document.positionAt(cabbageMatch.index!),
                    document.positionAt(cabbageMatch.index! + cabbageMatch[0].length)
                ),
                `<Cabbage>\n${formatted}\n</Cabbage>`
            );
        } else {
            const root = { pluginId: 'def1', widgets };
            const formatted = formatJsonText(JSON.stringify(root, null, options.indent), options);
            const content = `<Cabbage>\n${formatted}\n</Cabbage>`;
            const placement = config.get<string>('cabbageSectionPlacement', 'top');
            if (placement === 'bottom') {
                const closingTag = '</CsoundSynthesizer>';
                const index = text.indexOf(closingTag);
                const position = index !== -1
                    ? document.positionAt(index + closingTag.length)
                    : document.positionAt(text.length);
                edit.insert(document.uri, position, `\n${content}\n`);
            } else {
                edit.insert(document.uri, new vscode.Position(0, 0), `${content}\n\n`);
            }
        }

        if (!(await vscode.workspace.applyEdit(edit))) {
            vscode.window.showErrorMessage('Cabbage: Failed to write the generated UI into the document.');
            return;
        }

        const generated = picked.map(item => `${item.detected.channel} → ${item.widgetType}`).join(', ');
        Commands.getOutputChannel().appendLine(`Generated UI (${picked.length}): ${generated}`);
        for (const entry of scan.skipped) {
            Commands.getOutputChannel().appendLine(`  Skipped dynamic channel: ${entry}`);
        }
        vscode.window.showInformationMessage(
            `Cabbage: Generated ${picked.length} widget${picked.length === 1 ? '' : 's'}${skippedSuffix}.`
        );
    }

    /**
     * Initializes the Commands class by creating an output channel for logging
     * and setting up the highlight decoration for text editor elements.
     * @param context The extension context provided by VSCode.
     */
    static initialize() {
        if (!this.vscodeOutputChannel) {
            this.vscodeOutputChannel = vscode.window.createOutputChannel("Cabbage output");
        }
        this.highlightDecorationType = vscode.window.createTextEditorDecorationType({
            backgroundColor: 'rgba(0, 0, 0, 0.1)'
        });
        if (!this.diagnosticCollection) {
            this.diagnosticCollection = vscode.languages.createDiagnosticCollection('cabbage-json');
        }
        if (!this.diagnosticCollectionCsound) {
            this.diagnosticCollectionCsound = vscode.languages.createDiagnosticCollection('csound');
        }
    }

    /**
    * Sends a message to CabbageApp via stdin (replaces previous WebSocket-based send)
     * @param message The message object to send
     */
    static sendMessageToCabbageApp(message: any) {
        // Get the most recent process (the running CabbageApp)
        const process = this.processes[this.processes.length - 1];

        if (process && process.stdin && !process.stdin.destroyed) {
            try {
                const jsonString = typeof message === 'string' ? message : JSON.stringify(message);
                process.stdin.write(jsonString + '\n');
            } catch (err) {
                this.vscodeOutputChannel.appendLine(`Error sending message to CabbageApp: ${err}`);
            }
        } else {
            this.vscodeOutputChannel.appendLine('Cannot send message: CabbageApp process not available');
        }
    }


    /**
    * Activates edit mode by setting Cabbage mode to "draggable", terminating
    * active processes, and notifying the webview panel.
     */
    static enterEditMode() {
        setCabbageMode("draggable");

        this.sendMessageToCabbageApp({ command: "stopAudio" });

        // Clean up recording status bar if active
        this.updateRecordingStatusBar();

        if (this.panel) {
            this.panel.webview.postMessage({ command: 'onEnterEditMode' });
        }
    }

    /**
    * Stops Csound audio performance without entering edit mode.
    * This allows users to stop audio while remaining in play mode.
     */
    static stopCsound() {
        this.sendMessageToCabbageApp({ command: "stopAudio" });

        // Clean up recording status bar if active
        this.updateRecordingStatusBar();
    }

    /**
     * Updates or removes the recording status bar item
     * @param filepath The file being recorded to, or undefined to remove the status bar
     */
    private static updateRecordingStatusBar(filepath?: string) {
        if (!filepath) {
            // Stop recording - remove status bar
            if (this.recordingStatusBarItem) {
                this.recordingStatusBarItem.dispose();
                this.recordingStatusBarItem = undefined;
            }
            if (this.recordingTimer) {
                clearInterval(this.recordingTimer);
                this.recordingTimer = undefined;
            }
            this.recordingFilepath = undefined;
            return;
        }

        // Create status bar item if it doesn't exist
        if (!this.recordingStatusBarItem) {
            this.recordingStatusBarItem = vscode.window.createStatusBarItem(
                vscode.StatusBarAlignment.Left,
                100  // High priority - appears on left
            );
            this.recordingStatusBarItem.command = 'cabbage.stopRecording';
            this.recordingStatusBarItem.tooltip = 'Click to stop recording';
        }

        // Update with file info
        const filename = path.basename(filepath);
        this.recordingFilepath = filepath;
        this.recordingStartTime = Date.now();

        // Update text with timer
        const updateText = () => {
            const elapsed = Math.floor((Date.now() - this.recordingStartTime) / 1000);
            const minutes = Math.floor(elapsed / 60);
            const seconds = elapsed % 60;
            const timeStr = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;

            this.recordingStatusBarItem!.text = `$(record) Recording: ${filename} [${timeStr}]`;
            this.recordingStatusBarItem!.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        };

        updateText();
        this.recordingStatusBarItem.show();

        // Update every second
        this.recordingTimer = setInterval(updateText, 1000);
    }

    /**
     * Shows file picker and starts recording to selected WAV file
     */
    static async startRecording() {
        // Get workspace folder for default path
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const defaultUri = workspaceFolder
            ? vscode.Uri.joinPath(workspaceFolder.uri, 'recording.wav')
            : vscode.Uri.file('recording.wav');

        // Show save dialog with WAV filter
        const fileUri = await vscode.window.showSaveDialog({
            filters: {
                'WAV Audio': ['wav']
            },
            defaultUri: defaultUri,
            saveLabel: 'Start Recording'
        });

        if (!fileUri) {
            return; // User cancelled
        }

        // Read bit depth setting
        const config = vscode.workspace.getConfiguration('cabbage');
        const bitDepthSetting = config.get<string>('recordingBitDepth', '32-bit float');

        // Convert setting to backend format
        const bitDepth = bitDepthSetting === '16-bit' ? 'int16' : 'float32';

        // Send command to CabbageApp with selected file path
        this.sendMessageToCabbageApp({
            command: "startRecording",
            filepath: fileUri.fsPath,
            bitDepth: bitDepth
        });

        // Show status bar indicator
        this.updateRecordingStatusBar(fileUri.fsPath);
    }

    /**
     * Stops the current recording
     */
    static stopRecording() {
        this.sendMessageToCabbageApp({
            command: "stopRecording"
        });

        // Remove status bar indicator
        this.updateRecordingStatusBar();

        // Notification message
        if (this.recordingFilepath) {
            vscode.window.showInformationMessage(`Recording saved: ${path.basename(this.recordingFilepath)}`);
        } else {
            vscode.window.showInformationMessage('Recording stopped');
        }
    }


    /**
    * Moves a pending widget-props update onto the serial edit queue immediately.
    */
    private static applyWidgetPropsUpdate(pending: { kind: 'single', rawText: string, oldId: string | undefined } | { kind: 'batch', texts: string[] }): void {
        Commands.editQueue = Commands.editQueue.then(async () => {
            if (pending.kind === 'single') {
                await ExtensionUtils.updateText(pending.rawText, getCabbageMode(), Commands.vscodeOutputChannel, Commands.highlightDecorationType, Commands.lastSavedFileName, Commands.panel, undefined, 3, pending.oldId);
            } else {
                for (const rawText of pending.texts) {
                    await ExtensionUtils.updateText(rawText, getCabbageMode(), Commands.vscodeOutputChannel, Commands.highlightDecorationType, Commands.lastSavedFileName, Commands.panel, undefined, 3, undefined);
                }
            }
        }).catch(err => {
            console.error('Extension: Error processing queued widget-props edit:', err);
        });
    }

    /**
    * Applies any pending debounced update right away, preserving wire order.
    * Called before identity changes so nothing they depend on is still waiting.
    */
    private static flushPendingWidgetProps(): void {
        if (Commands.widgetPropsDebounceTimer) {
            clearTimeout(Commands.widgetPropsDebounceTimer);
            Commands.widgetPropsDebounceTimer = undefined;
        }
        if (Commands.pendingWidgetProps) {
            const pending = Commands.pendingWidgetProps;
            Commands.pendingWidgetProps = null;
            Commands.applyWidgetPropsUpdate(pending);
        }
    }

    /**
    * Debounce document edits so that rapid messages don't flood the LSP with
    * sequential document mutations (which corrupt its parse state). Only the
    * final update (after the sender pauses) triggers an edit. Must only be
    * used for non-identity updates — renames go through flush + immediate
    * apply instead (see the updateWidgetProps case).
    */
    private static debounceWidgetPropsUpdate(pending: { kind: 'single', rawText: string, oldId: string | undefined } | { kind: 'batch', texts: string[] }): void {
        if (Commands.widgetPropsDebounceTimer) {
            clearTimeout(Commands.widgetPropsDebounceTimer);
        }
        Commands.pendingWidgetProps = pending;
        Commands.widgetPropsDebounceTimer = setTimeout(() => {
            Commands.widgetPropsDebounceTimer = undefined;
            const next = Commands.pendingWidgetProps;
            Commands.pendingWidgetProps = null;
            if (next) {
                Commands.applyWidgetPropsUpdate(next);
            }
        }, 150);
    }

    /**
    * Handles incoming messages from the webview and performs actions based
    * on the message type.
    * @param message The message from the webview.
    * @param firstMessages A queue of initial messages to be sent after connection.
    * @param textEditor The active text editor in VSCode.
    * @param context The extension context provided by VSCode.
     */
    static async handleWebviewMessage(
        message: any,
        firstMessages: any[],
        textEditor: vscode.TextEditor | undefined,
        context: vscode.ExtensionContext
    ) {
        const config = vscode.workspace.getConfiguration("cabbage");

        // Compatibility shim: accept legacy 'widgetUpdate' and 'updateWidgetText'
        // and normalize them to 'updateWidgetProps'. This allows gradual
        // migration of webview senders without breaking runtime.
        if (message && (message.command === 'widgetUpdate' || message.command === 'updateWidgetText')) {
            message.command = 'updateWidgetProps';
        }
        switch (message.command) {
            case 'getMediaFiles':
                try {
                    const activeFile = vscode.window.activeTextEditor?.document?.fileName;
                    const csdPath = this.lastSavedFileName || (activeFile && activeFile.endsWith('.csd') ? activeFile : undefined);

                    if (!csdPath) {
                        if (this.panel) {
                            this.panel.webview.postMessage({
                                command: 'mediaFiles',
                                files: []
                            });
                        }
                        break;
                    }

                    const directory = path.join(path.dirname(csdPath), 'media');

                    if (!fs.existsSync(directory)) {
                        if (this.panel) {
                            this.panel.webview.postMessage({
                                command: 'mediaFiles',
                                files: []
                            });
                        }
                        break;
                    }

                    fs.readdir(directory, (err, files) => {
                        if (err) {
                            console.error('Cabbage: Error reading directory:', err);
                            if (this.panel) {
                                this.panel.webview.postMessage({
                                    command: 'mediaFiles',
                                    files: []
                                });
                            }
                            return;
                        }
                        if (this.panel) {
                            this.panel.webview.postMessage({
                                command: 'mediaFiles',
                                files: files
                            });
                        }
                    });
                } catch (error) {
                    console.error('Cabbage: Error processing audio files request:', error);
                    if (this.panel) {
                        this.panel.webview.postMessage({
                            command: 'mediaFiles',
                            files: []
                        });
                    }
                }

                break;

            case 'removeWidget':
                if (getCabbageMode() !== "play") {
                    const document = await this.getDocumentForEdit(textEditor);
                    if (document) {
                        await this.removeWidgetFromDocument(document, message.channel);
                    }
                }
                break;

            case 'removeWidgets':
                if (getCabbageMode() !== "play") {
                    const document = await this.getDocumentForEdit(textEditor);
                    if (document && message.channels && Array.isArray(message.channels)) {
                        for (const channel of message.channels) {
                            await this.removeWidgetFromDocument(document, channel);
                        }
                    }
                }
                break;

            case 'updateWidgetProps':
                // Webview panels post minimized/validated widget properties under
                // 'updateWidgetProps'. The payload is provided in 'text' (JSON
                // string) and may include an optional 'oldId' for channel remapping.
                if (getCabbageMode() !== "play") {
                    const rawText = message && message.text;
                    if (typeof rawText === 'string' && rawText !== '' && rawText !== 'undefined') {
                        const oldId = message && message.oldId;
                        if (typeof oldId === 'string' && oldId !== '') {
                            // Identity change (channel rename): apply immediately
                            // and never let it be cancelled or reordered. Flush
                            // any pending update first so wire order is kept
                            // (e.g. insert before the rename that references it).
                            // Collapsing renames orphans the oldId chain and the
                            // renamed widget gets duplicated in the CSD.
                            Commands.flushPendingWidgetProps();
                            Commands.applyWidgetPropsUpdate({ kind: 'single', rawText, oldId });
                        } else {
                            // Debounce document edits so that rapid drag-move messages don't flood
                            // the LSP with sequential document mutations (which corrupt its parse state).
                            // Only the final position (after the user stops moving) triggers an edit.
                            Commands.debounceWidgetPropsUpdate({ kind: 'single', rawText, oldId: undefined });
                        }
                    }
                }
                break;

            case 'updateWidgetPropsBatch':
                // Multi-widget atomic update, e.g. ungroup posts one payload
                // per extracted child plus a final container payload. These
                // must NOT go through the single-message debounce above (which
                // would keep only the last payload and lose the rest) — the
                // batch is debounced as a unit and applied sequentially, each
                // updateText call re-reading the document fresh.
                if (getCabbageMode() !== "play") {
                    const texts = message && message.texts;
                    if (Array.isArray(texts) && texts.length > 0 &&
                        texts.every(t => typeof t === 'string' && t !== '' && t !== 'undefined')) {
                        Commands.debounceWidgetPropsUpdate({ kind: 'batch', texts: texts.slice() });
                    }
                }
                break;

            case 'addToCustomKit':
                // Context-menu action on a built-in widget: package its
                // customised props into a widget-kit preset file.
                await Commands.addWidgetToCustomKit(message);
                break;

            case 'groupOperationError':
                // Webview group/ungroup failures surface here so they can't
                // fail silently and leave a half-applied state.
                vscode.window.showErrorMessage(`Cabbage: ${message && message.text ? message.text : 'group operation failed'}`);
                break;

            /* 'widgetUpdate' is deprecated in favor of 'updateWidgetText'.
               PropertyPanel and other senders should use 'updateWidgetText' which
               sends minimized/validated payloads. The old 'widgetUpdate' path
               has been removed to avoid duplicate handling. */

            case 'removeWidget':
                if (getCabbageMode() !== "play") {
                    const document = await this.getDocumentForEdit(textEditor);
                    if (document) {
                        await this.removeWidgetFromDocument(document, message.channel);
                    }
                }
                break;

            case 'jumpToWidget':
                // Get the panel's title and construct the corresponding file name
                const panelFileName = `${this.panel?.title}.csd`;
                const editor = await ExtensionUtils.findTextEditor(panelFileName);

                if (editor) {
                    ExtensionUtils.jumpToWidgetObject(editor, message.text);
                }
                break;

            case 'widgetStateUpdate':
                firstMessages.push(message);
                this.sendMessageToCabbageApp(message);
                break;

            case 'cabbageSetupComplete':
                const msg = {
                    command: "cabbageSetupComplete",
                    text: JSON.stringify({})
                };
                firstMessages.push(msg);
                this.sendMessageToCabbageApp(msg);
                if (this.panel) {
                    this.panel.webview.postMessage({ command: "snapToSize", text: config.get("snapToSize") });
                }
                break;

            case 'cabbageIsReadyToLoad': {
                // Push the widget/kit registry BEFORE the backend starts sending
                // widget data, otherwise built-in overrides can race and a
                // widget may be instantiated with its unthemed class.
                await Commands.pushCustomWidgetInfo();
                // Forward to C++ backend - it will send widgets and queue table updates
                this.sendMessageToCabbageApp({
                    command: "cabbageIsReadyToLoad",
                    text: ""
                });
                break;
            }

            case 'fileOpen':
                const jsonText = JSON.parse(message.obj);

                // Determine starting directory based on openAtLastKnownLocation property
                let defaultUri: vscode.Uri | undefined;
                if (jsonText.openAtLastKnownLocation && this.lastFileDialogDirectory) {
                    // Use last known location
                    defaultUri = vscode.Uri.file(this.lastFileDialogDirectory);
                } else if (jsonText.directory && jsonText.directory !== '') {
                    // Use specified directory from widget
                    defaultUri = vscode.Uri.file(jsonText.directory);
                }

                // Parse filters from the widget's filters string (e.g., "*.wav;*.aiff")
                const filters: { [name: string]: string[] } = {};
                if (jsonText.filters && jsonText.filters !== '*') {
                    const extensions = jsonText.filters
                        .split(';')
                        .map((f: string) => f.trim().replace('*.', ''))
                        .filter((f: string) => f.length > 0);
                    if (extensions.length > 0) {
                        filters['Files'] = extensions;
                    }
                } else {
                    // Default to all files
                    filters['All files'] = ['*'];
                }

                vscode.window.showOpenDialog({
                    canSelectFiles: true,
                    canSelectFolders: false,
                    canSelectMany: false,
                    openLabel: 'Open',
                    defaultUri: defaultUri,
                    filters: filters
                }).then((fileUri) => {
                    if (fileUri) {
                        const filePath = fileUri[0].fsPath;

                        // Store the directory for next time
                        this.lastFileDialogDirectory = path.dirname(filePath);

                        const m = {
                            "fileName": filePath,
                            "channel": jsonText.channel
                        };
                        const msg = {
                            command: "fileOpenFromVSCode",
                            text: JSON.stringify(m)
                        };
                        // Send to webview to update the UI
                        this.panel?.webview.postMessage(msg);
                        // Also send to backend via stdin
                        this.sendMessageToCabbageApp(msg);
                    }
                });
                break;

            case 'channelData':
                // Forward channel string data (e.g., from fileButton) to backend
                this.sendMessageToCabbageApp(message);
                break;

            case 'openUrl':
                const urlData = JSON.parse(message.obj);
                let urlToOpen = urlData.url;

                // If no URL provided, check if file property has a URL or path
                if (!urlToOpen && urlData.file) {
                    // Check if the file property is actually a URL
                    if (urlData.file.startsWith('http://') || urlData.file.startsWith('https://')) {
                        urlToOpen = urlData.file;
                    } else {
                        // It's a file path - construct a file:// URL
                        const path = require('path');
                        const activeEditor = vscode.window.activeTextEditor;
                        if (activeEditor) {
                            const csdDir = path.dirname(activeEditor.document.fileName);
                            const fullPath = path.resolve(csdDir, urlData.file);
                            urlToOpen = vscode.Uri.file(fullPath).toString();
                        }
                    }
                }

                if (urlToOpen) {
                    vscode.env.openExternal(vscode.Uri.parse(urlToOpen));
                } else {
                    vscode.window.showWarningMessage('InfoButton: No URL or file specified');
                }
                break;

            case 'saveFromUIEditor':
                let documentToSave: vscode.TextDocument | undefined;

                // Try to find the document based on the panel title
                if (this.panel && this.panel.title) {
                    const expectedFileName = this.panel.title + '.csd';
                    documentToSave = vscode.workspace.textDocuments.find(doc => doc.fileName.endsWith(expectedFileName));

                    if (!documentToSave) {
                        // If not found in open documents, try to find it in the workspace (though we can only save open docs)
                        // Ideally, the document should be open if the webview is active.
                    }
                }

                // Fallback to active editor if it's a CSD file (legacy behavior, or if panel title match fails)
                if (!documentToSave && vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName.endsWith('.csd')) {
                    documentToSave = vscode.window.activeTextEditor.document;
                }

                if (documentToSave) {
                    try {
                        // Saving from the UI is also the "leave edit mode"
                        // action: save, rebuild and enter performance mode.
                        // Run the normal compile path with this document so it
                        // does not fall back to findDocument() and raise the
                        // .csd editor. Suppress the save event's automatic
                        // compile so the document is not compiled twice.
                        Commands.beginProgrammaticCompile(documentToSave);
                        await vscode.commands.executeCommand('cabbage.compile', documentToSave);
                    } catch (error) {
                        console.error('Cabbage: Error saving file:', error);
                        vscode.window.showErrorMessage('Failed to save the file. Please try again.');
                    } finally {
                        Commands.endProgrammaticCompile(documentToSave);
                    }
                } else {
                    console.error('Cabbage: No suitable document found to save');
                    const fileName = this.panel ? this.panel.title + '.csd' : 'source file';
                    vscode.window.showErrorMessage(`Could not find source file '${fileName}'. Is the file tab closed?`);
                }
                break;


            case 'getCustomWidgetInfo':
                // Webview is requesting all custom widget information
                await Commands.pushCustomWidgetInfo();
                break;

            case 'getCustomWidgetDirectories':
                // Legacy - kept for compatibility
                try {
                    const customDirs = await ExtensionUtils.getCustomWidgetDirectories();
                    if (this.panel) {
                        this.panel.webview.postMessage({
                            command: 'customWidgetDirectories',
                            directories: customDirs
                        });
                    }
                } catch (error) {
                    console.error('Cabbage: Error getting custom widget directories:', error);
                    if (this.panel) {
                        this.panel.webview.postMessage({
                            command: 'customWidgetDirectories',
                            directories: []
                        });
                    }
                }
                break;

            case 'getWidgetFiles':
                // Legacy - kept for compatibility
                try {
                    const directory = message.directory;
                    if (!directory) {
                        break;
                    }

                    const widgets = await ExtensionUtils.scanForCustomWidgets(directory);
                    if (this.panel) {
                        this.panel.webview.postMessage({
                            command: 'widgetFiles',
                            directory: directory,
                            files: widgets
                        });
                    }
                } catch (error) {
                    console.error('Cabbage: Error scanning for widgets:', error);
                    if (this.panel) {
                        this.panel.webview.postMessage({
                            command: 'widgetFiles',
                            directory: message.directory,
                            files: []
                        });
                    }
                }
                break;

            default:
                // Forward the message to CabbageApp via stdin
                this.sendMessageToCabbageApp(message);
        }
    }

    static createStatusBarIcon(context: vscode.ExtensionContext) {
        if (!cabbageStatusBarItem) {
            cabbageStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
            cabbageStatusBarItem.name = 'Cabbage';
            cabbageStatusBarItem.command = 'cabbage.manageServer';

            updateCabbageStatusBar(false);

            // Push the item to the context's subscriptions so it gets disposed when the
            // extension is deactivated
            context.subscriptions.push(cabbageStatusBarItem);

            // Keep the status bar colour legible when the user switches themes.
            context.subscriptions.push(
                vscode.window.onDidChangeActiveColorTheme(() => {
                    updateCabbageStatusBar(cabbageStatusBarRunning);
                })
            );
        }
    }


    /**
     * Gets the last saved file name.
     * @returns The last saved file name.
     */
    static getCurrentFileName() {
        return Commands.lastSavedFileName;
    }

    static async jumpToWidget() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showErrorMessage("No active editor found.");
            return;
        }
        const position = editor.selection.active; // Get the current cursor position
        const word = ExtensionUtils.getWordAtPosition(editor, position); // Use Commands to extract the word at the cursor
        if (word) {
            ExtensionUtils.jumpToWidgetObject(editor, word);
        } else {
            vscode.window.showErrorMessage("No word found at the current cursor position.");
        }


    }
    /**
     * Sets up the Cabbage UI editor webview panel and loads necessary resources.
     * @param context The extension context provided by VSCode.
     * @returns The created webview panel.
     */
    static async setupWebViewPanel(context: vscode.ExtensionContext) {
        const config = vscode.workspace.getConfiguration("cabbage");
        const launchInNewColumn = config.get<string>("launchInNewColumn") || "Active";

        // Map the setting value to VS Code ViewColumn
        let viewColumn: vscode.ViewColumn;
        switch (launchInNewColumn) {
            case "One":
                viewColumn = vscode.ViewColumn.One;
                break;
            case "Two":
                viewColumn = vscode.ViewColumn.Two;
                break;
            case "Three":
                viewColumn = vscode.ViewColumn.Three;
                break;
            case "Beside":
                viewColumn = vscode.ViewColumn.Beside;
                break;
            case "Active":
            default:
                viewColumn = vscode.ViewColumn.Active;
                break;
        }

        setVSCode(vscode);
        // Extract the directory path
        const fullPath = vscode.window.activeTextEditor?.document.uri.fsPath;
        const directoryPath = fullPath ? path.dirname(fullPath) : '';
        const fileName = fullPath ? path.basename(fullPath, path.extname(fullPath)) : '';

        const localResources = [
            vscode.Uri.file(path.join(context.extensionPath, 'media')),
            vscode.Uri.file(path.join(context.extensionPath, 'src'))
        ];

        // Include all workspace roots (and their media folders) so resource loading
        // is not tied to whichever editor tab was active when the panel was created.
        const workspaceFolders = vscode.workspace.workspaceFolders || [];
        for (const folder of workspaceFolders) {
            localResources.push(folder.uri);
            const workspaceMedia = path.join(folder.uri.fsPath, 'media');
            if (fs.existsSync(workspaceMedia)) {
                localResources.push(vscode.Uri.file(workspaceMedia));
            }
        }

        if (fs.existsSync(path.join(directoryPath, 'media'))) {
            localResources.push(vscode.Uri.file(path.join(directoryPath, 'media')));
        }

        // Detect custom UI early so we can add its directory to localResourceRoots
        // before the panel is created (localResourceRoots cannot be changed after creation).
        const customUI = fullPath ? ExtensionUtils.detectCustomUI(fullPath) : null;
        if (customUI && customUI.type === 'file') {
            localResources.push(vscode.Uri.file(path.dirname(customUI.htmlPath)));
        }

        // Add custom widget directories to local resource roots
        // Note: getCustomWidgetDirectories returns resolved widgets directories
        // (e.g. <root>/cabbage/widgets or <root>/widgets). The webview needs
        // the widgets dir plus its ancestors so relative imports such as
        // `../cabbage.js` resolve regardless of which layout is used.
        try {
            const customWidgetDirs = await ExtensionUtils.getCustomWidgetDirectories();
            const seenRoots = new Set<string>();
            for (const widgetsDir of customWidgetDirs) {
                let current: string | undefined = widgetsDir;
                for (let level = 0; level < 3 && current; level++) {
                    const norm = path.normalize(current);
                    if (!seenRoots.has(norm) && fs.existsSync(norm)) {
                        seenRoots.add(norm);
                        localResources.push(vscode.Uri.file(norm));
                    }
                    const parent = path.dirname(current);
                    current = parent && parent !== current ? parent : undefined;
                }
            }
            if (customWidgetDirs.length === 0) {
                console.warn('Cabbage: No custom widget directories resolved');
            }
        } catch (error) {
            console.error('Cabbage: Error adding custom widget directories:', error);
        }


        this.panel = vscode.window.createWebviewPanel(
            'cabbageUIEditor',
            fileName,
            viewColumn,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: localResources
            }
        );

        if (this.panel.webview.options.localResourceRoots) {
            this.panel.webview.options.localResourceRoots.forEach((uri) => {
                if (this.panel) {
                    console.warn('Cabbage: Local resource roots:', this.panel.webview.asWebviewUri(uri));
                }
            });
        }

        // console.error('Cabbage: Local resource roots:', this.panel.webview.options.localResourceRoots);

        // Handle panel disposal
        this.panel.onDidDispose(async () => {
            this.sendMessageToCabbageApp({ command: "stopAudio" });

            // Clean up recording status bar if active
            this.updateRecordingStatusBar();

            this.panel = undefined;
            // Note: stdout handlers already check if panel exists before posting messages,
            // so no additional cleanup is needed. The Csound process continues running.
        }, null, context.subscriptions);

        vscode.commands.executeCommand('workbench.action.focusNextGroup');
        vscode.commands.executeCommand('workbench.action.focusPreviousGroup');

        const mainJS = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'src/cabbage', 'main.js'));
        const styles = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'vscode.css'));
        const cabbageStyles = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'cabbage.css'));
        const interactJS = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'src', 'interact.min.js'));
        const widgetWrapper = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'src', 'widgetWrapper.js'));
        const colourPickerJS = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'src', 'color-picker.js'));
        const colourPickerStyles = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'color-picker.css'));
        const propertyPanelStyles = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'propertyPanel.css'));

        // Detect current VS Code theme
        const isDarkTheme = vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
            vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;

        // Get panel layout settings
        const cabbageConfig = vscode.workspace.getConfiguration('cabbage');
        const propertyPanelPosition = cabbageConfig.get<string>('propertyPanelPosition', 'right');
        const vuMeterPosition = cabbageConfig.get<string>('vuMeterPosition', 'bottom');
        const vuMeterShowReadouts = cabbageConfig.get<boolean>('vuMeterShowReadouts', false);

        if (customUI) {
            const formSize = fullPath ? ExtensionUtils.getFormBoundsFromCsd(fullPath) : null;
            if (customUI.type === 'iframe') {
                this.panel.webview.html = ExtensionUtils.getIframeRelayContent(customUI.url, formSize ?? undefined);
            } else {
                this.panel.webview.html = ExtensionUtils.getCustomUIContent(customUI.htmlPath, this.panel.webview);
            }
        } else {
            this.panel.webview.html = ExtensionUtils.getWebViewContent(mainJS, styles, cabbageStyles, interactJS, widgetWrapper, colourPickerJS, colourPickerStyles, propertyPanelStyles, isDarkTheme, propertyPanelPosition, vuMeterPosition, vuMeterShowReadouts);
        }
        return this.panel;

    }

    /**
     * Starts or Stop the Cabbage server app
     * @param shouldStart
     * 
     */
    static async startCabbageServer(shouldStart: boolean) {

        if (shouldStart) {
            const started = await this.startCabbageProcess();
            if (!started) {
                // startCabbageProcess already surfaced the failure (wrong
                // architecture, missing/corrupt binary, spawn error). Keep the
                // status bar honest so a failed start doesn't masquerade as a
                // running server.
                updateCabbageStatusBar(false);
                this.cabbageServerStarted = false;
                return;
            }
            updateCabbageStatusBar(true);
            this.cabbageServerStarted = true;
            vscode.window.showInformationMessage('Cabbage server started');

            // A (re)started backend invalidates any retained webview DOM: tell
            // the webview to gate interaction until the new backend proves
            // playable (backendReady). Without this, clicks hit a stale UI
            // while the backend cold-builds.
            if (this.getPanel()) {
                this.getPanel()!.webview.postMessage({ command: 'backendRestarted' });
            }

            const config = vscode.workspace.getConfiguration("cabbage");
            if (config.get("clearConsoleOnCompile")) {
                this.getOutputChannel().clear();
            }

            this.getOutputChannel().appendLine('   _____      _     _                      ');
            this.getOutputChannel().appendLine('  / ____|    | |   | |                     ');
            this.getOutputChannel().appendLine(' | |     __ _| |__ | |__   __ _  __ _  ___ ');
            this.getOutputChannel().appendLine(' | |    / _` | \'_ \\| \'_ \\ / _` |/ _` |/ _ \\');
            this.getOutputChannel().appendLine(' | |___| (_| | |_) | |_) | (_| | (_| |  __/');
            this.getOutputChannel().appendLine('  \\_____\\__,_|_.__/|_.__/ \\__,_|\\__, |\\___|');
            this.getOutputChannel().appendLine('                                 __/ |     ');
            this.getOutputChannel().appendLine('                                |___/      ');
            this.getOutputChannel().appendLine('────────────────────────────────────────────────────────────');
            this.getOutputChannel().appendLine(' Cabbage server started successfully.');
            this.getOutputChannel().appendLine(' • To run an instrument: open a .csd file and hit Save.');
            this.getOutputChannel().appendLine(' • To stop the server: click the Cabbage icon in the status bar.');
            this.getOutputChannel().appendLine(' • All Cabbage extension commands can be accessed through the Command');
            this.getOutputChannel().appendLine('   Palette (Ctrl+Shift+P / Cmd+Shift+P).');
            this.getOutputChannel().appendLine('────────────────────────────────────────────────────────────');
            this.getOutputChannel().appendLine('');



        } else {
            // Wait for the backend to actually exit before reporting the server
            // as stopped: a restarted server must not race the old process for
            // the websocket port. terminateProcess escalates to SIGKILL only
            // after a grace period, so a normal stop stays graceful. allSettled
            // guarantees the state reset below runs even if one stop fails.
            const results = await Promise.allSettled(
                this.processes.map((p) => ExtensionUtils.terminateProcess(p)),
            );
            for (const result of results) {
                if (result.status === 'rejected') {
                    this.getOutputChannel().appendLine(
                        `Failed to stop Cabbage server: ${result.reason}`,
                    );
                }
            }

            updateCabbageStatusBar(false);
            this.cabbageServerStarted = false;
            vscode.window.showInformationMessage('Cabbage server stopped');
        }
    }

    /**
     * Wraps a function in a toggle server on/off method
     * @param action : function to call on either side of toggle
     */
    static async withServerRestart(action: () => Promise<void>) {
        const wasRunning = this.hasCabbageServerStarted();
        if (wasRunning) {
            await this.startCabbageServer(false);
        }

        await action();

        if (wasRunning) {
            // Slight delay to let settings settle, if needed
            await new Promise(resolve => setTimeout(resolve, 1000));
            await this.startCabbageServer(true);
        }
    }
    /**
     * Manages the Cabbage server - checking permissions before running
     * @returns 
     */
    static async manageServer() {
        const config = vscode.workspace.getConfiguration("cabbage");
        const proBinaryPath = config.get<string>("pathToCabbageProBinary") || '';
        const proAppEnabled = config.get<boolean>("proAppEnabled", true);

        // Check if Pro binary path is set and valid, and user wants to use Pro CabbageApp
        let command: string;
        if (proBinaryPath && proBinaryPath.trim() !== '' && proAppEnabled) {
            command = Settings.getCabbageProBinaryPath('CabbageApp');
        } else {
            command = Settings.getCabbageBinaryPath('CabbageApp');
        }

        // Check and update file permissions if necessary (macOS only)
        if (process.platform === 'darwin') {
            try {
                const stats = fs.statSync(command);
                if (!(stats.mode & fs.constants.X_OK)) {
                    fs.chmodSync(command, '755');
                    this.vscodeOutputChannel.append(`Updated permissions for Cabbage binary: ${command}\n`);
                }
            } catch (error) {
                this.vscodeOutputChannel.append(`Failed to update permissions for Cabbage binary: ${command}\n. It does appear to be executable.`);
            }
        }

        const cabbagePath = vscode.Uri.file(command);

        try {
            await vscode.workspace.fs.stat(cabbagePath);
        } catch (error) {
            this.vscodeOutputChannel.append(`ERROR: No Cabbage binary found at ${command}. Please set the binary path from the command palette.\n`);
            this.setCabbageSrcDirectoryIfEmpty();
            return;
        }

        const shouldStart = !this.cabbageServerStarted;
        await this.startCabbageServer(shouldStart);
    }

    /**
     * Event handler for saving a .csd document, sets up the Cabbage editor panel if needed
     * and starts the Cabbage process if the document is a valid .csd file.
     * @param editor The VSCode document being saved.
     * @param context The extension context provided by VSCode.
     */
    static async onDidSave(editor: vscode.TextDocument, context: vscode.ExtensionContext) {
        this.compilationFailed = false;

        // Check if file needs .csd extension
        let finalFileName = editor.fileName;
        if (!editor.fileName.endsWith('.csd') && await this.hasCabbageTags(editor)) {
            const newFileName = editor.fileName + '.csd';
            try {
                // Rename the file
                await vscode.workspace.fs.rename(
                    vscode.Uri.file(editor.fileName),
                    vscode.Uri.file(newFileName)
                );

                // Open the renamed file
                const newDocument = await vscode.workspace.openTextDocument(newFileName);
                await vscode.window.showTextDocument(newDocument);

                finalFileName = newFileName;
                vscode.window.showInformationMessage(`File renamed to ${path.basename(newFileName)}`);
            } catch (error) {
                console.error('Failed to rename file to .csd:', error);
            }
        }

        this.lastSavedFileName = finalFileName;
        if (finalFileName.endsWith('.csd')) {
            this.getOutputChannel().clear();
        }
        this.getOutputChannel().appendLine(`Saving file: ${finalFileName}`);

        const config = vscode.workspace.getConfiguration("cabbage");
        const stealFocus = config.get<boolean>("stealFocus", false);

        if (this.panel) {
            const fileContent = editor.getText();

            // Validate Cabbage JSON before sending to webview
            const textEditor = vscode.window.visibleTextEditors.find(ed => ed.document === editor);
            const isValid = ExtensionUtils.validateCabbageJSON(editor, textEditor);
            if (!isValid) {
                return; // Don't send to webview if JSON is invalid
            }

            // Map the setting value to VS Code ViewColumn
            const launchInNewColumn = config.get<string>("launchInNewColumn") || "Active";
            let viewColumn: vscode.ViewColumn;
            switch (launchInNewColumn) {
                case "One":
                    viewColumn = vscode.ViewColumn.One;
                    break;
                case "Two":
                    viewColumn = vscode.ViewColumn.Two;
                    break;
                case "Three":
                    viewColumn = vscode.ViewColumn.Three;
                    break;
                case "Beside":
                    viewColumn = vscode.ViewColumn.Beside;
                    break;
                case "Active":
                default:
                    viewColumn = vscode.ViewColumn.Active;
                    break;
            }

            // Clear previous Csound diagnostics before compilation
            this.diagnosticCollectionCsound.clear();

            // Refresh the widget/kit registry BEFORE the rebuild starts. The
            // registry push is async (it scans the custom-widget folders), so
            // without this the backend's widget data can reach the webview
            // first and widgets are created with the previous active kit.
            await Commands.pushCustomWidgetInfo();

            this.panel.webview.postMessage({
                command: "onFileChanged",
                text: fileContent,
                lastSavedFileName: finalFileName
            });            // Also send the file change notification to CabbageApp
            this.sendMessageToCabbageApp({
                command: "onFileChanged",
                lastSavedFileName: finalFileName
            });

            // Wait a bit for compilation to start and check for immediate errors
            // If no errors after this delay, then reveal the panel
            setTimeout(() => {
                if (this.panel && !this.compilationFailed) {
                    // Revealing the panel raises it above the editor tab and
                    // moves focus, which interrupts editing. Only do it when
                    // the user has opted in via cabbage.stealFocus.
                    if (stealFocus) {
                        this.panel.reveal(viewColumn, false);
                    }

                    // Also send onEnterPerformanceMode message
                    setTimeout(() => {
                        if (this.panel && !this.compilationFailed) {
                            this.panel.webview.postMessage({
                                command: "onEnterPerformanceMode",
                                text: ""
                            });
                        }
                    }, 100);
                } else {

                    // Print diagnostic errors to console
                    const cabbageDiagnostics = this.diagnosticCollection.get(editor.uri);
                    const csoundDiagnostics = this.diagnosticCollectionCsound.get(editor.uri);

                    if (cabbageDiagnostics && cabbageDiagnostics.length > 0) {
                        cabbageDiagnostics.forEach(diagnostic => {
                            console.log(`  ${diagnostic.severity === 0 ? 'Error' : 'Warning'}: ${diagnostic.message} at line ${diagnostic.range.start.line + 1}`);
                        });
                    }

                    if (csoundDiagnostics && csoundDiagnostics.length > 0) {
                        csoundDiagnostics.forEach(diagnostic => {
                            console.log(`  ${diagnostic.severity === 0 ? 'Error' : 'Warning'}: ${diagnostic.message} at line ${diagnostic.range.start.line + 1}`);
                        });
                    }

                }
            }, 100); // Wait 300ms for compilation to start and errors to appear
        } else {
            // No existing panel, validate first before creating one
            const fileContent = editor.getText();

            // Validate Cabbage JSON before creating webview
            const textEditor = vscode.window.visibleTextEditors.find(ed => ed.document === editor);
            const isValid = ExtensionUtils.validateCabbageJSON(editor, textEditor);
            if (!isValid) {
                return; // Don't create webview if JSON is invalid
            }

            // Validation passed, now create the panel
            await this.setupWebViewPanel(context);

            // Get the panel reference after setup (TypeScript doesn't know setupWebViewPanel sets this.panel)
            const panel = this.panel as unknown as vscode.WebviewPanel;
            if (panel) {
                // Map the setting value to VS Code ViewColumn
                const launchInNewColumn = config.get<string>("launchInNewColumn") || "Active";
                let viewColumn: vscode.ViewColumn;
                switch (launchInNewColumn) {
                    case "One":
                        viewColumn = vscode.ViewColumn.One;
                        break;
                    case "Two":
                        viewColumn = vscode.ViewColumn.Two;
                        break;
                    case "Three":
                        viewColumn = vscode.ViewColumn.Three;
                        break;
                    case "Beside":
                        viewColumn = vscode.ViewColumn.Beside;
                        break;
                    case "Active":
                    default:
                        viewColumn = vscode.ViewColumn.Active;
                        break;
                }

                // Clear previous Csound diagnostics before compilation
                this.diagnosticCollectionCsound.clear();

                // See the note in the other save handler: the registry must be
                // posted before any widget data, otherwise a kit selected just
                // before saving is not applied to the rebuilt widgets.
                await Commands.pushCustomWidgetInfo();

                panel.webview.postMessage({
                    command: "onFileChanged",
                    text: fileContent,
                    lastSavedFileName: finalFileName
                });            // Also send the file change notification to CabbageApp
                this.sendMessageToCabbageApp({
                    command: "onFileChanged",
                    lastSavedFileName: finalFileName
                });

                // Wait a bit for compilation to start and check for immediate errors
                // If no errors after this delay, then reveal the panel
                setTimeout(() => {
                    if (this.panel && !this.compilationFailed) {
                        // See the note above: only raise the panel when focus
                        // stealing is enabled.
                        if (stealFocus) {
                            this.panel.reveal(viewColumn, false);
                        }

                        // Also send onEnterPerformanceMode message
                        setTimeout(() => {
                            if (this.panel && !this.compilationFailed) {
                                this.panel.webview.postMessage({
                                    command: "onEnterPerformanceMode",
                                    text: ""
                                });
                            }
                        }, 100);
                    } else {
                    }
                }, 200); // Wait 200ms for compilation to start and errors to appear
            }
        }

        this.setCabbageSrcDirectoryIfEmpty();
    }

    /**
     * Filters large JSON payloads from log output to prevent performance issues.
     * If the message is a large JSON object/array, returns a summary instead.
     * @param message The message to potentially filter
     * @param source Optional source identifier for debugging
     * @returns The original message or a summary if it's a large JSON payload
     */
    private static filterLargeJson(message: string, source?: string): string {
        const MAX_LOG_LENGTH = 500; // characters
        if (message.length > MAX_LOG_LENGTH) {
            const trimmed = message.trim();
            // Check if it looks like JSON
            if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
                (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
                const sourceInfo = source ? ` from ${source}` : '';
                const preview = trimmed.substring(0, 100).replace(/\n/g, ' ');
                return `[Large JSON payload suppressed${sourceInfo}: ${message.length} bytes]\nPreview: ${preview}...`;
            }
        }
        return message;
    }

    /**
     * Start Cabbage Server as a background process
     * Uses stdin/stdout pipes for communication instead of WebSocket
     * @returns 
     */
    static async startCabbageProcess(): Promise<boolean> {
        const config = vscode.workspace.getConfiguration("cabbage");
        const proBinaryPath = config.get<string>("pathToCabbageProBinary") || '';
        const proAppEnabled = config.get<boolean>("proAppEnabled", true);

        // Check if Pro binary path is set and valid, and user wants to use Pro CabbageApp
        let command: string;
        if (proBinaryPath && proBinaryPath.trim() !== '' && proAppEnabled) {
            command = Settings.getCabbageProBinaryPath('CabbageApp');
        } else {
            command = Settings.getCabbageBinaryPath('CabbageApp');
        }

        // Guard against installing the wrong package: the backend binary's
        // architecture must be able to run on this machine. An ARM64 backend on
        // an x64 host cannot ever launch (and vice versa); catch it here with a
        // clear message instead of a confusing "Cannot send message" later.
        const binaryArch = readBinaryArch(command);
        if (!isCompatibleArch(binaryArch, process.arch)) {
            const message =
                `Cannot start the Cabbage backend: the bundled binary is ${binaryArch}, but this machine is ${process.arch}. ` +
                `You have the wrong build for your platform — install the ${process.arch} package for your OS.`;
            this.vscodeOutputChannel.appendLine(`ERROR: ${message}`);
            this.vscodeOutputChannel.appendLine(`Binary: ${command}`);
            this.vscodeOutputChannel.show(true);
            vscode.window.showErrorMessage(message);
            return false;
        }

        // Verbose-only spawn stamp so Debug vs Release / stale-copy mixups are obvious.
        // Shows UTC ISO + local mtime of the exact binary being spawned.
        try {
            if (config.get("logVerbose")) {
                const st = fs.statSync(command);
                this.vscodeOutputChannel.appendLine(
                    `Spawning CabbageApp: ${command} | mtime UTC ${st.mtime.toISOString()} | mtime local ${st.mtime.toString()} | ${st.size} bytes`);
            }
        } catch {
            // Stat failure is already handled below via the existence check on spawn error
        }

        // Spawn CabbageApp without port number - it will use stdin/stdout pipes.
        // cp.spawn can throw synchronously (e.g. an unexecutable/foreign-format
        // binary), so wrap it and report rather than leaving a half-started state.
        let backend: cp.ChildProcessWithoutNullStreams;
        try {
            backend = cp.spawn(command, [], {
                stdio: ['pipe', 'pipe', 'pipe'] // stdin, stdout, stderr
            });
        } catch (err) {
            const message = `Failed to launch the Cabbage backend: ${err instanceof Error ? err.message : String(err)}`;
            this.vscodeOutputChannel.appendLine(`ERROR: ${message}`);
            this.vscodeOutputChannel.appendLine(`Binary: ${command}`);
            this.vscodeOutputChannel.show(true);
            vscode.window.showErrorMessage(message);
            return false;
        }

        // Store stdout buffer for JSON line parsing
        let stdoutBuffer = '';
        // Keep a small recent-lines buffer so we can inspect context that
        // appeared before an error line (Csound sometimes emits the useful
        // info in prior lines).
        let recentLines: string[] = [];
        const MAX_RECENT = 12;

        // this.vscodeOutputChannel.clear();
        backend.on('error', (err) => {
            this.vscodeOutputChannel.appendLine('=== CABBAGE PROCESS ERROR ===');
            this.vscodeOutputChannel.appendLine(`Error name: ${err.name}`);
            this.vscodeOutputChannel.appendLine(`Error message: ${err.message}`);
            this.vscodeOutputChannel.appendLine(`Error code: ${(err as any).code || 'unknown'}`);
            this.vscodeOutputChannel.appendLine(`Error errno: ${(err as any).errno || 'unknown'}`);
            this.vscodeOutputChannel.appendLine(`Error syscall: ${(err as any).syscall || 'unknown'}`);
            this.vscodeOutputChannel.appendLine(`Command: ${command}`);
            this.vscodeOutputChannel.appendLine(`Arguments: --startTestServer=false`);
            if (err.stack) {
                this.vscodeOutputChannel.appendLine('Error stack:');
                this.vscodeOutputChannel.appendLine(err.stack);
            }
            this.vscodeOutputChannel.appendLine('=== END ERROR ===');
            this.vscodeOutputChannel.show(true);
            const index = this.processes.indexOf(backend);
            if (index > -1) {
                this.processes.splice(index, 1);
            }
            // The backend is gone whether it crashed or was stopped: keep the
            // public "is the server running" state honest so a dead process
            // doesn't masquerade as a running one.
            this.cabbageServerStarted = false;
            updateCabbageStatusBar(false);
        });

        backend.on('exit', (code, signal) => {
            const index = this.processes.indexOf(backend);
            if (index > -1) {
                this.processes.splice(index, 1);
            }

            // Backend is gone: gate the webview so retained widgets cannot be
            // clicked while nothing backs them. A subsequent server start
            // re-posts backendRestarted and the cycle resumes via backendReady.
            if (this.getPanel()) {
                this.getPanel()!.webview.postMessage({ command: 'backendRestarted' });
            }

            // Same honesty reset as the error handler above.
            this.cabbageServerStarted = false;
            updateCabbageStatusBar(false);

            this.vscodeOutputChannel.appendLine('=== CABBAGE PROCESS EXIT ===');
            this.vscodeOutputChannel.appendLine(`Exit code: ${code}`);
            this.vscodeOutputChannel.appendLine(`Signal: ${signal || 'none'}`);
            this.vscodeOutputChannel.appendLine(`Process ID: ${backend.pid}`);
            this.vscodeOutputChannel.appendLine(`Command: ${command}`);

            if (signal) {
                this.vscodeOutputChannel.appendLine(`Signal details:`);
                switch (signal) {
                    case 'SIGTERM':
                        this.vscodeOutputChannel.appendLine('  - SIGTERM (15): Process was asked to terminate gracefully');
                        break;
                    case 'SIGKILL':
                        this.vscodeOutputChannel.appendLine('  - SIGKILL (9): Process was forcefully killed');
                        break;
                    case 'SIGPIPE':
                        this.vscodeOutputChannel.appendLine('  - SIGPIPE (13): Broken pipe - likely trying to write to closed connection');
                        this.vscodeOutputChannel.appendLine('  - This often indicates pipe communication issues or invalid widget configurations');
                        break;
                    case 'SIGABRT':
                        this.vscodeOutputChannel.appendLine('  - SIGABRT (6): Process aborted - likely due to assertion failure or critical error');
                        break;
                    case 'SIGSEGV':
                        this.vscodeOutputChannel.appendLine('  - SIGSEGV (11): Segmentation fault - memory access violation');
                        break;
                    default:
                        this.vscodeOutputChannel.appendLine(`  - Signal ${signal}: Check system documentation for details`);
                }
            }

            if (code !== null) {
                if (code === 0) {
                    this.vscodeOutputChannel.appendLine('Cabbage server terminated successfully.');
                } else if (code === 3221225785) {
                    this.vscodeOutputChannel.appendLine('Exit code indicates missing or incompatible library - is Csound installed?');
                } else {
                    this.vscodeOutputChannel.appendLine(`Cabbage server terminated with non-zero exit code: ${code}`);
                }
            } else if (signal === 'SIGTERM') {
                // Normal stop: CabbageApp handled the signal and exited on its
                // own, so this is a clean shutdown rather than a crash.
                this.vscodeOutputChannel.appendLine('Cabbage server stopped.');
            }

            this.vscodeOutputChannel.appendLine('=== END EXIT ===');
            this.vscodeOutputChannel.show(true);
        });

        this.processes.push(backend);

        // Handle stdout - parse JSON messages from CabbageApp
        backend.stdout.on("data", async (data: Buffer) => {
            const ignoredTokens = ['RtApi', 'MidiIn', 'iplug::', 'RtAudio', 'RtApiCore', 'RtAudio '];
            const dataString = data.toString();

            // Add to buffer
            stdoutBuffer += dataString;

            // Process complete JSON lines
            let newlineIndex;
            while ((newlineIndex = stdoutBuffer.indexOf('\n')) !== -1) {
                const line = stdoutBuffer.substring(0, newlineIndex).trim();
                stdoutBuffer = stdoutBuffer.substring(newlineIndex + 1);

                // Track recent non-warning lines for richer context when parsing errors
                if (!/^\s*(deprecated|warning)\b[:]?/i.test(line)) {
                    recentLines.push(line);
                    if (recentLines.length > MAX_RECENT) recentLines.shift();
                }

                if (!line) {
                    continue;
                }

                // Check if this is a JSON message from CabbageApp
                if (line.startsWith('CABBAGE_JSON:')) {
                    // Extract the JSON part after the prefix
                    const jsonString = line.substring('CABBAGE_JSON:'.length);
                    try {
                        const msg = JSON.parse(jsonString);

                        // Handle widget update messages
                        if (msg.hasOwnProperty('command')) {
                            if (msg['command'] === 'widgetUpdate') {
                                const panel = Commands.getPanel();
                                if (panel) {
                                    if (msg.hasOwnProperty('widgetJson')) {
                                        let id = msg['id'];

                                        // Always parse and log the widget data
                                        try {
                                            const parsed = JSON.parse(msg['widgetJson']);
                                            const widgetId = id || parsed.id || (parsed.channels && parsed.channels.length > 0 && parsed.channels[0].id);
                                            // if (parsed.samples && Array.isArray(parsed.samples) && parsed.samples.length > 0) {
                                            // } else if (parsed.type === 'genTable') {
                                            // }
                                        } catch (e) {
                                            console.error('Extension: Failed to parse widgetJson:', e);
                                        }

                                        panel.webview.postMessage({
                                            command: 'widgetUpdate',
                                            id: id,
                                            widgetJson: msg['widgetJson'],
                                            currentCsdPath: Commands.getCurrentFileName(),
                                        });
                                    } else if (msg.hasOwnProperty('value')) {
                                        panel.webview.postMessage({
                                            command: 'widgetUpdate',
                                            id: msg['id'],
                                            value: msg['value'],
                                            currentCsdPath: Commands.getCurrentFileName(),
                                        });
                                    }
                                }
                            }
                            else if (msg['command'] === 'failedToCompile') {
                                // Handle panel disposal
                                let panel = Commands.getPanel();
                                if (panel) {
                                    panel.dispose();
                                    panel = undefined;
                                }
                            }
                            else if (msg['command'] === 'vuMeter') {
                                const panel = Commands.getPanel();
                                if (panel) {
                                    panel.webview.postMessage({
                                        command: 'vuMeter',
                                        levels: msg['levels'],
                                        rms: msg['rms'],
                                    });
                                }
                            }
                            else if (msg['command'] === 'csoundOutputUpdate') {
                                // Csound console output (printf, opcode messages, ...):
                                // always forward to the webview so the csoundOutput
                                // widget shows it, independent of logVerbose.
                                const panel = Commands.getPanel();
                                if (panel) {
                                    panel.webview.postMessage({
                                        command: 'csoundOutputUpdate',
                                        text: msg['text'],
                                    });
                                }
                            }
                            else if (msg['command'] === 'backendReady') {
                                // Backend proves audio is flowing (or that no audio
                                // device exists): lift the webview's gated overlay.
                                const panel = Commands.getPanel();
                                if (panel) {
                                    panel.webview.postMessage({
                                        command: 'backendReady',
                                    });
                                }
                            }
                        }
                    } catch (e) {
                        // Failed to parse JSON - log the error
                        // this.vscodeOutputChannel.appendLine(`Error parsing JSON message: ${e}`);
                        // this.vscodeOutputChannel.appendLine(`Raw message: ${jsonString}`);
                    }
                } else {
                    // Not a JSON message - treat as regular log output
                    if (!ignoredTokens.some(token => line.startsWith(token))) {
                        if (line.startsWith('DEBUG:')) {
                            // Only show DEBUG lines if verbose logging is enabled
                            if (vscode.workspace.getConfiguration("cabbage").get("logVerbose")) {
                                this.vscodeOutputChannel.appendLine(line);
                            }
                        } else if (line.startsWith('INFO:')) {
                            // Show INFO lines with the INFO: prefix removed
                            const msg = line.replace('INFO:', '').trim();
                            this.vscodeOutputChannel.appendLine(msg);
                        } else if (line.startsWith('WARNING:')) {
                            // Backend warnings are always shown (the backend
                            // no longer emits a WARNING level, but keep the
                            // branch so any that appear stay visible).
                            this.vscodeOutputChannel.appendLine(line);
                        } else if (line.startsWith('ERROR:')) {
                            // ERROR: prefix is from the C++ backend logger, not Csound.
                            // Show in output but do NOT treat as a Csound compilation error
                            // or dispose the panel.
                            this.vscodeOutputChannel.appendLine(line);
                        } else {
                            // Show other messages as-is (Csound output, etc.)
                            // Check for parsing failure and close panel if needed
                            if (line.includes('Parsing failed due to syntax errors')) {
                                if (this.panel) {
                                    this.panel.dispose();
                                    this.panel = undefined;
                                }
                            }
                            // This is for debugging
                            // If the line begins with a warning or deprecation message,
                            // ignore it for error diagnostics. This avoids confusing
                            // earlier warning lines with later, real errors.
                            if (/^\s*(deprecated|warning)\b[:]?/i.test(line)) {
                                this.vscodeOutputChannel.appendLine(this.filterLargeJson(line, 'stdout-warning'));
                                continue;
                            }

                            // Simple error detection: if line contains "error" or "unable to find opcode"
                            if (line.toLowerCase().includes('error') || /unable to find opcode/i.test(line)) {
                                this.compilationFailed = true;
                                this.lastCsoundErrorMessage = line;

                                // Look for line number in two places:
                                // 1. In the current error line itself: "error: message, line 71"
                                // 2. On the next line: "line 512:"
                                let lineNumber: number | undefined;
                                let errorMessage = line;

                                // First check if the error line itself contains ", line XXX"
                                const inlineMatch = line.match(/,\s*line\s+(\d+)/i);
                                if (inlineMatch) {
                                    lineNumber = parseInt(inlineMatch[1], 10);
                                    errorMessage = line; // Already contains the line number
                                } else {
                                    // Check the next few lines for "line XXX:" pattern
                                    let tempBuf = stdoutBuffer;
                                    for (let i = 0; i < 5; i++) {
                                        const nl = tempBuf.indexOf('\n');
                                        if (nl === -1) break;
                                        const nextLine = tempBuf.substring(0, nl).trim();
                                        tempBuf = tempBuf.substring(nl + 1);

                                        // Look for "line 512:" pattern or "line 512" at end of line
                                        const lineMatch = nextLine.match(/^line\s*(\d+)\s*:?/i) || nextLine.match(/,\s*line\s+(\d+)/i);
                                        if (lineMatch) {
                                            lineNumber = parseInt(lineMatch[1], 10);
                                            errorMessage += ` (line ${lineNumber})`;
                                            break;
                                        }
                                    }
                                }

                                // Create diagnostic
                                try {
                                    if (lineNumber !== undefined) {
                                        // We found a line number - create diagnostic on that line
                                        const targetDoc = this.lastSavedFileName;
                                        if (targetDoc) {
                                            const uri = vscode.Uri.file(targetDoc);
                                            let document = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === targetDoc);
                                            if (!document) {
                                                document = await vscode.workspace.openTextDocument(uri);
                                            }

                                            // Convert to 0-based and clamp to document bounds
                                            const lineIdx = Math.min(Math.max(lineNumber - 1, 0), document.lineCount - 1);
                                            const lineObj = document.lineAt(lineIdx);
                                            const range = new vscode.Range(lineIdx, 0, lineIdx, lineObj.text.length);

                                            const diagnostic = new vscode.Diagnostic(
                                                range,
                                                errorMessage,
                                                vscode.DiagnosticSeverity.Error
                                            );

                                            this.diagnosticCollectionCsound.set(uri, [diagnostic]);
                                        }
                                    }
                                } catch (err) {
                                }

                                // Dispose panel on error
                                if (this.panel) {
                                    this.panel.dispose();
                                    this.panel = undefined;
                                }
                            }
                            this.vscodeOutputChannel.appendLine(this.filterLargeJson(line, 'stdout-error'));
                        }
                    }
                }
            }
        });

        backend.stderr.on("data", (data: { toString: () => string; }) => {
            const dataString = data.toString();

            // Filter out large JSON messages to prevent output window spam
            // (e.g., waveform arrays being sent to stderr for debugging)
            const MAX_LOG_LENGTH = 500; // characters
            if (dataString.length > MAX_LOG_LENGTH) {
                // Check if it looks like JSON
                const trimmed = dataString.trim();
                if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
                    (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
                    // It's likely a large JSON payload - log a summary instead
                    this.vscodeOutputChannel.appendLine(
                        `[Large JSON payload suppressed: ${dataString.length} bytes]`
                    );
                    return;
                }
            }

            // Show stderr output (errors, warnings) - filter large JSON.
            // Apply the same level/token filtering as stdout so verbose-off
            // stays quiet (e.g. RtAudio/MidiIn chatter) and DEBUG lines are
            // gated behind the logVerbose setting.
            const stderrIgnoredTokens = ['RtApi', 'MidiIn', 'iplug::', 'RtAudio', 'RtApiCore', 'RtAudio '];
            const showVerbose = !!vscode.workspace.getConfiguration("cabbage").get("logVerbose");
            for (const rawLine of dataString.split('\n')) {
                const errLine = rawLine.trim();
                if (!errLine) {
                    continue;
                }
                if (stderrIgnoredTokens.some(token => errLine.startsWith(token))) {
                    continue;
                }
                if (errLine.startsWith('DEBUG:') && !showVerbose) {
                    continue;
                }
                this.vscodeOutputChannel.appendLine(this.filterLargeJson(errLine, 'stderr'));
            }
        });
        this.cabbageServerStarted = true;
        return true;

        // No longer need setupWebSocketServer - we're using pipes now
        // Webview will send cabbageIsReadyToLoad when it's ready
    }
    /**
     * Updates, or at least tries, old Cabbage syntax to JSON
     * @returns 
     */
    static async importCabbage2Instrument() {
        const fileUris = await vscode.window.showOpenDialog({
            canSelectMany: false,
            canSelectFiles: true,
            canSelectFolders: false,
            filters: { 'Cabbage / CSD files': ['csd', 'txt'] },
            defaultUri: Commands.lastFileDialogDirectory
                ? vscode.Uri.file(Commands.lastFileDialogDirectory)
                : undefined,
            title: 'Import Cabbage 2 Instrument',
        });

        if (!fileUris || fileUris.length === 0) {
            return;
        }

        const sourceUri = fileUris[0];
        Commands.lastFileDialogDirectory = path.dirname(sourceUri.fsPath);

        let sourceText: string;
        try {
            sourceText = fs.readFileSync(sourceUri.fsPath, 'utf-8');
        } catch (err) {
            vscode.window.showErrorMessage(`Failed to read ${sourceUri.fsPath}: ${err}`);
            return;
        }

        let result;
        try {
            result = convertCabbage2ToCabbage3(sourceText);
        } catch (err) {
            vscode.window.showErrorMessage(`Cabbage 2 import failed: ${err}`);
            return;
        }

        // Write a new Cabbage 3 file next to the source (never overwrite it).
        const dir = path.dirname(sourceUri.fsPath);
        const base = path.basename(sourceUri.fsPath, path.extname(sourceUri.fsPath));
        let targetPath = path.join(dir, `${base}_Cabbage3.csd`);
        let n = 2;
        while (fs.existsSync(targetPath)) {
            targetPath = path.join(dir, `${base}_Cabbage3_${n}.csd`);
            n++;
        }

        const formatCsound = vscode.workspace.getConfiguration('cabbage').get<boolean>('formatCsoundOnImport', true);
        const outputText = formatCsound
            ? ExtensionUtils.formatText(result.text)
            : ExtensionUtils.formatCabbageSection(result.text);

        try {
            fs.writeFileSync(targetPath, outputText, 'utf-8');
        } catch (err) {
            vscode.window.showErrorMessage(`Failed to write ${targetPath}: ${err}`);
            return;
        }

        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
        await vscode.window.showTextDocument(document);

        const output = Commands.getOutputChannel();
        output.appendLine(`Imported Cabbage 2 instrument → ${targetPath}`);
        output.appendLine(result.summary);
        for (const warning of result.warnings) {
            output.appendLine(`  ⚠ ${warning}`);
        }
        if (result.warnings.length > 0) {
            output.show(true);
        }

        vscode.window.showInformationMessage(`Cabbage 2 import: ${result.summary}`);
    }

    /**
     * Adds a new widget to the Cabbage JSON content in the active editor.
     */
    static async addCabbageSection() {
        Commands.getOutputChannel().appendLine('Adding Cabbage section');
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            Commands.getOutputChannel().appendLine('No active editor found');
            return;
        }

        const document = editor.document;
        const config = vscode.workspace.getConfiguration('cabbage');
        const cabbageSectionPosition = config.get('cabbageSectionPlacement', 'top');

        const warningComment = ExtensionUtils.getWarningComment();

        const cabbageContent = warningComment + `
<Cabbage>{
    "widgets": [
        {"type":"form","caption":"Untitled","size":{"height":300,"width":600},"pluginId":"def1"}
    ]
}
</Cabbage>`;

        const edit = new vscode.WorkspaceEdit();

        if (cabbageSectionPosition === 'top') {
            // Insert at the beginning of the file
            edit.insert(document.uri, new vscode.Position(0, 0), cabbageContent);
        } else {
            // Insert after </CsoundSynthesizer> tag
            const text = document.getText();
            const csoundEndTag = '</CsoundSynthesizer>';
            const endIndex = text.indexOf(csoundEndTag);

            if (endIndex !== -1) {
                // Insert after the closing tag
                const insertPosition = document.positionAt(endIndex + csoundEndTag.length);
                edit.insert(document.uri, insertPosition, '\n' + cabbageContent.trim());
            } else {
                // If no CsoundSynthesizer tag found, insert at the end
                const endPosition = document.positionAt(text.length);
                edit.insert(document.uri, endPosition, '\n' + cabbageContent.trim());
            }
        }

        vscode.workspace.applyEdit(edit);
    }

    /**
     * Moves an existing Cabbage section to the opposite position (toggles between top and bottom)
     */
    static async moveCabbageSection() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showErrorMessage('No active editor found');
            return;
        }

        const document = editor.document;
        const text = document.getText();

        // Find existing Cabbage section
        const cabbageRegexWithWarning = /<\!--[\s\S]*?Warning:[\s\S]*?--\>[\s\n]*<Cabbage>([\s\S]*?)<\/Cabbage>/;
        const cabbageRegexWithoutWarning = /<Cabbage>([\s\S]*?)<\/Cabbage>/;
        let cabbageMatch = text.match(cabbageRegexWithWarning);
        let hasWarning = true;

        if (!cabbageMatch) {
            cabbageMatch = text.match(cabbageRegexWithoutWarning);
            hasWarning = false;
        }

        if (!cabbageMatch) {
            vscode.window.showErrorMessage('No Cabbage section found in the current file');
            return;
        }

        // Get the full matched section (including warning if present)
        const cabbageSection = cabbageMatch[0];
        const cabbageSectionStart = cabbageMatch.index!;
        const cabbageSectionEnd = cabbageSectionStart + cabbageSection.length;

        // Determine current position
        const csoundSynthesizerStartTag = '<CsoundSynthesizer>';
        const csoundSynthesizerEndTag = '</CsoundSynthesizer>';
        const csoundStartIndex = text.indexOf(csoundSynthesizerStartTag);
        const csoundEndIndex = text.indexOf(csoundSynthesizerEndTag);

        // Section is at top if it appears before <CsoundSynthesizer>
        const isCurrentlyAtTop = csoundStartIndex !== -1 && cabbageSectionStart < csoundStartIndex;

        // Toggle to opposite position
        const targetPosition = isCurrentlyAtTop ? 'bottom' : 'top';

        const edit = new vscode.WorkspaceEdit();

        // Remove from current position
        const removeRange = new vscode.Range(
            document.positionAt(cabbageSectionStart),
            document.positionAt(cabbageSectionEnd)
        );

        // Also remove trailing newlines after the section
        let endPosition = cabbageSectionEnd;
        while (endPosition < text.length && (text[endPosition] === '\n' || text[endPosition] === '\r')) {
            endPosition++;
        }
        const removeRangeWithNewlines = new vscode.Range(
            document.positionAt(cabbageSectionStart),
            document.positionAt(endPosition)
        );

        edit.delete(document.uri, removeRangeWithNewlines);

        // Insert at target position
        if (targetPosition === 'top') {
            edit.insert(document.uri, new vscode.Position(0, 0), cabbageSection + '\n');
        } else {
            // Insert after </CsoundSynthesizer>
            if (csoundEndIndex !== -1) {
                const insertPosition = document.positionAt(csoundEndIndex + csoundSynthesizerEndTag.length);
                edit.insert(document.uri, insertPosition, '\n' + cabbageSection);
            } else {
                // No closing tag, insert at end
                const endPosition = document.positionAt(text.length);
                edit.insert(document.uri, endPosition, '\n' + cabbageSection);
            }
        }

        const success = await vscode.workspace.applyEdit(edit);
        if (success) {
            vscode.window.showInformationMessage(`Cabbage section moved to ${targetPosition}`);
        } else {
            vscode.window.showErrorMessage('Failed to move Cabbage section');
        }
    }

    /**
     * Checks for the existence of a Cabbage source directory in the settings.
     */
    static async setCabbageSrcDirectoryIfEmpty() {
        let settings = await Settings.getCabbageSettings();
        const dirs = getJsSourceDirs(settings);
        if (dirs.length === 0) {
            const newPath = Settings.getPathJsSourceDir();
            settings.currentConfig.jsSourceDir = newPath ? [newPath] : [];
            await Settings.setCabbageSettings(settings);
        }
    }


    /**
     * Get the current cabbage code
     * @param editor 
     * @returns Returns the current cabbage JSON code
     */
    static getCabbageContent(editor: vscode.TextEditor): { content: string, range: vscode.Range | null } {
        if (!editor) {
            vscode.window.showErrorMessage("No active editor found.");
            return { content: '', range: null };
        }

        const document = editor.document;
        const text = document.getText();

        const startTag = '<Cabbage>';
        const endTag = '</Cabbage>';

        const startIndex = text.indexOf(startTag);
        const endIndex = text.indexOf(endTag);

        if (startIndex === -1 || endIndex === -1 || startIndex > endIndex) {
            vscode.window.showErrorMessage("Cabbage section not found or is invalid.");
            return { content: '', range: null };
        }

        const startPos = document.positionAt(startIndex + startTag.length);
        const endPos = document.positionAt(endIndex);
        const range = new vscode.Range(startPos, endPos);
        const cabbageContent = document.getText(range).trim();

        return { content: cabbageContent, range };
    }

    /**
     * Reads the `<Cabbage>` section from the active editor without surfacing
     * user-facing errors (used by background kit resolution, where there may be
     * no active editor or the active file may not be a CSD).
     */
    private static getActiveCabbageContent(): string {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !editor.document.fileName.toLowerCase().endsWith('.csd')) {
            return '';
        }
        const text = editor.document.getText();
        const start = text.indexOf('<Cabbage>');
        const end = text.indexOf('</Cabbage>');
        if (start === -1 || end === -1 || start > end) {
            return '';
        }
        return text.substring(start + '<Cabbage>'.length, end).trim();
    }

    /**
     * Resolves the effective widget kit for an instrument. A top-level `kit`
     * property in the Cabbage JSON overrides the global `cabbage.widgetKit`
     * setting, letting each instrument pin its own kit.
     *
     * @param cabbageContent The raw `<Cabbage>` JSON (empty when unavailable).
     */
    static resolveActiveKit(cabbageContent: string = ''): string {
        const global = vscode.workspace.getConfiguration('cabbage').get<string>('widgetKit', '') || '';
        if (!cabbageContent) {
            return global;
        }
        try {
            const parsed = parseCabbageJSON(cabbageContent);
            const root = parsed.root;
            const kit = root && !Array.isArray(root) && typeof root === 'object' ? root.kit : undefined;
            return (typeof kit === 'string' && kit.trim()) ? kit.trim() : global;
        } catch {
            return global;
        }
    }

    /**
     * Collapse the Cabbage JSON content in the active editor.
     */
    static collapseCabbageJSON() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return; // Exit if no active editor
        }

        const { content: cabbageContent, range } = Commands.getCabbageContent(editor);
        if (!range) {
            return; // Exit if the range is invalid
        }

        // Collapse the Cabbage content
        const collapsedContent = ExtensionUtils.collapseCabbageContent(cabbageContent);

        // Update the document with the collapsed content
        const edit = new vscode.WorkspaceEdit();
        edit.replace(editor.document.uri, range, collapsedContent); // Replace with collapsed content only
        return vscode.workspace.applyEdit(edit);
    }

    /**
     * Expands the Cabbage JSON content in the active editor.
     */
    static expandCabbageJSON() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        const { content: cabbageContent, range } = Commands.getCabbageContent(editor);
        if (!range) { return; }; // Exit if the range is invalid

        try {
            const config = vscode.workspace.getConfiguration("cabbage");
            const indentSpaces = config.get("jsonIndentSpaces", 4);
            const maxLength = config.get("jsonMaxLength", 120);

            // Reformat the existing text directly so JSONC comments survive.
            const formattedJson = formatJsonText(cabbageContent, { maxLength: maxLength, indent: indentSpaces });

            editor.edit(editBuilder => {
                editBuilder.replace(range, '\n' + formattedJson + '\n');
            });

        } catch (error) {
            vscode.window.showErrorMessage("Failed to format JSON content. Please ensure it is valid JSON.");
        }
    }



    /**
     * Creates a new file with predefined content based on the type and opens it in a new tab.
     * @param type The type of the new file to create.
     */
    /**
     * Traverses upward from startDir looking for a directory that contains a .csd
     * file whose name matches the directory name (e.g. MyPlugin/MyPlugin.csd).
     * This identifies the Cabbage project root regardless of which file is active.
     * Returns null if no such directory is found before reaching the workspace root
     * or the filesystem root.
     */
    private static findCabbageProjectRoot(startDir: string): string | null {
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        let dir = startDir;

        while (true) {
            const folderName = path.basename(dir);
            const csdPath = path.join(dir, folderName + '.csd');
            if (fs.existsSync(csdPath)) {
                return dir;
            }
            const parent = path.dirname(dir);
            // Stop at workspace root or filesystem root
            if (parent === dir || (workspaceRoot && dir === workspaceRoot)) {
                break;
            }
            dir = parent;
        }
        return null;
    }

    /**
     * Creates a cabbage.project.json file at the Cabbage project root —
     * the nearest ancestor directory containing a .csd whose name matches
     * the folder name. Falls back to the workspace root if none is found.
     */
    static async createCabbageProjectFile() {
        const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

        const startDir = activeFile
            ? path.dirname(activeFile)
            : workspaceFolder?.uri.fsPath;

        if (!startDir) {
            vscode.window.showErrorMessage('Cabbage: Open a workspace folder or .csd file first.');
            return;
        }

        // Prefer the detected project root; fall back to workspace root, then startDir
        const targetDir =
            Commands.findCabbageProjectRoot(startDir) ??
            workspaceFolder?.uri.fsPath ??
            startDir;

        if (!targetDir) {
            vscode.window.showErrorMessage('Cabbage: Open a workspace folder or .csd file first.');
            return;
        }

        const destPath = path.join(targetDir, 'cabbage.project.json');

        if (fs.existsSync(destPath)) {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(destPath));
            await vscode.window.showTextDocument(doc);
            vscode.window.showInformationMessage('cabbage.project.json already exists — opened for editing.');
            return;
        }

        const content = [
            '{',
            '  // Entry point for the custom UI.',
            '  // Use a localhost URL to connect to a running dev server (e.g. Vite) with live reload:',
            '  //   "entry": "http://localhost:5173"',
            '  // Use a relative file path to load a built or plain-HTML file directly:',
            '  //   "entry": "dist/index.html"',
            '  "entry": "index.html"',
            '}'
        ].join('\n');

        const fileContent = new TextEncoder().encode(content);
        await vscode.workspace.fs.writeFile(vscode.Uri.file(destPath), fileContent);

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(destPath));
        await vscode.window.showTextDocument(doc);
    }

    static async createNewCabbageFile(type: string) {
        // Get the new file contents based on the type
        const newFileContents = ExtensionUtils.getNewCabbageFile(type);
        if (!newFileContents) {
            vscode.window.showErrorMessage(`Failed to create new ${type} file`);
            return;
        }
        // Show save dialog with CSD file filter
        // Default to workspace root if available, otherwise user's home directory
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const defaultUri = workspaceFolder
            ? vscode.Uri.joinPath(workspaceFolder.uri, 'Untitled.csd')
            : vscode.Uri.file('Untitled.csd');

        const fileUri = await vscode.window.showSaveDialog({
            filters: {
                'Csound CSD': ['csd']
            },
            defaultUri: defaultUri,
            saveLabel: `Create New ${type === 'effect' ? 'Effect' : 'Synth'}`
        });

        if (!fileUri) {
            return; // User cancelled
        }

        // Write the file
        const fileContent = new TextEncoder().encode(newFileContents);
        await vscode.workspace.fs.writeFile(fileUri, fileContent);

        // Open the new file
        const document = await vscode.workspace.openTextDocument(fileUri);
        await vscode.window.showTextDocument(document);
    }


    /**
     * Formats the document content by applying predefined formatting rules.
     * The formatting rules are defined in the ExtensionUtils class.
     * @returns A promise that resolves when the document is formatted.
     */
    static async formatDocument() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) { return; }

        const text = editor.document.getText();
        const formattedText = ExtensionUtils.formatText(text);

        const edit = new vscode.WorkspaceEdit();
        edit.replace(editor.document.uri, new vscode.Range(0, 0, editor.document.lineCount, 0), formattedText);
        await vscode.workspace.applyEdit(edit);
    }

    /**
     * Retrieves all .csd files in a directory.
     * @param directory The directory to search for .csd files.
     * @returns An array of .csd file paths.
     */
    // Function to get all .csd files in a directory with full absolute paths
    static getCsdFiles(directory: string): string[] {
        try {
            const files = fs.readdirSync(directory);
            return files
                .filter(file => file.endsWith('.csd'))
                .map(file => path.join(directory, file)); // Construct full absolute paths
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to read directory: ${directory}`);
            return [];
        }
    }

    /**
    * Function to check if a file is a protected example file
    * @param filePath The file path to check.
    * @returns True if the file is a protected example, false otherwise
    */
    static isProtectedExample(filePath: string): boolean {
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (!extension) {
            return false;
        }
        const examplesPath = path.join(extension.extensionPath, 'examples');
        return filePath.startsWith(examplesPath);
    }

    /**
     * Provides a dropdown list of examples for the user to open
     * in the editor.
     * @returns A promise that resolves when the user selects an example.
     */
    static async openCabbageExample() {
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (!extension) {
            vscode.window.showErrorMessage('Cabbage extension not found.');
            return;
        }
        const examplesPath = path.join(extension.extensionPath, 'examples');
        const csdFiles = Commands.getCsdFiles(examplesPath);


        // Show available examples in a drop-down (QuickPick)
        const selectedExample = await vscode.window.showQuickPick(
            csdFiles.map(file => path.basename(file)), // Display only the filenames
            { placeHolder: 'Select a Cabbage example to open' }
        );

        if (selectedExample) {
            const selectedExamplePath = csdFiles.find(file => path.basename(file) === selectedExample);
            if (selectedExamplePath) {
                const document = await vscode.workspace.openTextDocument(selectedExamplePath);
                await vscode.window.showTextDocument(document);
            }
        } else {
            vscode.window.showWarningMessage('No example file selected.');
        }
    }

    /**
     * Checks if the provided document contains Cabbage tags.
     * @param document The document to check.
     * @returns True if the document contains Cabbage tags, false otherwise.
     */
    static async hasCabbageTags(document: vscode.TextDocument): Promise<boolean> {
        const text = document.getText();
        return text.includes('<Cabbage>') && text.includes('</Cabbage>');
    }

    /**
     * Returns the server state.
     * @returns true/false depending on server status.
     */
    static hasCabbageServerStarted(): boolean {
        return this.cabbageServerStarted;
    }

    /**
     * Retrieves the Webview panel for the UI editor if it exists.
     * @returns The Webview panel or undefined.
     */
    static getPanel(): vscode.WebviewPanel | undefined {
        return this.panel;
    }

    /**
     * Marks a save as part of an explicit compile (for example, saving from
     * the UI panel). The save event will not trigger a second compile.
     */
    static beginProgrammaticCompile(document: vscode.TextDocument): void {
        this.programmaticCompileUris.add(document.uri.toString());
    }

    static endProgrammaticCompile(document: vscode.TextDocument): void {
        this.programmaticCompileUris.delete(document.uri.toString());
    }

    /**
     * Returns false while a document is being saved by an explicit compile.
     */
    static shouldCompileOnSave(document: vscode.TextDocument): boolean {
        return !this.programmaticCompileUris.has(document.uri.toString());
    }

    /**
     * Scan configured custom-widget directories and push the result to the
     * open webview. Safe to call when no panel exists. Used on first load
     * and after creating a widget / restarting the backend, so a newly saved
     * widget shows up in the insert menu without recreating the panel.
     */
    static async pushCustomWidgetInfo(): Promise<void> {
        const panel = Commands.getPanel();
        if (!panel) {
            return;
        }
        try {
            const cwDirs = await ExtensionUtils.getCustomWidgetDirectories();
            console.warn('Cabbage: customWidgetInfo push - scanning dirs:', cwDirs);
            const cwWidgets: Array<{ widgetType: string, filename: string, className: string, webviewPath: string, category: string }> = [];
            const seenTypes = new Set<string>();
            for (const dir of cwDirs) {
                const found = await ExtensionUtils.scanForCustomWidgets(dir);
                console.warn(`Cabbage: customWidgetInfo push - dir "${dir}" found ${found.length} widgets:`, found.map(w => w.widgetType));
                for (const w of found) {
                    if (seenTypes.has(w.widgetType)) {
                        console.warn(`Cabbage: duplicate custom widget type "${w.widgetType}" in "${dir}" ignored (first match wins)`);
                        continue;
                    }
                    const fp = path.join(dir, w.filename);
                    const uri = Commands.getPanel()?.webview.asWebviewUri(vscode.Uri.file(fp));
                    if (uri) {
                        seenTypes.add(w.widgetType);
                        cwWidgets.push({ widgetType: w.widgetType, filename: w.filename, className: w.className, webviewPath: uri.toString(true), category: w.category });
                    }
                }
            }

            // Widget kits (bundled + user). Kit widgets may override built-in
            // types; the active kit is chosen via `cabbage.widgetKit`, but a
            // top-level `kit` property in the CSD overrides it per instrument.
            const activeKit = Commands.resolveActiveKit(Commands.getActiveCabbageContent());
            const kits = await ExtensionUtils.getWidgetKits();
            const kitPayloads: Array<{
                id: string;
                name: string;
                description?: string;
                widgets: Array<{ widgetType: string, filename: string, className: string, webviewPath: string, category: string }>;
            }> = [];
            for (const kit of kits) {
                const kitWidgets: Array<{ widgetType: string, filename: string, className: string, webviewPath: string, category: string }> = [];
                for (const w of kit.widgets) {
                    const fp = path.join(kit.directory, w.filename);
                    const uri = Commands.getPanel()?.webview.asWebviewUri(vscode.Uri.file(fp));
                    if (!uri) {
                        continue;
                    }
                    kitWidgets.push({
                        widgetType: w.widgetType,
                        filename: w.filename,
                        className: w.className,
                        webviewPath: uri.toString(true),
                        category: w.category,
                    });
                }
                kitPayloads.push({ id: kit.id, name: kit.name, description: kit.description, widgets: kitWidgets });
            }

            const target = Commands.getPanel();
            if (!target) {
                return;
            }
            console.warn(
                'Cabbage: customWidgetInfo push - sending',
                cwWidgets.length,
                'widgets and',
                kitPayloads.length,
                'kits (active:',
                activeKit || 'none',
                ')',
            );
            target.webview.postMessage({ command: 'customWidgetInfo', widgets: cwWidgets, kits: kitPayloads, activeKit });
        } catch (cwErr) {
            console.error('Cabbage: Error pushing customWidgetInfo:', cwErr);
            const target = Commands.getPanel();
            if (target) {
                target.webview.postMessage({ command: 'customWidgetInfo', widgets: [], kits: [], activeKit: '' });
            }
        }
    }

    /**
     * Packages a customised built-in widget into a widget kit as a preset
     * subclass. Invoked by the webview "Add to Custom Kit" context-menu action.
     *
     * The generated file extends the built-in widget class (so it keeps
     * receiving upstream fixes) and only overrides the default props captured
     * from the widget. Properties the user leaves unchecked are added to
     * `hiddenProps`, locking them in the property panel.
     *
     * @param message Webview message whose `text` is JSON `{ type, props }`
     */
    static async addWidgetToCustomKit(message: any): Promise<void> {
        let payload: { type?: unknown; props?: unknown };
        try {
            payload = JSON.parse(typeof message?.text === 'string' ? message.text : '{}');
        } catch {
            vscode.window.showErrorMessage('Cabbage: Could not read the widget data for the custom kit.');
            return;
        }

        const type = typeof payload.type === 'string' ? payload.type : '';
        const rawProps = payload.props;
        if (!type || !rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps)) {
            vscode.window.showErrorMessage('Cabbage: "Add to Custom Kit" received invalid widget data.');
            return;
        }
        const props = rawProps as Record<string, any>;

        if (!BUILT_IN_WIDGET_CLASS_NAMES[type]) {
            vscode.window.showErrorMessage(
                `Cabbage: "Add to Custom Kit" is only available for built-in widgets ("${type}" is not built in).`,
            );
            return;
        }

        // 1. Ensure a custom widget folder exists, reusing the setup flow.
        let widgetsDirs = await ExtensionUtils.getCustomWidgetDirectories();
        if (widgetsDirs.length === 0) {
            const choice = await vscode.window.showInformationMessage(
                'Cabbage: No custom widget folder is configured. Create one now?',
                { modal: true },
                'Create Folder',
            );
            if (choice !== 'Create Folder') {
                return;
            }
            await Settings.selectCustomWidgetDirectory();
            widgetsDirs = await ExtensionUtils.getCustomWidgetDirectories();
            if (widgetsDirs.length === 0) {
                vscode.window.showErrorMessage(
                    'Cabbage: No custom widget folder configured — cannot add to a kit.',
                );
                return;
            }
        }

        // 2. Pick the custom widgets folder to add the kit to.
        let widgetsDir = widgetsDirs[0];
        if (widgetsDirs.length > 1) {
            const picked = await vscode.window.showQuickPick(
                widgetsDirs.map((dir) => ({ label: dir, description: path.join(dir, 'kits') })),
                { placeHolder: 'Select the custom widget folder that holds the kit' },
            );
            if (!picked) {
                return;
            }
            widgetsDir = picked.label;
        }

        // 3. Pick an existing kit or create a new one.
        const kit = await Commands.pickOrCreateKit(widgetsDir);
        if (!kit) {
            return;
        }

        // 4. Choose which properties stay editable. Checked = editable in the
        // property panel; unchecked = locked (added to hiddenProps). Style
        // properties start unchecked so the captured skin is stable.
        const rows = flattenPropsForPicker(props);
        if (rows.length === 0) {
            vscode.window.showErrorMessage('Cabbage: This widget has no configurable properties to export.');
            return;
        }
        const checkedRows = await vscode.window.showQuickPick(
            Commands.buildPropertyPickerItems(rows),
            {
                canPickMany: true,
                placeHolder: 'Checked properties stay editable in the property panel; unchecked are locked (style starts locked).',
                matchOnDescription: true,
            },
        );
        if (!checkedRows) {
            return;
        }
        const checkedPaths = new Set(checkedRows.filter((item) => item.row).map((item) => item.row!.path));
        const uncheckedPaths = rows
            .filter((row) => !checkedPaths.has(row.path))
            .map((row) => row.path);

        // 5. Generate and write the preset file.
        const preset = toKitPresetProps(props);
        const hiddenProps = buildHiddenProps(uncheckedPaths);
        const className = `Themed${type.charAt(0).toUpperCase()}${type.slice(1)}`;

        // Kit widgets must live in a subfolder of <widgets>/kits, never directly
        // in kits/ itself. Validate the resolved paths defensively in case a
        // scanned filename ever contains traversal segments.
        const kitsRoot = path.resolve(widgetsDir, 'kits');
        const kitDir = path.resolve(kit.directory);
        if (kitDir === kitsRoot || !kitDir.startsWith(kitsRoot + path.sep)) {
            vscode.window.showErrorMessage(
                `Cabbage: Refusing to write a kit widget outside a kit folder in ${kitsRoot}.`,
            );
            return;
        }

        // A kit supports one override per type. If this kit already overrides
        // the type under a different filename, overwrite that file so we don't
        // create a second conflicting declaration.
        const existingOverride = kit.widgets.find((widget) => widget.widgetType === type);
        const fileName = existingOverride ? existingOverride.filename : `${type}.js`;
        const filePath = path.resolve(kitDir, fileName);
        if (filePath === kitDir || !filePath.startsWith(kitDir + path.sep)) {
            vscode.window.showErrorMessage(
                `Cabbage: Refusing to write a kit widget outside ${kitDir}.`,
            );
            return;
        }

        if (fs.existsSync(filePath)) {
            const replace = await vscode.window.showWarningMessage(
                `Kit "${kit.name}" already has a ${type} widget (${fileName}). Replace it?`,
                { modal: true },
                'Replace',
            );
            if (replace !== 'Replace') {
                return;
            }
        }

        let source: string;
        try {
            source = buildKitWidgetSource({ type, className, preset, hiddenProps, kitName: kit.name });
        } catch (err) {
            vscode.window.showErrorMessage(`Cabbage: Failed to generate kit widget: ${String(err)}`);
            return;
        }

        try {
            await vscode.workspace.fs.writeFile(
                vscode.Uri.file(filePath),
                new TextEncoder().encode(source),
            );
        } catch (err) {
            console.error('Cabbage: Failed to write kit widget', err);
            vscode.window.showErrorMessage(`Cabbage: Failed to write ${filePath}: ${String(err)}`);
            return;
        }

        // 6. Refresh the registry so the new override is known immediately.
        await Commands.pushCustomWidgetInfo();

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
        await vscode.window.showTextDocument(doc);

        const config = vscode.workspace.getConfiguration('cabbage');
        const activeKit = config.get<string>('widgetKit', '') || '';
        if (activeKit === kit.id) {
            vscode.window.showInformationMessage(
                `Cabbage: Updated the "${type}" widget in kit "${kit.name}". Reload the instrument to see the change.`,
            );
            return;
        }

        const action = await vscode.window.showInformationMessage(
            `Cabbage: Added the "${type}" widget to kit "${kit.name}".`,
            'Activate Kit',
        );
        if (action === 'Activate Kit') {
            const inspected = config.inspect<string>('widgetKit');
            const target = inspected?.workspaceValue !== undefined
                ? vscode.ConfigurationTarget.Workspace
                : vscode.ConfigurationTarget.Global;
            await config.update('widgetKit', kit.id, target);
        }
    }

    /**
     * Picks an existing kit in `widgetsDir` or creates a new kit folder with a
     * `kit.json` manifest. Returns null when the user cancels.
     */
    private static async pickOrCreateKit(widgetsDir: string): Promise<WidgetKit | null> {
        const kits = await scanForWidgetKits(widgetsDir);

        interface KitPick extends vscode.QuickPickItem {
            kit?: WidgetKit;
            create?: boolean;
        }

        const items: KitPick[] = kits.map((kit) => ({
            label: kit.name || kit.id,
            description: kit.id,
            detail: kit.description || kit.directory,
            kit,
        }));
        items.push({ label: '$(add) New kit…', create: true });

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: kits.length
                ? 'Select a kit to add the widget to, or create a new one'
                : 'No kits yet — create a new one',
            matchOnDescription: true,
        });
        if (!picked) {
            return null;
        }
        if (picked.kit) {
            return picked.kit;
        }

        const name = await vscode.window.showInputBox({
            prompt: 'Name for the new widget kit',
            placeHolder: 'e.g. Studio Blue',
            validateInput: (value) => {
                const trimmed = (value || '').trim();
                if (!trimmed) {
                    return 'Enter a name for the kit.';
                }
                if (!/[A-Za-z0-9]/.test(trimmed)) {
                    return 'Use at least one letter or number.';
                }
                return undefined;
            },
        });
        if (!name) {
            return null;
        }

        const folderName = Commands.slugifyKitName(name);
        if (!folderName) {
            vscode.window.showErrorMessage('Cabbage: Could not derive a folder name from that kit name.');
            return null;
        }

        // Reject ids that collide with a bundled or already-discovered kit;
        // bundled kits win at load time, so a duplicate would be shadowed.
        const knownKitIds = new Set((await ExtensionUtils.getWidgetKits()).map((kit) => kit.id));
        if (knownKitIds.has(folderName)) {
            vscode.window.showErrorMessage(
                `Cabbage: A kit with id "${folderName}" already exists. Choose a different name.`,
            );
            return null;
        }

        const kitDir = path.join(widgetsDir, 'kits', folderName);
        if (fs.existsSync(kitDir)) {
            vscode.window.showErrorMessage(`Cabbage: A kit folder named "${folderName}" already exists.`);
            return null;
        }

        try {
            await vscode.workspace.fs.createDirectory(vscode.Uri.file(kitDir));
            const manifest = JSON.stringify({ id: folderName, name: name.trim() }, null, 2) + '\n';
            await vscode.workspace.fs.writeFile(
                vscode.Uri.file(path.join(kitDir, 'kit.json')),
                new TextEncoder().encode(manifest),
            );
        } catch (err) {
            console.error('Cabbage: Failed to create kit folder', err);
            vscode.window.showErrorMessage(`Cabbage: Failed to create kit folder: ${String(err)}`);
            return null;
        }

        return { id: folderName, name: name.trim(), directory: kitDir, widgets: [] };
    }

    /** Converts a human kit name into a filesystem/id-safe slug. */
    private static slugifyKitName(name: string): string {
        return name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 64);
    }

    /**
     * Builds the grouped, multi-select QuickPick items for the editable-property
     * picker. Rows are grouped under a separator for each top-level key.
     */
    private static buildPropertyPickerItems(
        rows: EditablePropEntry[],
    ): Array<vscode.QuickPickItem & { row?: EditablePropEntry }> {
        const items: Array<vscode.QuickPickItem & { row?: EditablePropEntry }> = [];
        let currentGroup = '';
        for (const row of rows) {
            const group = row.path.split('.')[0] || row.path;
            if (group !== currentGroup) {
                currentGroup = group;
                items.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
            }
            items.push({
                label: row.path,
                description: row.description,
                picked: row.editableByDefault,
                row,
            });
        }
        return items;
    }

    /**
     * Prompts for the active widget kit and stores the choice in the
     * `cabbage.widgetKit` setting. Changing the setting triggers a rescan via
     * the configuration watcher.
     */
    static async selectWidgetKit(): Promise<void> {
        try {
            const kits = await ExtensionUtils.getWidgetKits();
            const config = vscode.workspace.getConfiguration('cabbage');
            const current = config.get<string>('widgetKit', '') || '';

            interface KitPick extends vscode.QuickPickItem {
                kitId: string;
            }

            const items: KitPick[] = [{
                label: '$(circle-slash) None',
                description: current === '' ? 'Active — built-in widgets' : 'Use built-in widgets',
                kitId: '',
            }];
            for (const kit of kits) {
                items.push({
                    label: kit.name || kit.id,
                    description: current === kit.id ? `Active — ${kit.id}` : kit.id,
                    detail: kit.description
                        || `${kit.widgets.length} widget${kit.widgets.length === 1 ? '' : 's'}`,
                    kitId: kit.id,
                });
            }

            const picked = await vscode.window.showQuickPick(items, {
                placeHolder: 'Select the active widget kit',
                matchOnDescription: true,
                matchOnDetail: true,
            });
            if (!picked || picked.kitId === current) {
                return;
            }

            // A workspace value overrides the global value. Update the scope
            // that is actually in effect, otherwise the QuickPick reports a
            // successful change while the active kit stays the same.
            const inspected = config.inspect<string>('widgetKit');
            const target = inspected?.workspaceValue !== undefined
                ? vscode.ConfigurationTarget.Workspace
                : vscode.ConfigurationTarget.Global;
            await config.update('widgetKit', picked.kitId, target);
            Commands.vscodeOutputChannel.appendLine(
                `Cabbage: widget kit set to ${picked.kitId || '(none)'}`);
        } catch (err) {
            console.error('Cabbage: Failed to select widget kit', err);
            vscode.window.showErrorMessage(`Cabbage: Failed to select widget kit: ${String(err)}`);
        }
    }

    /**
     * Retrieves the list of processes managed by the Commands class.
     * @returns An array of active or undefined child processes.
     */
    static getProcesses(): (cp.ChildProcess | undefined)[] {
        return this.processes;
    }

    /**
     * Report-only installation validation ("doctor"). Reads the shared
     * settings file without creating it, runs every probe in
     * validateInstallation.ts, prints the report to the output channel and
     * shows a summary notification. Makes no changes of any kind.
     */
    static async validateInstallation(): Promise<void> {
        const channel = Commands.getOutputChannel();
        const settingsPath = Settings.getCabbageSettingsFilePath();
        let settingsFileText: string | undefined;
        try {
            const data = await vscode.workspace.fs.readFile(vscode.Uri.file(settingsPath));
            settingsFileText = new TextDecoder('utf-8').decode(data);
        } catch {
            settingsFileText = undefined; // Missing or unreadable — reported as a finding below.
        }
        const exists = (p: string): boolean => {
            try {
                return fs.existsSync(p);
            } catch {
                return false;
            }
        };
        const listFiles = (dir: string): string[] =>
            fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
        const listDirectories = (dir: string): string[] =>
            fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
        const isDirectory = (p: string): boolean => {
            try {
                return fs.statSync(p).isDirectory();
            } catch {
                return false;
            }
        };
        const pluginBinaries: PluginBinarySpec[] = [
            { type: 'VST3 effect', path: Settings.getCabbageBinaryPath('CabbagePluginEffect'), required: true },
            { type: 'VST3 synth', path: Settings.getCabbageBinaryPath('CabbagePluginSynth'), required: true },
            { type: 'CLAP effect', path: Settings.getCabbageBinaryPath('CabbagePluginCLAPEffect'), required: true },
            { type: 'CLAP synth', path: Settings.getCabbageBinaryPath('CabbagePluginCLAPSynth'), required: true },
        ];
        if (os.platform() === 'darwin') {
            pluginBinaries.push(
                { type: 'VST3 effect (ARA)', path: Settings.getCabbageBinaryPath('CabbagePluginEffectARA'), required: false },
                { type: 'VST3 synth (ARA)', path: Settings.getCabbageBinaryPath('CabbagePluginSynthARA'), required: false },
                { type: 'AUv2 effect', path: Settings.getCabbageBinaryPath('CabbageAUv2Effect'), required: false },
                { type: 'AUv2 synth', path: Settings.getCabbageBinaryPath('CabbageAUv2Synth'), required: false },
                { type: 'AUv2 MIDI FX', path: Settings.getCabbageBinaryPath('CabbageAUv2MidiFx'), required: false },
            );
        } else if (os.platform() === 'win32') {
            pluginBinaries.push(
                { type: 'VST3 effect (ARA)', path: Settings.getCabbageBinaryPath('CabbagePluginEffectARA'), required: false },
                { type: 'VST3 synth (ARA)', path: Settings.getCabbageBinaryPath('CabbagePluginSynthARA'), required: false },
            );
        }
        const pathEnv = process.env.PATH || '';
        const isOnPath = (name: string): boolean =>
            pathEnv.split(path.delimiter).some((d) => {
                try {
                    return fs.existsSync(path.join(d, name));
                } catch {
                    return false;
                }
            });
        const isExecutable = (p: string): boolean => {
            try {
                fs.accessSync(p, fs.constants.X_OK);
                return true;
            } catch {
                return false;
            }
        };
        // Node reports the glibc it is linked against, which is the same
        // loader CabbageApp will use. Absent on musl/Alpine and non-Linux.
        let hostGlibcVersion: string | undefined;
        if (os.platform() === 'linux') {
            try {
                const report = process.report?.getReport() as unknown as {
                    header?: { glibcVersionRuntime?: string };
                } | undefined;
                hostGlibcVersion = report?.header?.glibcVersionRuntime;
            } catch {
                hostGlibcVersion = undefined;
            }
        }
        const env: ValidationEnv = {
            platform: os.platform(),
            settingsPath,
            legacySettingsPath: Settings.getLegacyWindowsSettingsFilePath(),
            settingsFileText,
            expectedPrimarySourceDir: Settings.getPathJsSourceDir(),
            cabbageAppBinaryPath: Settings.getCabbageBinaryPath('CabbageApp'),
            proServiceBinaryPath: Settings.getCabbageProBinaryPath('CabbageApp'),
            proAppEnabled: vscode.workspace.getConfiguration('cabbage').get<boolean>('proAppEnabled', true),
            exists,
            listFiles,
            isOnPath,
            isExecutable,
            hostArch: process.arch,
            readBinaryArch,
            readGlibcRequirements,
            hostGlibcVersion,
            realpath: (p: string): string => fs.realpathSync(p),
            pluginBinaries,
            isDirectory,
            listDirectories,
        };
        const results = runAllChecks(env);
        channel.appendLine(formatReport(results));
        channel.show(true);
        const { fails, warns } = summarize(results);
        if (fails === 0 && warns === 0) {
            vscode.window.showInformationMessage('Cabbage installation looks healthy.');
        } else {
            const action = await vscode.window.showWarningMessage(
                `Cabbage installation check: ${fails} failure(s), ${warns} warning(s). Remedies are listed in the Cabbage output channel.`,
                'Show Details');
            if (action === 'Show Details') {
                channel.show(true);
            }
        }
    }

    /**
     * 
     */
    static openOpcodeReference(context: vscode.ExtensionContext) {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showInformationMessage('No active editor');
            return;
        }

        const document = editor.document;
        const position = editor.selection.active;
        const wordRange = document.getWordRangeAtPosition(position);

        if (!wordRange) {
            vscode.window.showInformationMessage('No word under cursor');
            return;
        }

        const word = document.getText(wordRange);
        const url = `https://csound.com/manual/opcodes/${word}/`;

        vscode.env.openExternal(vscode.Uri.parse(url));
    }
    /**
     * Retrieves the output channel for the extension, initializing it if necessary.
     * @returns The output channel for Cabbage output.
     */
    static getOutputChannel(): vscode.OutputChannel {
        if (!this.vscodeOutputChannel) {
            this.vscodeOutputChannel = vscode.window.createOutputChannel("Cabbage output");
        }
        return this.vscodeOutputChannel;
    }

    /**
     * Sets JSON validation diagnostics for a document.
     * @param uri The document URI
     * @param diagnostics Array of diagnostics to set
     */
    static setJSONDiagnostics(uri: vscode.Uri, diagnostics: vscode.Diagnostic[]) {
        if (!this.diagnosticCollection) {
            this.initialize();
        }
        this.diagnosticCollection.set(uri, diagnostics);
    }

    /**
     * Clears JSON validation diagnostics for a document.
     * @param uri The document URI
     */
    static clearJSONDiagnostics(uri: vscode.Uri) {
        if (this.diagnosticCollection) {
            this.diagnosticCollection.delete(uri);
        }
    }

    /**
     * Creates a diagnostic for Csound compilation errors to highlight them in the editor.
     * @param errorLine The error line from Csound output
     * @param documentUri The URI of the document to create diagnostics for
     */
    static async createCsoundErrorDiagnostic(errorLine: string, documentUri?: string) {
        let document: vscode.TextDocument | undefined;

        if (documentUri) {
            // Use the provided document URI. If the document isn't open in an editor,
            // attempt to open it so we can attach diagnostics to it.
            try {
                const uri = vscode.Uri.file(documentUri);
                // Try to find the document in open editors first
                document = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === documentUri);
                if (!document) {
                    try {
                        document = await vscode.workspace.openTextDocument(uri);
                    } catch (openErr) {
                        return;
                    }
                }
            } catch (error) {
                return;
            }
        } else {
            // Fallback to active editor (for backward compatibility)
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                return;
            }
            document = editor.document;
        }

        // Try to extract line number from error message first
        // Csound errors typically look like: "error: message at line X" or "line 512:"
        const lineMatch = errorLine.match(/line\s*:?\s*(\d+)/i);
        if (lineMatch) {
            // Csound reports line numbers as 1-based. Convert to 0-based for
            // VS Code by subtracting 1.
            const reportedLine = parseInt(lineMatch[1], 10);
            const lineNumber = isNaN(reportedLine) ? NaN : reportedLine - 1;
            if (isNaN(lineNumber) || lineNumber < 0) {
                return;
            }

            // Clamp the line number to the document bounds (some backends report
            // line numbers greater than file length). This prevents early return
            // and ensures a diagnostic is always created on the closest valid line.
            const clampedLine = Math.min(Math.max(lineNumber, 0), document.lineCount - 1);

            // Create diagnostic range for the entire line
            const line = document.lineAt(clampedLine);
            const range = new vscode.Range(clampedLine, 0, clampedLine, line.text.length);

            // Create the diagnostic
            const diagnostic = new vscode.Diagnostic(
                range,
                errorLine.trim(),
                vscode.DiagnosticSeverity.Error
            );

            // Add to diagnostic collection
            if (!this.diagnosticCollectionCsound) {
                this.initialize();
            }
            this.diagnosticCollectionCsound.set(document.uri, [diagnostic]);
            return;
        }

        // If no line number, try to extract opcode name from error message
        // Look for patterns like "Unable to find opcode with name: invalidOpcode"
        const opcodeMatch = errorLine.match(/opcode with name:\s*(\w+)/i) ||
            errorLine.match(/Unknown opcode:\s*(\w+)/i) ||
            errorLine.match(/opcode\s*['"]?(\w+)['"]?\s*not found/i) ||
            // Match patterns like: Unable to find opcode entry for 'pvs2tab'
            errorLine.match(/unable to find opcode(?: entry for)?\s*['"]?([\w_+\-<>]+)['"]?/i) ||
            // Match common phrase variants
            errorLine.match(/unable to find opcode/i) && errorLine.match(/['"]?([\w_+\-<>]+)['"]?/) ||
            null;

        if (opcodeMatch) {
            const opcodeName = opcodeMatch[1];

            // Search for the first occurrence of this opcode in the document
            const text = document.getText();
            const lines = text.split('\n');

            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                // Look for the opcode as a whole word (word boundary)
                const opcodeRegex = new RegExp(`\\b${opcodeName}\\b`, 'i');
                const match = line.match(opcodeRegex);

                if (match) {
                    // Found the opcode, create diagnostic for this line
                    const range = new vscode.Range(i, match.index!, i, match.index! + opcodeName.length);

                    const diagnostic = new vscode.Diagnostic(
                        range,
                        errorLine.trim(),
                        vscode.DiagnosticSeverity.Error
                    );

                    // Add to diagnostic collection
                    if (!this.diagnosticCollectionCsound) {
                        this.initialize();
                    }
                    this.diagnosticCollectionCsound.set(document.uri, [diagnostic]);
                    return;
                }
            }

            return;
        }


        // Fallback: create a file-level diagnostic at the top of the document so
        // the user still sees a visible error (red squiggle) even if we couldn't
        // parse a precise line number or opcode. This is better than no
        // diagnostic at all for generic parser failures.
        try {
            if (!this.diagnosticCollectionCsound) {
                this.initialize();
            }

            const fallbackRange = new vscode.Range(0, 0, 0, Math.min(120, document.lineAt(0).text.length));
            const fallbackDiag = new vscode.Diagnostic(
                fallbackRange,
                errorLine.trim(),
                vscode.DiagnosticSeverity.Error
            );
            // If diagnostics already exist for this document (for example a
            // more specific line-level diagnostic), prefer keeping those and
            // don't overwrite them with a generic fallback at the top of the
            // file. Only set the fallback if no diagnostics exist yet.
            const existing = this.diagnosticCollectionCsound.get(document.uri);
            if (existing && existing.length > 0) {
            } else {
                this.diagnosticCollectionCsound.set(document.uri, [fallbackDiag]);
            }
        } catch (err) {
        }
    }

    /**
     * Run make for Daisy
     */
    static makeForDaisy(makeType: string) {
        const activeEditor = vscode.window.activeTextEditor;
        if (!activeEditor) {
            vscode.window.showErrorMessage('No active editor found.');
            return;
        }

        const fileUri = activeEditor.document.uri;
        const folderPath = path.dirname(fileUri.fsPath);
        const folderName = path.basename(folderPath);
        const sourceFileName = `${folderName}.cpp`;
        const makefilePath = path.join(folderPath, 'Makefile');

        if (!fs.existsSync(makefilePath)) {
            const config = vscode.workspace.getConfiguration('cabbage'); // Replace with your actual extension name
            const csoundIncludeDir = config.get('pathToCsoundIncludeDir');
            const csoundLibDir = config.get('pathToCsoundLibraryDir');

            if (!csoundIncludeDir || !csoundLibDir) {
                vscode.window.showErrorMessage('CSOUND paths are not set in settings.');
                return;
            }

            const makefileContent = `
APP_TYPE = BOOT_QSPI
LDFLAGS += -u _printf_float

# Project Name
TARGET = daisyCsoundGenerative

# Sources
CPP_SOURCES = ${sourceFileName}

# Library Locations
LIBDAISY_DIR = ../../libDaisy/
DAISYSP_DIR = ../../DaisySP/

# Csound Library and Include Locations
CSOUND_INCLUDE_DIR = ${csoundIncludeDir}
CSOUND_LIB_DIR     = ${csoundLibDir}

# Full path to the Csound static library
CSOUND_STATIC_LIB = $(CSOUND_LIB_DIR)/libcsound.a

# Add to the existing flags
C_INCLUDES += -I$(CSOUND_INCLUDE_DIR)
LIBS += $(CSOUND_STATIC_LIB)
LIBDIR  += -L$(CSOUND_LIB_DIR)

# Use Bootloader v5.4
BOOT_BIN = $(shell pwd)/../dsy_bootloader_v5_4.bin

# Use Custom Linker Script
LDSCRIPT = $(shell pwd)/../STM32H750IB_qspi_custom.lds

# Core location, and generic Makefile.
SYSTEM_FILES_DIR = $(LIBDAISY_DIR)/core
include $(SYSTEM_FILES_DIR)/Makefile
        `;

            fs.writeFileSync(makefilePath, makefileContent);
        }

        const outputChannel = vscode.window.createOutputChannel('Daisy Make');
        outputChannel.show(true);
        outputChannel.appendLine('Running make...\n');

        const args = makeType.trim() === '' ? [] : ['-j', makeType.trim()];
        const makeProcess = cp.spawn('make', args, { cwd: folderPath });

        makeProcess.stdout.on('data', (data) => {
            outputChannel.append(data.toString());
        });

        makeProcess.stderr.on('data', (data) => {
            outputChannel.append(data.toString());
            outputChannel.show(true);
        });

        makeProcess.on('close', (code) => {
            if (code === 0) {
                outputChannel.appendLine('\nMake completed successfully!');
            } else {
                outputChannel.appendLine(`\nMake failed with exit code ${code}`);
            }
        });
    }


    /**
     * Returns the editor holding the instrument to export, falling back to the
     * CSD bound to the open Cabbage UI when no text editor has focus.
     *
     * A focused Cabbage UI webview leaves `activeTextEditor` undefined, which
     * previously made every export command fail with "No active editor". The
     * extension already tracks the last compiled/saved CSD, so use that as the
     * fallback. Export commands read the instrument from this editor, so using
     * a non-file document (for example the "Cabbage output" channel opened in
     * an editor) previously produced an unhandled ENOENT from fs.readFile.
     */
    private static async getActiveCsdEditor(): Promise<vscode.TextEditor | undefined> {
        const active = vscode.window.activeTextEditor;
        if (active) {
            if (active.document.uri.scheme === 'file' && active.document.fileName.toLowerCase().endsWith('.csd')) {
                return active;
            }
            vscode.window.showErrorMessage(
                `Cabbage: "${active.document.fileName}" is not a .csd file on disk. Open your instrument's .csd file and try again.`
            );
            return undefined;
        }

        // No text editor has focus (e.g. the Cabbage UI panel does): fall back
        // to the CSD that was last compiled/saved to open the UI.
        const fallback = Commands.lastSavedFileName;
        if (fallback && fallback.toLowerCase().endsWith('.csd')) {
            // Reuse the editor that is already showing this file so the webview
            // keeps focus instead of jumping to a newly opened tab.
            const visible = vscode.window.visibleTextEditors.find(
                (e) => e.document.uri.scheme === 'file' && e.document.fileName === fallback
            );
            if (visible) {
                return visible;
            }

            try {
                const document = await vscode.workspace.openTextDocument(fallback);
                return await vscode.window.showTextDocument(document, {
                    preview: true,
                    preserveFocus: true,
                    viewColumn: ExtensionUtils.findDocumentViewColumn(document),
                });
            } catch (error) {
                console.error(`Cabbage: Failed to open instrument "${fallback}" for export:`, error);
            }
        }

        vscode.window.showErrorMessage('Cabbage: No active editor. Open a .csd file before exporting.');
        return undefined;
    }

    /**
     * Export instrument
     */
    static async exportInstrument(type: string) {
        await Commands.copyPluginBinaryFile(type);
    }

    /**
     * Export instrument with Pro encryption support
     */
    static async exportProInstrument(type: string) {
        await Commands.copyProPluginBinaryFile(type);
    }

    /**
     * Copies and configures a Pro VST3 plugin with encryption support
     */
    static async copyProPluginBinaryFile(type: string): Promise<void> {
        const filters: Record<string, string[]> = type.includes('AUv2')
            ? { 'AUv2 Plugin': ['component'] }
            : type.includes('CLAP')
                ? { 'CLAP Plugin': ['clap'] }
                : { 'VST3 Plugin': ['vst3'] };

        const editor = await Commands.getActiveCsdEditor();
        if (!editor) {
            return;
        }

        const fileUri = await vscode.window.showSaveDialog({
            saveLabel: 'Save Pro Plugin',
            filters
        });

        if (!fileUri) {
            return;
        }

        // Ask if user wants to encrypt the CSD file
        const encryptChoice = await vscode.window.showQuickPick(['Yes', 'No'], {
            placeHolder: 'Encrypt CSD file for distribution?'
        });

        const shouldEncrypt = encryptChoice === 'Yes';

        const config = vscode.workspace.getConfiguration('cabbage');
        // Hosts discover VST3/AU bundles by their extension, and Linux save
        // dialogs often return a name without one. Normalise before copying.
        const destinationPath = ensurePluginExtension(fileUri.fsPath, type);
        const pluginName = pluginNameFromPath(destinationPath, type);

        // Get Pro binary path
        let binaryFile = '';
        switch (type) {
            case 'VST3Effect':
                binaryFile = Settings.getCabbageProBinaryPath('CabbageProPluginEffect');
                break;
            case 'VST3Synth':
                binaryFile = Settings.getCabbageProBinaryPath('CabbageProPluginSynth');
                break;
            case 'CLAPEffect':
                binaryFile = Settings.getCabbageProBinaryPath('CabbageProPluginCLAPEffect');
                break;
            case 'CLAPSynth':
                binaryFile = Settings.getCabbageProBinaryPath('CabbageProPluginCLAPSynth');
                break;
            case 'AUv2Effect':
                binaryFile = Settings.getCabbageProBinaryPath('CabbageProAUv2Effect');
                break;
            case 'AUv2Synth':
                binaryFile = Settings.getCabbageProBinaryPath('CabbageProAUv2Synth');
                break;
            case 'AUv2MidiFx':
                binaryFile = Settings.getCabbageProBinaryPath('CabbageProAUv2MidiFx');
                break;
            default:
                vscode.window.showErrorMessage('Invalid plugin type for pro export');
                return;
        }

        // Debug: Log binary file path and check if it exists
        this.vscodeOutputChannel.appendLine(`Export Pro: Binary type: ${type}`);
        this.vscodeOutputChannel.appendLine(`Export Pro: Binary file path: ${binaryFile}`);
        if (!fs.existsSync(binaryFile)) {
            this.vscodeOutputChannel.appendLine(`Export Pro: ERROR - Binary file does not exist: ${binaryFile}`);
            // List contents of the binary directory for debugging
            const binaryDir = path.dirname(binaryFile);
            if (fs.existsSync(binaryDir)) {
                const contents = fs.readdirSync(binaryDir);
                this.vscodeOutputChannel.appendLine(`Export Pro: Contents of ${binaryDir}:`);
                contents.forEach(item => {
                    const itemPath = path.join(binaryDir, item);
                    const isDir = fs.statSync(itemPath).isDirectory();
                    this.vscodeOutputChannel.appendLine(`  ${isDir ? '[DIR]' : '[FILE]'} ${item}`);
                });
            } else {
                this.vscodeOutputChannel.appendLine(`Export Pro: ERROR - Binary directory does not exist: ${binaryDir}`);
            }
            vscode.window.showErrorMessage(`Pro binary not found at: ${binaryFile}. Please check your CabbagePro binaries setup. Check the output channel for details.`);
            return;
        } else {
            this.vscodeOutputChannel.appendLine(`Export Pro: Binary file exists: ${binaryFile}`);
        }

        // Check if destination exists
        if (fs.existsSync(destinationPath)) {
            const overwrite = await vscode.window.showWarningMessage(
                `Folder ${pluginName} already exists. Do you want to replace it?`,
                'Yes', 'No'
            );
            if (overwrite !== 'Yes') {
                return;
            }
            await fs.promises.rm(destinationPath, { recursive: true });
        }

        try {
            this.vscodeOutputChannel.appendLine('');
            this.vscodeOutputChannel.appendLine('='.repeat(60));
            this.vscodeOutputChannel.appendLine(`Export Pro: Starting plugin export - ${pluginName}`);
            this.vscodeOutputChannel.appendLine('='.repeat(60));

            // Read CSD content from the editor buffer so unsaved changes are included
            const csdFilePath = editor.document.fileName;
            const csdContent = editor.document.getText();
            this.vscodeOutputChannel.appendLine(`Export Pro: Read CSD file (${csdContent.length} bytes)`);

            // Setup resources directory using the Pro build's manufacturer name.
            const resourcesDir = ExtensionUtils.getProResourcePath() + '/' + pluginName;

            // Setup project resources (for both encrypted and unencrypted)
            const indexDotHtml = ExtensionUtils.getIndexHtml();
            await Commands.setupProjectResources(resourcesDir, indexDotHtml, csdContent, pluginName);
            this.vscodeOutputChannel.appendLine('Export Pro: Plugin resources setup complete');

            // If encrypting, create .cabz archive with encrypted resources
            if (shouldEncrypt) {
                // Extract pluginId from Cabbage section
                const { content: cabbageContent } = Commands.getCabbageContent(editor);
                if (!cabbageContent) {
                    vscode.window.showErrorMessage('No Cabbage section found - cannot encrypt');
                    return;
                }

                let parsedCabbage;
                let cabbageWidgets;
                try {
                    parsedCabbage = parseCabbageJSON(cabbageContent);
                    cabbageWidgets = parsedCabbage.widgets;
                } catch (error) {
                    vscode.window.showErrorMessage('Failed to parse Cabbage JSON content');
                    return;
                }

                const formWidget = cabbageWidgets.find((widget: any) => widget.type === 'form');
                const pluginId = getPluginId(parsedCabbage.root, formWidget);
                if (!pluginId) {
                    vscode.window.showErrorMessage('No pluginId found at the root of the Cabbage section. Required for encryption.');
                    return;
                }

                this.vscodeOutputChannel.appendLine(`Export Pro: Using pluginId for encryption: ${pluginId}`);

                // Call cabbagepro-cli export to create encrypted .cabz archive
                const cliPath = Settings.getCabbageProBinaryPath('CabbageProCLI');
                if (!fs.existsSync(cliPath)) {
                    vscode.window.showErrorMessage(`CabbagePro CLI not found at: ${cliPath}`);
                    return;
                }

                // Determine cabz output path - use custom directory if specified in package.cabzOutputDir
                let cabzOutputPath: string;

                // Debug logging to help troubleshoot cabzOutputDir issues
                this.vscodeOutputChannel.appendLine(`Export Pro: Checking for custom cabz output directory...`);
                const packageConfig = getPackageConfig(parsedCabbage?.root, formWidget);
                if (formWidget) {
                    if (packageConfig) {
                        this.vscodeOutputChannel.appendLine(`Export Pro: Found package configuration: ${JSON.stringify(packageConfig)}`);
                        if (packageConfig.cabzOutputDir) {
                            this.vscodeOutputChannel.appendLine(`Export Pro: Found cabzOutputDir: "${packageConfig.cabzOutputDir}"`);
                        } else {
                            this.vscodeOutputChannel.appendLine(`Export Pro: 'cabzOutputDir' property not found in package object`);
                        }
                    } else {
                        this.vscodeOutputChannel.appendLine(`Export Pro: 'package' object not found at top-level or in form widget`);
                    }
                }

                if (packageConfig && packageConfig.cabzOutputDir) {
                    const customDir = String(packageConfig.cabzOutputDir).trim();
                    // Resolve path: if absolute use as-is, if relative resolve from CSD file directory
                    const resolvedDir = path.isAbsolute(customDir)
                        ? path.normalize(customDir)
                        : path.resolve(path.dirname(csdFilePath), customDir);

                    // Ensure the directory exists
                    try {
                        await fs.promises.mkdir(resolvedDir, { recursive: true });
                        cabzOutputPath = path.join(resolvedDir, `${pluginName}.cabz`);
                        this.vscodeOutputChannel.appendLine(`Export Pro: Using custom cabz output directory: ${resolvedDir}`);
                    } catch (err) {
                        this.vscodeOutputChannel.appendLine(`Export Pro: Failed to create custom directory '${resolvedDir}': ${err}`);
                        this.vscodeOutputChannel.appendLine(`Export Pro: Falling back to default resources directory`);
                        cabzOutputPath = path.join(resourcesDir, `${pluginName}.cabz`);
                    }
                } else {
                    cabzOutputPath = path.join(resourcesDir, `${pluginName}.cabz`);
                }
                const csdPath = path.join(resourcesDir, `${pluginName}.csd`);

                // Process package.include entries if present
                let includeResult: PackageIncludeResult | undefined;
                if (packageConfig && Array.isArray(packageConfig.include) && packageConfig.include.length > 0) {
                    const csdDir = path.dirname(csdFilePath);
                    includeResult = await Commands.processPackageIncludes(packageConfig.include, csdDir, resourcesDir);
                    if (!includeResult.ok) {
                        return;
                    }
                }

                // Print folder tree of resources directory for verification
                this.vscodeOutputChannel.appendLine(`\nExport Pro: Resources directory structure:`);
                this.vscodeOutputChannel.appendLine(`${resourcesDir}`);
                await Commands.printFolderTree(resourcesDir);
                this.vscodeOutputChannel.appendLine('');
                if (includeResult) {
                    Commands.logPackageIncludeSummary(includeResult, 'Export Pro:');
                }

                const exportCmd = `"${cliPath}" export --csd "${csdPath}" --resources-dir "${resourcesDir}" --output "${cabzOutputPath}" --plugin-id "${pluginId}" --verbose`;
                this.vscodeOutputChannel.appendLine(`Export Pro: Creating encrypted .cabz archive...`);
                this.vscodeOutputChannel.appendLine(`Export Pro: Command: ${exportCmd}`);

                await new Promise<void>((resolve, reject) => {
                    const cp = require('child_process');
                    cp.exec(exportCmd, (error: any, stdout: string, stderr: string) => {
                        if (error) {
                            this.vscodeOutputChannel.appendLine(`Export error: ${error.message}`);
                            reject(error);
                            return;
                        }
                        if (stderr) {
                            this.vscodeOutputChannel.appendLine(`Export stderr: ${stderr}`);
                        }
                        if (stdout) {
                            this.vscodeOutputChannel.appendLine(`Export stdout:\n${stdout}`);
                        }
                        resolve();
                    });
                });

                this.vscodeOutputChannel.appendLine(`Export Pro: Created encrypted .cabz archive at: ${cabzOutputPath}`);

                // The .cabz file now contains the encrypted .ecsd and all resources.
                // Remove the plaintext copy so shipping the resource folder does not
                // leak the CSD or UI source.
                const removedResources = await removePlaintextResources(resourcesDir, cabzOutputPath);
                this.vscodeOutputChannel.appendLine(`Export Pro: Removed ${removedResources} plaintext resource(s) after encryption`);

                // The plugin will extract this at runtime to a temp directory
            }

            // Copy the pro plugin binary
            if (os.platform() === 'darwin') {
                await Commands.copyDirectory(binaryFile, destinationPath);
                this.vscodeOutputChannel.appendLine('Export Pro: Pro plugin binary copied');

                const macOSDirPath = path.join(destinationPath, 'Contents', 'MacOS');
                const proInfo = readProInfo((config.get<string>('pathToCabbageProBinary') || '').trim());
                const manufacturerCode = proInfo.code || 'Cabb';
                const manufacturerName = proInfo.company || DEFAULT_CABBAGE_MANUFACTURER;
                const codeLower = manufacturerCode.toLowerCase();

                if (type.includes('AUv2')) {
                    // AUv2 plugins need unique plugin IDs/subtypes per export
                    const { content: cabbageContent } = Commands.getCabbageContent(editor);
                    if (!cabbageContent) {
                        vscode.window.showErrorMessage('No Cabbage section found in the current file');
                        return;
                    }

                    let parsedCabbage;
                    let cabbageWidgets;
                    try {
                        parsedCabbage = parseCabbageJSON(cabbageContent);
                        cabbageWidgets = parsedCabbage.widgets;
                    } catch (error) {
                        vscode.window.showErrorMessage('Failed to parse Cabbage JSON content');
                        return;
                    }

                    const formWidget = cabbageWidgets.find((widget: any) => widget.type === 'form');
                    const pluginId = getPluginId(parsedCabbage.root, formWidget);
                    if (!pluginId) {
                        vscode.window.showErrorMessage('No pluginId found at the root of the Cabbage section. Please ensure your Cabbage section contains a top-level pluginId field.');
                        return;
                    }
                    if (pluginId.length !== 4) {
                        vscode.window.showErrorMessage(`pluginId must be exactly 4 characters for AU plugins. Current: '${pluginId}' (${pluginId.length} chars)`);
                        return;
                    }

                    const newClapPluginId = `com.${codeLower}.${pluginId.toLowerCase()}`;
                    const newNSViewId = `com_${codeLower}_${pluginId.toLowerCase()}`;
                    const newAuSubtype = pluginId;

                    let originalBinaryName: string;
                    let originalPluginId: string;
                    let originalNSViewId: string;
                    if (type === 'AUv2Effect') {
                        originalBinaryName = 'CabbagePluginEffectAUv2';
                    } else if (type === 'AUv2Synth') {
                        originalBinaryName = 'CabbagePluginSynthAUv2';
                    } else if (type === 'AUv2MidiFx') {
                        originalBinaryName = 'CabbagePluginMidiFxAUv2';
                    } else {
                        throw new Error(`Unknown AUv2 type: ${type}`);
                    }

                    if (type === 'AUv2MidiFx') {
                        originalPluginId = `com.${codeLower}.CabbagePluginMidiFxAUv2`;
                        originalNSViewId = `com_${codeLower}__abbage_lugin_idi_xA_v2`;
                    } else {
                        originalPluginId = `com.${codeLower}.1d47`;
                        originalNSViewId = `com_${codeLower}_1d47`;
                    }

                    const binaryPath = path.join(macOSDirPath, originalBinaryName);
                    const newBinaryPath = path.join(macOSDirPath, pluginName);

                    try {
                        await Commands.patchPluginBinary(
                            binaryPath,
                            newClapPluginId,
                            newNSViewId,
                            newAuSubtype,
                            originalPluginId,
                            originalNSViewId,
                        );
                        await fs.promises.rename(binaryPath, newBinaryPath);
                        this.vscodeOutputChannel.appendLine(`Export Pro: Executable renamed to ${pluginName}`);

                        await Commands.updateAUPlist(
                            destinationPath,
                            pluginName,
                            newAuSubtype,
                            manufacturerCode,
                            manufacturerName,
                            `com.${codeLower}`,
                        );
                        this.vscodeOutputChannel.appendLine('Export Pro: Info.plist updated');
                        await Commands.signPlugin(destinationPath, pluginName);
                    } catch (error) {
                        this.vscodeOutputChannel.appendLine(`Failed to patch AUv2 plugin: ${error}`);
                        vscode.window.showErrorMessage(`Failed to patch AUv2 plugin: ${error}`);
                        if (fs.existsSync(destinationPath)) {
                            await fs.promises.rm(destinationPath, { recursive: true });
                        }
                        return;
                    }
                } else {
                    let originalFilePath = '';
                    switch (type) {
                        case 'VST3Effect':
                        case 'CLAPEffect':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginEffect');
                            break;
                        case 'VST3Synth':
                        case 'CLAPSynth':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginSynth');
                            break;
                        default:
                            throw new Error(`Unknown plugin type for Pro export: ${type}`);
                    }

                    const newFilePath = path.join(macOSDirPath, pluginName);
                    await fs.promises.rename(originalFilePath, newFilePath);
                    this.vscodeOutputChannel.appendLine(`Export Pro: Executable renamed to ${pluginName}`);

                    // Update plist
                    const plistFilePath = path.join(destinationPath, 'Contents', 'Info.plist');
                    if (fs.existsSync(plistFilePath)) {
                        await updateMacBundlePlist(plistFilePath, [
                            { key: 'CFBundleExecutable', value: pluginName },
                            { key: 'CFBundleName', value: pluginName },
                            { key: 'CFBundleIdentifier', value: `com.${codeLower}.${pluginName.toLowerCase()}` },
                        ]);
                        this.vscodeOutputChannel.appendLine('Export Pro: Info.plist updated');

                        // Sign the plugin
                        await Commands.signPlugin(destinationPath, pluginName);
                    }
                }
            } else {
                // Windows/Linux
                await Commands.copyDirectory(binaryFile, destinationPath);
                if (!await Commands.renamePluginBundleBinary(destinationPath, type, pluginName)) {
                    return;
                }
                this.vscodeOutputChannel.appendLine(`Export Pro: Executable renamed to ${pluginName}`);
            }

            this.vscodeOutputChannel.appendLine('='.repeat(60));
            this.vscodeOutputChannel.appendLine(`Export Pro: Plugin successfully exported to: ${destinationPath}`);
            if (shouldEncrypt) {
                this.vscodeOutputChannel.appendLine(`Export Pro: CSD file encrypted for distribution`);
            }
            this.vscodeOutputChannel.appendLine('='.repeat(60));

            vscode.window.showInformationMessage(`Pro plugin exported successfully${shouldEncrypt ? ' with encrypted CSD' : ''}!`);

        } catch (err) {
            this.vscodeOutputChannel.appendLine(`Export Pro: Error during export: ${err}`);
            vscode.window.showErrorMessage(`Error during pro plugin export: ${err}`);
            throw err;
        }
    }

    /**
     * Gets the path to the Cabbage JS source directory based on configuration
     */
    private static getJsSourcePath(): string {
        const config = vscode.workspace.getConfiguration('cabbage');
        let jsSource = "";
        if (os.platform() === 'win32') {
            jsSource = config.get<string>('pathToJsSourceWindows') || '';
        } else if (os.platform() === 'linux') {
            jsSource = config.get<string>('pathToJsSourceLinux') || '';
        } else if (os.platform() === 'darwin') {
            jsSource = config.get<string>('pathToJsSourceMacOS') || '';
        }

        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (jsSource === '') {
            if (extension) {
                return path.join(extension.extensionPath, 'src', 'cabbage');
            }
        } else {
            if (extension) {
                return path.join(jsSource, 'cabbage');
            }
        }
        return '';
    }

    /**
     * Gets the path to the Cabbage CSS file
     */
    private static getCabbageCssPath(): string {
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (extension) {
            return path.join(extension.extensionPath, 'media', 'cabbage.css');
        }
        return '';
    }

    /**
     * Generates a custom index.html with only the specified widget imports
     * Note: Widget script tags are NOT included because widgetTypes.js uses ES6 static imports.
     * The individual widget script tags in older index.html files were never actually used.
     * @param usedWidgets Set of widget types to include in the imports (not used for generated HTML)
     * @returns HTML string without widget script tags
     */
    private static generateIndexHtmlForWidgets(usedWidgets: Set<string>): string {
        // Note: Widget script tags are NOT needed because widgetTypes.js imports all built-in widgets statically
        // The usedWidgets set is extracted but not used in index.html generation
        const validWidgets = Array.from(usedWidgets).filter(w => w && w.trim());

        Commands.vscodeOutputChannel.appendLine(`Export: Found ${validWidgets.length} used widget types: ${Array.from(validWidgets).join(', ')}`);

        return `<!DOCTYPE html>
<html lang="en">

<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <script type="importmap">
    {
        "imports": {
            "cabbage": "./cabbage/cabbage.js",
            "cabbage/": "./cabbage/"
        }
    }
    </script>
    <title>Welcome to Cabbage</title>
    <link rel="stylesheet" href="cabbage.css">
    <style>
        html,
        body {
            margin: 0;
            padding: 0;
            height: 100%;
            width: 100%;
            overflow: hidden;
            /* Dark paint before the instrument form renders so the plugin
               webview never flashes white on startup (WebView2's default
               background is white; a transparent page lets it show through). */
            background: #1e1e1e;
            user-select: none;
            -webkit-user-select: none;
            -moz-user-select: none;
            -ms-user-select: none;
            cursor: default;
            -webkit-touch-callout: none;
            -webkit-tap-highlight-color: transparent;
        }

        *,
        *::before,
        *::after {
            user-select: none;
            -webkit-user-select: none;
            -moz-user-select: none;
            -ms-user-select: none;
            cursor: inherit;
        }

        input,
        textarea {
            user-select: text;
            -webkit-user-select: text;
            -moz-user-select: text;
            -ms-user-select: text;
            cursor: text;
        }

        .full-height-div {
            height: 100vh;
        }

        #LeftPanel {
            overflow: hidden;
            position: relative;
        }

        #parent {
            display: flex;
            flex-direction: row;
        }

        #LeftPanel {
            flex: 1;
            order: 1;
        }
    </style>
</head>

<body>
    <div id="parent" class="full-height-div">
        <div id="LeftPanel" class="full-height-div">
            <!-- Widgets will be dynamically added here -->
        </div>
        <span class="popup" id="popupValue">50</span>
    </div>

    <script type="module" src="cabbage/utils.js"></script>
    <script type="module" src="cabbage/cabbage.js"></script>
    <script type="module" src="cabbage/main.js"></script>
</body>

</html>`;
    }

    /**
     * Extracts the set of widget types used in a CSD file by parsing the Cabbage JSON section
     * @param csdContent The content of the CSD file
     * @returns Set of widget type names (e.g., 'rotarySlider', 'button', etc.)
     */
    private static extractUsedWidgets(csdContent: string): Set<string> {
        const widgetTypes = new Set<string>();

        try {
            // Extract Cabbage JSON section using regex (same pattern as getCabbageContent)
            const cabbageRegex = /<Cabbage>([\s\S]*?)<\/Cabbage>/i;
            const match = csdContent.match(cabbageRegex);

            if (!match || !match[1]) {
                Commands.vscodeOutputChannel.appendLine('Export: No Cabbage section found in CSD file');
                return widgetTypes;
            }

            const cabbageCode = match[1].trim();

            // Try to parse JSON
            let widgets: any[];
            try {
                const parsed = parseCabbageJSON(cabbageCode);
                widgets = parsed.widgets;
            } catch (parseError) {
                Commands.vscodeOutputChannel.appendLine(`Export: Failed to parse Cabbage JSON: ${parseError}`);
                Commands.vscodeOutputChannel.appendLine(`Export: Cabbage code (first 500 chars): ${cabbageCode.substring(0, 500)}`);
                return widgetTypes;
            }

            for (const widget of widgets) {
                if (widget && widget.type) {
                    const widgetType = String(widget.type).trim();
                    if (widgetType) {
                        widgetTypes.add(widgetType);
                        Commands.vscodeOutputChannel.appendLine(`Export: Found widget type: ${widgetType}`);
                    }
                }
            }

            Commands.vscodeOutputChannel.appendLine(`Export: Total widget types found: ${widgetTypes.size}`);
            if (widgetTypes.size > 0) {
                Commands.vscodeOutputChannel.appendLine(`Export: Widget types: ${Array.from(widgetTypes).join(', ')}`);
            }
        } catch (e) {
            Commands.vscodeOutputChannel.appendLine(`Export: Error parsing Cabbage JSON: ${e}`);
        }

        return widgetTypes;
    }

    /**
     * Copies widgets for plugin export
     * - Copies ALL built-in widgets (required by widgetTypes.js static imports)
     * - Copies ONLY used custom widgets (selective)
     * @param usedWidgets Set of widget type names used in the CSD
     * @param builtInWidgetsDir Directory containing the built-in widget .js files
     * @param customWidgetDirs Directories containing custom widget .js files
     * @param destDir Destination cabbage directory
     * @param csdContent Raw `<Cabbage>` JSON, used to resolve a per-instrument kit
     */
    private static async copyUsedWidgets(
        usedWidgets: Set<string>,
        builtInWidgetsDir: string,
        customWidgetDirs: string[],
        destDir: string,
        csdContent: string
    ): Promise<void> {
        const widgetsDestDir = path.join(destDir, 'widgets');
        await fs.promises.mkdir(widgetsDestDir, { recursive: true });

        // Resolve the active widget kit once. Its overrides are wired up after
        // the normal widget copies so the kit always wins.
        let activeKit: WidgetKit | undefined;
        try {
            const activeKitId = Commands.resolveActiveKit(csdContent);
            if (activeKitId) {
                const kits = await ExtensionUtils.getWidgetKits();
                activeKit = kits.find((kit) => kit.id === activeKitId);
                if (activeKit) {
                    Commands.vscodeOutputChannel.appendLine(`Export: Active widget kit: ${activeKit.name || activeKit.id}`);
                } else {
                    Commands.vscodeOutputChannel.appendLine(
                        `Export: Warning - widget kit "${activeKitId}" not found; using built-in widgets`);
                }
            }
        } catch (err) {
            Commands.vscodeOutputChannel.appendLine(`Export: Warning - could not resolve widget kit: ${err}`);
        }
        const kitWidgetTypes = new Set((activeKit?.widgets || []).map((widget) => widget.widgetType));

        // List of all built-in widgets (must match widgetTypes.js static imports)
        const builtInWidgets = [
            'rotarySlider', 'horizontalSlider', 'horizontalRangeSlider', 'verticalSlider',
            'numberSlider', 'keyboard', 'form', 'button', 'fileButton', 'infoButton',
            'optionButton', 'genTable', 'label', 'image', 'listBox', 'comboBox',
            'groupBox', 'checkBox', 'csoundOutput', 'textEditor', 'xyPad'
        ];

        // Copy ALL built-in widgets (required by widgetTypes.js)
        Commands.vscodeOutputChannel.appendLine(`Export: Copying all ${builtInWidgets.length} built-in widgets...`);
        for (const widgetType of builtInWidgets) {
            const widgetFileName = `${widgetType}.js`;
            const widgetPath = path.join(builtInWidgetsDir, widgetFileName);

            if (fs.existsSync(widgetPath)) {
                await fs.promises.copyFile(
                    widgetPath,
                    path.join(widgetsDestDir, widgetFileName)
                );
                Commands.vscodeOutputChannel.appendLine(`Export:   ✓ ${widgetType} (built-in)`);
            } else {
                Commands.vscodeOutputChannel.appendLine(`Export:   ✗ ${widgetType} (built-in not found at ${widgetPath})`);
            }
        }

        // Copy ONLY used custom widgets
        const customWidgets = Array.from(usedWidgets).filter(w => !builtInWidgets.includes(w));

        if (customWidgets.length > 0) {
            Commands.vscodeOutputChannel.appendLine(`Export: Copying ${customWidgets.length} custom widgets...`);

            // A custom widget's file name does not have to match its type -
            // the type is declared inside the file's props. Scan the custom
            // directories the same way the extension does at runtime so we
            // find the file that actually defines each used widget.
            const customWidgetFiles = new Map<string, string>();
            for (const widgetsDir of customWidgetDirs) {
                try {
                    const foundWidgets = await ExtensionUtils.scanForCustomWidgets(widgetsDir);
                    for (const widget of foundWidgets) {
                        if (!customWidgetFiles.has(widget.widgetType)) {
                            customWidgetFiles.set(widget.widgetType, path.join(widgetsDir, widget.filename));
                            Commands.vscodeOutputChannel.appendLine(
                                `Export:   Found custom widget ${widget.widgetType} at ${path.join(widgetsDir, widget.filename)}`);
                        }
                    }
                } catch (err) {
                    Commands.vscodeOutputChannel.appendLine(
                        `Export: Warning - could not scan custom widget directory ${widgetsDir}: ${err}`);
                }
            }

            for (const widgetType of customWidgets) {
                // Supplied by the active kit; a shim is written after the
                // normal copies so there is nothing to find here.
                if (kitWidgetTypes.has(widgetType)) {
                    Commands.vscodeOutputChannel.appendLine(`Export:   ✓ ${widgetType} (active kit)`);
                    continue;
                }

                let widgetPath = customWidgetFiles.get(widgetType) || '';

                // Fall back to the naming conventions used by the plugin's
                // runtime auto-discovery if the file header could not be read.
                if (!widgetPath) {
                    const candidateNames = [
                        `${widgetType}.js`,
                        `${widgetType.charAt(0).toUpperCase()}${widgetType.slice(1)}.js`,
                    ];
                    for (const widgetsDir of customWidgetDirs) {
                        for (const candidateName of candidateNames) {
                            const candidatePath = path.join(widgetsDir, candidateName);
                            if (fs.existsSync(candidatePath)) {
                                widgetPath = candidatePath;
                                break;
                            }
                        }
                        if (widgetPath) {
                            break;
                        }
                    }
                }

                if (widgetPath) {
                    await fs.promises.copyFile(
                        widgetPath,
                        path.join(widgetsDestDir, path.basename(widgetPath))
                    );
                    Commands.vscodeOutputChannel.appendLine(`Export:   ✓ ${widgetType} (custom) from ${widgetPath}`);
                } else {
                    Commands.vscodeOutputChannel.appendLine(`Export:   ✗ ${widgetType} (custom widget not found)`);
                }
            }
        } else {
            Commands.vscodeOutputChannel.appendLine('Export: No custom widgets to copy');
        }

        if (activeKit) {
            await Commands.copyActiveWidgetKit(activeKit, widgetsDestDir, destDir);
        }
    }

    /**
     * Copies the active kit into the exported widgets folder.
     *
     * Built-in overrides are wired into `widgetTypes.js` by rewriting its
     * static imports. The built-in widget modules themselves are left
     * untouched so widgets that subclass them (FileButton and InfoButton both
     * extend Button) keep working. Kit-only widgets get re-export shims in
     * `widgets/` for the plugin's dynamic auto-discovery.
     */
    private static async copyActiveWidgetKit(
        activeKit: WidgetKit,
        widgetsDestDir: string,
        cabbageDestDir: string,
    ): Promise<void> {
        try {
            const kitFolderName = path.basename(activeKit.directory);
            const kitDestDir = path.join(widgetsDestDir, 'kits', kitFolderName);
            await fs.promises.mkdir(path.dirname(kitDestDir), { recursive: true });
            await fs.promises.cp(activeKit.directory, kitDestDir, { recursive: true });
            Commands.vscodeOutputChannel.appendLine(
                `Export: Copied widget kit "${activeKit.name || activeKit.id}" to ${kitDestDir}`);

            const shims = buildKitWidgetShims(kitFolderName, activeKit.widgets);
            for (const shim of shims) {
                await fs.promises.writeFile(path.join(widgetsDestDir, shim.filename), shim.content, 'utf8');
                Commands.vscodeOutputChannel.appendLine(`Export:   ✓ kit shim ${shim.filename}`);
            }

            const importOverrides = buildKitImportOverrides(kitFolderName, activeKit.widgets);
            if (importOverrides.length > 0) {
                const widgetTypesPath = path.join(cabbageDestDir, 'widgetTypes.js');
                const source = await fs.promises.readFile(widgetTypesPath, 'utf8');
                const patched = applyKitWidgetImportOverrides(source, importOverrides);
                await fs.promises.writeFile(widgetTypesPath, patched, 'utf8');
                Commands.vscodeOutputChannel.appendLine(
                    `Export:   ✓ themed ${importOverrides.length} built-in widget import(s) in widgetTypes.js`);
            }
        } catch (err) {
            Commands.vscodeOutputChannel.appendLine(`Export: Warning - failed to copy widget kit: ${err}`);
        }
    }

    /**
     * Copies core cabbage files (excluding widgets directory)
     * @param sourceDir Source cabbage directory
     * @param destDir Destination cabbage directory
     */
    private static async copyCabbageCore(sourceDir: string, destDir: string): Promise<void> {
        await fs.promises.mkdir(destDir, { recursive: true });

        const items = await fs.promises.readdir(sourceDir, { withFileTypes: true });

        for (const item of items) {
            // Skip widgets directory - we'll copy selectively
            if (item.name === 'widgets') {
                continue;
            }

            const sourcePath = path.join(sourceDir, item.name);
            const destPath = path.join(destDir, item.name);

            if (item.isDirectory()) {
                await Commands.copyDirectory(sourcePath, destPath);
            } else {
                await fs.promises.copyFile(sourcePath, destPath);
            }
        }

        Commands.vscodeOutputChannel.appendLine('Export: Copied core cabbage framework files');
    }

    /**
     * Processes package.include entries and copies files to the destination directory.
     * Each entry must be an object with { src: string, dest?: string }
     * - src: source path (absolute or relative to CSD directory), can include glob patterns
     * - dest: optional destination directory (must be relative); defaults to the
     *   top level of the resources directory
     *
     * @param packageInclude - Array of { src, dest? } objects
     * @param csdDir - Directory containing the CSD file (for resolving relative paths)
     * @param destDir - Destination directory where files will be copied
     * @returns counters for copied files and warnings; ok is false on a validation error
     */
    private static async processPackageIncludes(
        packageInclude: Array<{ src: string; dest?: string }>,
        csdDir: string,
        destDir: string
    ): Promise<PackageIncludeResult> {
        const glob = require('glob');
        let filesCopied = 0;
        let warnings = 0;

        Commands.vscodeOutputChannel.appendLine(`Export: Processing package.include entries...`);

        for (const rawEntry of packageInclude) {
            const normalized = normalizePackageIncludeEntry(rawEntry);
            if (!normalized.ok) {
                if (normalized.error === 'absolute-dest') {
                    vscode.window.showErrorMessage(`Package include error: 'dest' must be a relative path, not absolute: "${normalized.dest}"`);
                    return { ok: false, filesCopied, warnings };
                }

                Commands.vscodeOutputChannel.appendLine(`Export: WARNING - Invalid include entry, must have { src, dest? }. Skipping: ${JSON.stringify(rawEntry)}`);
                warnings++;
                continue;
            }

            const { src, dest } = normalized.entry;

            // Resolve src - could be absolute or relative to CSD directory
            const resolvedSrc = path.isAbsolute(src) ? src : path.join(csdDir, src);

            Commands.vscodeOutputChannel.appendLine(`Export: Processing { src: "${src}", dest: "${dest}" }`);

            // Check if src is a directory (no glob pattern)
            const hasGlobPattern = src.includes('*');
            const isDirectory = !hasGlobPattern && fs.existsSync(resolvedSrc) && fs.statSync(resolvedSrc).isDirectory();
            let matchedFiles: string[];

            if (isDirectory) {
                // It's a directory - match all files recursively
                matchedFiles = glob.sync(path.join(resolvedSrc, '**/*'), { nodir: true });
            } else {
                // It's a glob pattern or a single file
                matchedFiles = glob.sync(resolvedSrc, { nodir: true });
            }

            Commands.vscodeOutputChannel.appendLine(`Export: Found ${matchedFiles.length} files`);

            if (matchedFiles.length === 0) {
                Commands.vscodeOutputChannel.appendLine(
                    `Export: WARNING - No files matched { src: "${src}", dest: "${dest}" }. Check that the path exists and is correct. Resolved: ${resolvedSrc}`);
                warnings++;
                continue;
            }

            // Get the base directory for calculating relative paths within the source.
            // A single file keeps its own name instead of collapsing `dest` into a file.
            const srcBase = packageIncludeBase(resolvedSrc, isDirectory);

            for (const srcFile of matchedFiles) {
                // Calculate the relative path from the source base
                const relativeFromSrc = path.relative(srcBase, srcFile);

                // Combine with the destination path
                const destFile = path.join(destDir, dest, relativeFromSrc);
                const destFileDir = path.dirname(destFile);

                // Create destination directory if needed
                await fs.promises.mkdir(destFileDir, { recursive: true });

                // Copy the file
                await fs.promises.copyFile(srcFile, destFile);
                filesCopied++;
                Commands.vscodeOutputChannel.appendLine(`Export:   ${path.join(dest, relativeFromSrc)}`);
            }
        }

        return { ok: true, filesCopied, warnings };
    }

    /**
     * Logs a one-line summary of the package.include processing and surfaces a
     * warning notification when any entries could not be resolved.
     */
    private static logPackageIncludeSummary(result: PackageIncludeResult, prefix: string): void {
        const filesLabel = result.filesCopied === 1 ? 'file' : 'files';
        const warningsLabel = result.warnings === 1 ? 'warning' : 'warnings';

        Commands.vscodeOutputChannel.appendLine(
            `${prefix} package.include summary - ${result.filesCopied} ${filesLabel} copied successfully, ${result.warnings} ${warningsLabel}`);

        if (result.warnings > 0) {
            Commands.vscodeOutputChannel.appendLine(
                `${prefix} Review the warnings above - some package.include entries did not match any files. Check the src paths in the Cabbage JSON.`);
            vscode.window.showWarningMessage(
                `Package include: ${result.warnings} ${warningsLabel}. Check the Cabbage output for details.`);
        }
    }

    /**
     * Prints a folder tree structure to the output channel
     */
    private static async printFolderTree(dir: string, prefix: string = ''): Promise<void> {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        const sorted = entries.sort((a, b) => {
            // Directories first, then files
            if (a.isDirectory() && !b.isDirectory()) return -1;
            if (!a.isDirectory() && b.isDirectory()) return 1;
            return a.name.localeCompare(b.name);
        });
        for (let i = 0; i < sorted.length; i++) {
            const entry = sorted[i];
            const isLast = i === sorted.length - 1;
            const connector = isLast ? '└── ' : '├── ';
            const childPrefix = isLast ? '    ' : '│   ';
            Commands.vscodeOutputChannel.appendLine(`${prefix}${connector}${entry.name}`);
            if (entry.isDirectory()) {
                await Commands.printFolderTree(path.join(dir, entry.name), prefix + childPrefix);
            }
        }
    }

    /**
     * Sets up the project resources directory with JS sources, CSS, index.html, and CSD file
     */
    private static async setupProjectResources(resourcesDir: string, indexHtmlContent: string, csdContent: string, projectName: string, markAsPluginExport: boolean = true): Promise<void> {
        // Create resources directory
        await fs.promises.mkdir(resourcesDir, { recursive: true });

        // Extract used widgets from CSD content (for logging/tracking purposes)
        // Note: We don't actually filter widgets in the generated HTML anymore since
        // widgetTypes.js uses ES6 static imports for all built-in widgets
        const usedWidgets = Commands.extractUsedWidgets(csdContent);

        // Use provided index.html content if supplied, otherwise generate default
        const customIndexHtml = indexHtmlContent || Commands.generateIndexHtmlForWidgets(usedWidgets);
        Commands.vscodeOutputChannel.appendLine(`Export: ${indexHtmlContent ? 'Using provided' : 'Generated'} index.html`);

        // Get paths
        const jsSourcePath = Commands.getJsSourcePath();
        const cabbageDestDir = path.join(resourcesDir, 'cabbage');
        // Custom widget dirs are resolved to the actual `widgets` directories
        // from both the shared Cabbage settings file and the
        // `cabbage.customWidgetDirectories` VS Code setting. This mirrors how
        // the extension discovers custom widgets at runtime and copes with
        // `root/widgets`, `root/cabbage/widgets`, etc.
        const customWidgetDirs = await ExtensionUtils.getCustomWidgetDirectories();
        const builtInWidgetsDir = path.join(jsSourcePath, 'widgets');

        Commands.vscodeOutputChannel.appendLine(
            `Export: Checking ${customWidgetDirs.length} custom widget directories: ${JSON.stringify(customWidgetDirs)}`);

        // Copy core cabbage files (excluding widgets directory)
        await Commands.copyCabbageCore(jsSourcePath, cabbageDestDir);

        // Copy ALL built-in widgets (required by widgetTypes.js static imports)
        // Also copy any custom widgets that are used
        await Commands.copyUsedWidgets(usedWidgets, builtInWidgetsDir, customWidgetDirs, cabbageDestDir, csdContent);

        // Copy CSS file
        const cssPath = Commands.getCabbageCssPath();
        const cssFileName = path.basename(cssPath);
        const cssDestPath = path.join(resourcesDir, cssFileName);
        await fs.promises.copyFile(cssPath, cssDestPath);
        Commands.vscodeOutputChannel.appendLine('Export: Copied CSS file');

        // Copy helper JS files (propertyPanel, widgetWrapper, widgetClipboard)
        // These are needed by main.js when running in VS Code mode (guarded by acquireVsCodeApi check)
        const srcDir = path.dirname(jsSourcePath); // Go up from cabbage/ to src/
        const helperFiles = ['propertyPanel.js', 'widgetWrapper.js', 'widgetClipboard.js'];
        for (const helperFile of helperFiles) {
            const helperSrcPath = path.join(srcDir, helperFile);
            if (fs.existsSync(helperSrcPath)) {
                const helperDestPath = path.join(resourcesDir, helperFile);
                await fs.promises.copyFile(helperSrcPath, helperDestPath);
                Commands.vscodeOutputChannel.appendLine(`Export: Copied ${helperFile}`);
            } else {
                Commands.vscodeOutputChannel.appendLine(`Export: Warning - ${helperFile} not found at ${helperSrcPath}`);
            }
        }

        // Create index.html with main.js module entry point
        const indexHtmlPath = path.join(resourcesDir, 'index.html');
        await fs.promises.writeFile(indexHtmlPath, customIndexHtml);
        Commands.vscodeOutputChannel.appendLine(`Export: Created index.html at: ${indexHtmlPath}`);

        // Create CSD file
        const csdPath = path.join(resourcesDir, `${projectName}.csd`);
        await fs.promises.writeFile(csdPath, csdContent);
        Commands.vscodeOutputChannel.appendLine(`Export: Created CSD file at: ${csdPath}`);

        // Create cabbage.project.json configured for file mode.
        // Users can change "entry" to a dev server URL (e.g. http://localhost:5173)
        // when using a framework build tool during development.
        const projectJsonPath = path.join(resourcesDir, 'cabbage.project.json');
        const projectJsonContent = markAsPluginExport
            ? `{
  // Entry point for the custom UI.
  // Use a relative file path to load a built or plain-HTML file directly:
  "entry": "index.html",
  // Marker: generated by the Cabbage plugin export for the plugin runtime.
  // The VS Code editor ignores this file when "generatedBy" is set, so a
  // bundled plugin's .csd reopens in the native widget editor, not custom-UI mode.
  "generatedBy": "cabbage-export"
  // Switch to a dev server URL for framework projects (Vite, React, Svelte) during development:
  //   "entry": "http://localhost:5173"
}
`
            : `{
  // Entry point for the custom UI.
  // Use a relative file path to load a built or plain-HTML file directly:
  "entry": "index.html"
  // Switch to a dev server URL for framework projects (Vite, React, Svelte) during development:
  //   "entry": "http://localhost:5173"
}
`;
        await fs.promises.writeFile(projectJsonPath, projectJsonContent);
        Commands.vscodeOutputChannel.appendLine(`Export: Created cabbage.project.json at: ${projectJsonPath}`);
    }

    /**
     * Creates a new vanilla Cabbage plugin with predefined content.
     * Behaves exactly like export commands but with vanilla content instead of current editor content.
     * @param type The type of plugin to create ('VST3Effect' or 'VST3Synth')
     */
    static async createVanillaProject(type: string): Promise<void> {
        const filters: Record<string, string[]> = { 'VST3 Plugin': ['vst3'] };

        const fileUri = await vscode.window.showSaveDialog({
            saveLabel: 'Create Vanilla Plugin',
            filters
        });

        if (!fileUri) {
            return;
        }

        const config = vscode.workspace.getConfiguration('cabbage');
        const destinationPath = ensurePluginExtension(fileUri.fsPath, type);
        const pluginName = pluginNameFromPath(destinationPath, type);

        let binaryFile = '';
        switch (type) {
            case 'VST3Effect':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginEffect');
                break;
            case 'VST3Synth':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginSynth');
                break;
            default:
                console.error('Cabbage: Not valid type provided for vanilla project');
                return;
        }

        // Check if destination folder exists and ask for overwrite permission
        if (fs.existsSync(destinationPath)) {
            const overwrite = await vscode.window.showWarningMessage(
                `Plugin ${pluginName} already exists. Do you want to replace it?`,
                'Yes', 'No'
            );
            if (overwrite !== 'Yes') {
                return;
            }
            // Remove existing directory
            await fs.promises.rm(destinationPath, { recursive: true });
        }

        try {
            // Create vanilla index.html
            const vanillaIndexHtml = `<!DOCTYPE html>
<html lang="en">

<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Centered Sliders</title>
    <style>
        body {
            display: flex;
            justify-content: center;
            align-items: center;
            height: 100vh;
            margin: 0;
            background-color: #f0f0f0;
        }

        .container {
            display: flex;
            gap: 20px;
        }
    </style>
</head>

<body>
    <div class="container">
        <input type="range" id="slider1" min="0" max="1000" value="0" step="1">
        <input type="range" id="slider2" min="0" max="1000" value="0" step="1">
    </div>

    <script type="module">
        /* Cabbage JS API integration */
        import { Cabbage } from './cabbage/cabbage.js';

        // Track dragging state for each slider to prevent fighting with incoming updates
        const isDragging = {
            slider1: false,
            slider2: false
        };

        // Setup slider event handlers
        const setupSlider = (sliderId) => {
            const slider = document.getElementById(sliderId);

            slider.addEventListener('pointerdown', () => {
                isDragging[sliderId] = true;
                // Send gesture begin
                Cabbage.sendControlData({
                    channel: sliderId,
                    value: parseFloat(slider.value),
                    gesture: "begin"
                }, null);
            });

            slider.addEventListener('input', () => {
                if (isDragging[sliderId]) {
                    console.log(\`Slider \${sliderId} changed to:\`, slider.value);
                    // Send value update during drag
                    Cabbage.sendControlData({
                        channel: sliderId,
                        value: parseFloat(slider.value),
                        gesture: "value"
                    }, null);
                }
            });

            slider.addEventListener('pointerup', () => {
                isDragging[sliderId] = false;
                // Send gesture end
                Cabbage.sendControlData({
                    channel: sliderId,
                    value: parseFloat(slider.value),
                    gesture: "end"
                }, null);
            });

            // Handle case where pointer leaves while dragging
            slider.addEventListener('pointercancel', () => {
                isDragging[sliderId] = false;
            });
        };

        setupSlider('slider1');
        setupSlider('slider2');

        // Listen for incoming messages from the Cabbage backend.
        // Cabbage.addMessageListener abstracts both VS Code (iframe relay) and
        // native plugin (DAW) environments — no need for manual window.addEventListener.
        // Registered BEFORE signalling ready: the backend sends the current
        // widget state (full widgetUpdate dumps, possibly a batchWidgetUpdate)
        // in response to cabbageIsReadyToLoad.
        const applyValue = (sliderId, value) => {
            const slider = document.getElementById(sliderId);
            if (slider && sliderId && !isDragging[sliderId] && value !== undefined) {
                slider.value = value;
            }
        };

        Cabbage.addMessageListener((msg) => {
            const data = msg.data ?? msg;

            if (msg.command === 'parameterChange') {
                // Find slider by parameter index
                const sliderId = data.paramIdx === 0 ? 'slider1' : 'slider2';
                applyValue(sliderId, data.value);
            } else if (msg.command === 'widgetUpdate') {
                // Initial state arrives as full widgetJson dumps — use the
                // helper to read channels[].range.value instead of a
                // top-level value field (which these dumps don't have).
                applyValue(data.id, Cabbage.extractValue(data, data.id));
            } else if (msg.command === 'batchWidgetUpdate') {
                // Session restore sends all widgets in one message.
                for (const w of msg.widgets ?? []) {
                    const entry = w.data ?? w;
                    applyValue(entry.id, Cabbage.extractValue(entry, entry.id));
                }
            }
        });

        /* Notify Cabbage that the UI is ready to load */
        Cabbage.sendCustomCommand('cabbageIsReadyToLoad', null);
    </script>
</body>

</html>`;

            // Create vanilla CSD
            const vanillaCsd = `<Cabbage>{
    "widgets": [
        {"type": "form", "caption": "${pluginName}", "size": {"width": 380, "height": 200}, "scaleSource": "host", "pluginId": "def1", "enableDevTools": true},
        {
            "type": "rotarySlider",
            "channels": [
                {
                    "id": "slider1",
                    "event": "valueChanged",
                    "range": {"min": 0, "max": 1000, "defaultValue": 0, "skew": 1, "increment": 0.001}
                }
            ]
        },
        {
            "type": "rotarySlider",
            "channels": [
                {
                    "id": "slider2",
                    "event": "valueChanged",
                    "range": {"min": 0, "max": 1000, "defaultValue": 0, "skew": 1, "increment": 0.001}
                }
            ]
        }
    ]
}
</Cabbage>
<CsoundSynthesizer>
<CsOptions>
-n -d -+rtmidi=NULL -M0 --midi-key-cps=4 --midi-velocity-amp=5
</CsOptions>
<CsInstruments>
; Initialize the global variables.
ksmps = 32
nchnls = 2
0dbfs = 1

instr 1
    slider1:k = cabbageGetValue("slider1")
    slider2:k = cabbageGetValue("slider2")
    osc1:a = oscili(.5, slider1)
    osc2:a = oscili(.5, slider2)
    outs(osc1, osc2)
endin

instr 2
    cabbageSet("slider2", "bounds.top", 50)
endin

</CsInstruments>
<CsScore>
;causes Csound to run for about 7000 years...
i1 0 z
i2 5 z
</CsScore>
</CsoundSynthesizer>`;

            const resourcesDir = ExtensionUtils.getResourcePath() + '/' + pluginName;

            // Setup project resources (JS, CSS, index.html, CSD). Vanilla
            // projects are meant for custom-UI development, so do not mark
            // cabbage.project.json as a generated plugin-export file.
            await Commands.setupProjectResources(resourcesDir, vanillaIndexHtml, vanillaCsd, pluginName, false);

            // Copy the plugin
            if (os.platform() === 'darwin') {
                await Commands.copyDirectory(binaryFile, destinationPath);

                // Rename the executable file inside the folder
                const macOSDirPath = path.join(destinationPath, 'Contents', 'MacOS');
                let originalFilePath = '';
                switch (type) {
                    case 'VST3Effect':
                        originalFilePath = path.join(macOSDirPath, 'CabbagePluginEffect');
                        break;
                    case 'VST3Synth':
                        originalFilePath = path.join(macOSDirPath, 'CabbagePluginSynth');
                        break;
                    default:
                        originalFilePath = '';
                        break;
                }
                const newFilePath = path.join(macOSDirPath, pluginName);
                await fs.promises.rename(originalFilePath, newFilePath);
                console.log(`File renamed to ${pluginName} in ${macOSDirPath}`);

                // Modify the plist file
                const plistFilePath = path.join(destinationPath, 'Contents', 'Info.plist');
                if (fs.existsSync(plistFilePath)) {
                    await updateMacBundlePlist(plistFilePath, [
                        { key: 'CFBundleExecutable', value: pluginName },
                        { key: 'CFBundleName', value: pluginName },
                        { key: 'CFBundleIdentifier', value: `com.cabbageaudio.${pluginName.toLowerCase()}` },
                    ]);
                    console.log(`Info.plist updated: CFBundleExecutable, CFBundleName, and CFBundleIdentifier set to "${pluginName}"`);

                    // Sign the VST3 plugin after all modifications are complete
                    await Commands.signPlugin(destinationPath, pluginName);
                }
            } else {
                if (!await ExtensionUtils.isDirectory(binaryFile)) {
                    await fs.promises.copyFile(binaryFile, destinationPath);

                    let newName = await ExtensionUtils.renameFile(destinationPath, pluginName);
                    console.log(`File renamed to ${newName}`);
                    Commands.getOutputChannel().appendLine("Vanilla plugin successfully copied to:" + destinationPath);
                } else {
                    await Commands.copyDirectory(binaryFile, destinationPath);

                    // Rename the executable file inside the folder. Linux VST3
                    // bundles keep it in Contents/<arch>-linux, Windows bundles
                    // in Contents/x86_64-win.
                    if (!await Commands.renamePluginBundleBinary(destinationPath, type, pluginName)) {
                        return;
                    }
                    Commands.getOutputChannel().appendLine("Vanilla plugin successfully copied to:" + destinationPath);
                }
            }

            // Open the CSD file in editor
            const csdUri = vscode.Uri.file(path.join(resourcesDir, `${pluginName}.csd`));
            const csdDoc = await vscode.workspace.openTextDocument(csdUri);
            await vscode.window.showTextDocument(csdDoc);

            vscode.window.showInformationMessage(`Cabbage: Created vanilla ${type === 'VST3Effect' ? 'effect' : 'synth'} plugin at ${destinationPath}`);
            Commands.getOutputChannel().appendLine(`Vanilla ${type} plugin created successfully at: ${destinationPath}`);

        } catch (err) {
            vscode.window.showErrorMessage('Error during vanilla plugin creation: ' + err);
            throw err;
        }
    }

    /**
     * Copies and configures a VST3 plugin to a user-specified location.
     * Handles copying the binary, updating the CabbageAudio folder, and modifying configuration files.
     * @param {string} type - The type of plugin to export (VST3Effect, VST3Synth, etc.)
     * @returns {Promise<void>} A promise that resolves when the copy operation is complete
     * @throws {Error} If there are issues with file operations or configuration updates
     */
    static async copyPluginBinaryFile(type: string): Promise<void> {
        const filters: Record<string, string[]> = type.includes('AUv2')
            ? { 'AUv2 Plugin': ['component'] }
            : type.includes('CLAP')
                ? { 'CLAP Plugin': ['clap'] }
                : { 'VST3 Plugin': ['vst3'] };

        const editor = await Commands.getActiveCsdEditor();
        if (!editor) {
            return;
        }

        const fileUri = await vscode.window.showSaveDialog({
            saveLabel: 'Save Plugin',
            filters
        });

        if (!fileUri) {
            return;
        }

        //this.getOutputChannel().appendLine(`Error, please fix the default assets directory`);
        const config = vscode.workspace.getConfiguration('cabbage');
        const destinationPath = ensurePluginExtension(fileUri.fsPath, type);
        const indexDotHtml = ExtensionUtils.getIndexHtml();
        const pluginName = pluginNameFromPath(destinationPath, type);
        let jsSource = "";
        if (os.platform() === 'win32') {
            jsSource = config.get<string>('pathToJsSourceWindows') || '';
        }
        else if (os.platform() === 'linux') {
            jsSource = config.get<string>('pathToJsSourceLinux') || '';
        }
        else if (os.platform() === 'darwin') {
            jsSource = config.get<string>('pathToJsSourceMacOS') || '';
        }
        else {
            this.vscodeOutputChannel.append('Cabbage: Unsupported platform');
            return;
        }


        const resourcesDir = ExtensionUtils.getResourcePath() + '/' + pluginName;

        let pathToCabbageJsSource = '';
        let cabbageCSS = '';
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (jsSource === '') {
            if (extension) {
                pathToCabbageJsSource = path.join(extension.extensionPath, 'src', 'cabbage');
                cabbageCSS = path.join(extension.extensionPath, 'media', 'cabbage.css');
            }
        }
        else {
            if (extension) {
                pathToCabbageJsSource = path.join(jsSource, 'cabbage');
                cabbageCSS = path.join(extension.extensionPath, 'media', 'cabbage.css');
            }
        }


        let binaryFile = '';
        let binaryPath = config.get<string>("pathToCabbageBinary") || '';
        if (binaryPath !== '') {
            vscode.window.showInformationMessage('Using custom path to Cabbage binaries: ' + binaryPath);
        }


        switch (type) {
            case 'VST3Effect':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginEffect');
                break;
            case 'VST3Synth':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginSynth');
                break;
            case 'CLAPEffect':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginCLAPEffect');
                break;
            case 'CLAPSynth':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginCLAPSynth');
                break;
            case 'VST3EffectARA':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginEffectARA');
                break;
            case 'VST3SynthARA':
                binaryFile = Settings.getCabbageBinaryPath('CabbagePluginSynthARA');
                break;
            case 'AUv2Effect':
                binaryFile = Settings.getCabbageBinaryPath('CabbageAUv2Effect');
                break;
            case 'AUv2Synth':
                binaryFile = Settings.getCabbageBinaryPath('CabbageAUv2Synth');
                break;
            case 'AUv2MidiFx':
                binaryFile = Settings.getCabbageBinaryPath('CabbageAUv2MidiFx');
                break;
            case 'Standalone':
                //todo
                break;
            default:
                console.error('Cabbage: Not valid type provided for export');
                break;
        }

        // Debug: Log binary file path and check if it exists
        this.vscodeOutputChannel.appendLine(`Export: Binary type: ${type}`);
        this.vscodeOutputChannel.appendLine(`Export: Binary file path: ${binaryFile}`);
        if (fs.existsSync(binaryFile)) {
            this.vscodeOutputChannel.appendLine(`Export: Binary file exists: ${binaryFile}`);
        } else {
            this.vscodeOutputChannel.appendLine(`Export: ERROR - Binary file does not exist: ${binaryFile}`);
            // List contents of the binary directory for debugging
            const binaryDir = path.dirname(binaryFile);
            if (fs.existsSync(binaryDir)) {
                const contents = fs.readdirSync(binaryDir);
                this.vscodeOutputChannel.appendLine(`Export: Contents of ${binaryDir}:`);
                contents.forEach(item => {
                    const itemPath = path.join(binaryDir, item);
                    const isDir = fs.statSync(itemPath).isDirectory();
                    this.vscodeOutputChannel.appendLine(`  ${isDir ? '[DIR]' : '[FILE]'} ${item}`);
                });
            } else {
                this.vscodeOutputChannel.appendLine(`Export: ERROR - Binary directory does not exist: ${binaryDir}`);
            }

            // Check if using default path and suggest solutions
            const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
            const defaultBinaryPath = extension ? path.join(extension.extensionPath, 'src', 'CabbageBinaries') : '';
            if (binaryPath === '' || binaryPath === defaultBinaryPath) {
                this.vscodeOutputChannel.appendLine(`Export: Using default binary path. The ${type} binary may not be included in the extension.`);
                this.vscodeOutputChannel.appendLine(`Export: You can set a custom binary path in VS Code settings (cabbage.pathToCabbageBinary) to point to a directory containing the required binaries.`);
                vscode.window.showErrorMessage(`Binary file not found: ${binaryFile}. The ${type} binary may not be included with the extension. Check VS Code settings for a custom binary path.`);
            } else {
                vscode.window.showErrorMessage(`Binary file not found: ${binaryFile}. Check the output channel for details.`);
            }
            return;
        }

        // Check if destination folder exists and ask for overwrite permission
        if (fs.existsSync(destinationPath)) {
            const overwrite = await vscode.window.showWarningMessage(
                `Folder ${pluginName} already exists. Do you want to replace it?`,
                'Yes', 'No'
            );
            if (overwrite !== 'Yes') {
                return;
            }
            // Remove existing directory
            await fs.promises.rm(destinationPath, { recursive: true });
        }

        try {
            this.vscodeOutputChannel.appendLine('');
            this.vscodeOutputChannel.appendLine('='.repeat(60));
            this.vscodeOutputChannel.appendLine(`Export: Starting plugin export - ${pluginName}`);
            this.vscodeOutputChannel.appendLine('='.repeat(60));

            // Read CSD content from the editor buffer so unsaved changes are included
            const csdContent = editor.document.getText();
            this.vscodeOutputChannel.appendLine(`Export: Read CSD file (${csdContent.length} bytes)`);

            // Setup project resources (JS, CSS, index.html, CSD) with actual CSD content
            const indexDotHtml = ExtensionUtils.getIndexHtml();
            await Commands.setupProjectResources(resourcesDir, indexDotHtml, csdContent, pluginName);

            this.vscodeOutputChannel.appendLine('Export: Plugin resources setup complete');

            // Process package.include if present in form widget
            if (editor) {
                const { content: cabbageContent } = Commands.getCabbageContent(editor);
                if (cabbageContent) {
                    try {
                        const parsed = parseCabbageJSON(cabbageContent);
                        const formWidget = parsed.widgets.find((widget: any) => widget.type === 'form');
                        const packageConfig = getPackageConfig(parsed.root, formWidget);
                        if (packageConfig && Array.isArray(packageConfig.include) && packageConfig.include.length > 0) {
                            const csdDir = path.dirname(editor.document.fileName);
                            const includeResult = await Commands.processPackageIncludes(packageConfig.include, csdDir, resourcesDir);
                            if (!includeResult.ok) {
                                return;
                            }

                            // Print folder tree for verification
                            this.vscodeOutputChannel.appendLine(`\nExport: Resources directory structure:`);
                            this.vscodeOutputChannel.appendLine(`${resourcesDir}`);
                            await Commands.printFolderTree(resourcesDir);
                            this.vscodeOutputChannel.appendLine('');

                            Commands.logPackageIncludeSummary(includeResult, 'Export:');
                            this.vscodeOutputChannel.appendLine('');
                        }
                    } catch (error) {
                        this.vscodeOutputChannel.appendLine(`Export: Warning - Could not parse Cabbage JSON for package.include: ${error}`);
                    }
                }
            }

            // Copy the plugin
            if (os.platform() === 'darwin') {
                if (type.includes('VST3') || type.includes('CLAP')) {
                    await Commands.copyDirectory(binaryFile, destinationPath);

                    // Rename the executable file inside the folder
                    const macOSDirPath = path.join(destinationPath, 'Contents', 'MacOS');
                    let originalFilePath = '';
                    switch (type) {
                        case 'VST3Effect':
                        case 'CLAPEffect':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginEffect');
                            break;
                        case 'VST3Synth':
                        case 'CLAPSynth':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginSynth');
                            break;
                        case 'VST3EffectARA':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginEffectARA');
                            break;
                        case 'VST3SynthARA':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginSynthARA');
                            break;
                        case 'AUv2Effect':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginEffectAUv2');
                            break;
                        case 'AUv2Synth':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginSynthAUv2');
                            break;
                        case 'AUv2MidiFx':
                            originalFilePath = path.join(macOSDirPath, 'CabbagePluginMidiFxAUv2');
                            break;
                        default:
                            originalFilePath = '';
                            break;
                    }
                    const newFilePath = path.join(macOSDirPath, pluginName);
                    await fs.promises.rename(originalFilePath, newFilePath);
                    console.log(`File renamed to ${pluginName} in ${macOSDirPath}`);


                    // Modify the plist file
                    const plistFilePath = path.join(destinationPath, 'Contents', 'Info.plist');
                    if (fs.existsSync(plistFilePath)) {
                        await updateMacBundlePlist(plistFilePath, [
                            { key: 'CFBundleExecutable', value: pluginName },
                            { key: 'CFBundleName', value: pluginName },
                            { key: 'CFBundleIdentifier', value: `com.cabbageaudio.${pluginName.toLowerCase()}` },
                        ]);
                        console.log(`Info.plist updated: CFBundleExecutable, CFBundleName, and CFBundleIdentifier set to "${pluginName}"`);

                        // Sign the VST3 plugin after all modifications are complete
                        await Commands.signPlugin(destinationPath, pluginName);
                    }
                }
                else if (type.includes('AUv2')) {
                    await Commands.copyDirectory(binaryFile, destinationPath);

                    // Extract pluginId from the Cabbage content
                    const { content: cabbageContent } = Commands.getCabbageContent(editor);
                    if (!cabbageContent) {
                        vscode.window.showErrorMessage('No Cabbage section found in the current file');
                        return;
                    }

                    let parsedCabbage;
                    let cabbageWidgets;
                    try {
                        parsedCabbage = parseCabbageJSON(cabbageContent);
                        cabbageWidgets = parsedCabbage.widgets;
                    } catch (error) {
                        vscode.window.showErrorMessage('Failed to parse Cabbage JSON content');
                        return;
                    }

                    // pluginId is normally at the root of the Cabbage JSON; accept
                    // the form widget as a fallback for older documents.
                    const formWidget = cabbageWidgets.find((widget: any) => widget.type === 'form');
                    const pluginId = getPluginId(parsedCabbage.root, formWidget);
                    if (!pluginId) {
                        vscode.window.showErrorMessage('No pluginId found at the root of the Cabbage section. Please ensure your Cabbage section contains a top-level pluginId field.');
                        return;
                    }

                    // Validate that pluginId is exactly 4 characters (AU subtype requirement)
                    if (pluginId.length !== 4) {
                        vscode.window.showErrorMessage(`pluginId must be exactly 4 characters for AU plugins. Current: '${pluginId}' (${pluginId.length} chars)`);
                        return;
                    }

                    // Use the pluginId from the form for both CLAP plugin ID and AU subtype
                    const newClapPluginId = `com.cabbageaudio.${pluginId.toLowerCase()}`;
                    const newNSViewId = `com_cabbageaudio_${pluginId.toLowerCase()}`;
                    const newAuSubtype = pluginId;
                    const newAuManufacturer = 'Cabb'; // Keep original manufacturer

                    console.log(`Using pluginId from Cabbage form: ${pluginId}`);
                    console.log(`New CLAP plugin ID: ${newClapPluginId}`);
                    console.log(`New AU subtype: CaBB -> ${newAuSubtype}`);
                    console.log(`AU manufacturer: ${newAuManufacturer} (unchanged)`);

                    // Path to the binary that needs patching
                    const macOSDirPath = path.join(destinationPath, 'Contents', 'MacOS');
                    let originalBinaryName: string;
                    if (type === 'AUv2Effect') {
                        originalBinaryName = 'CabbagePluginEffectAUv2';
                    } else if (type === 'AUv2Synth') {
                        originalBinaryName = 'CabbagePluginSynthAUv2';
                    } else if (type === 'AUv2MidiFx') {
                        originalBinaryName = 'CabbagePluginMidiFxAUv2';
                    } else {
                        throw new Error(`Unknown AUv2 type: ${type}`);
                    }
                    const binaryPath = path.join(macOSDirPath, originalBinaryName);
                    const newBinaryPath = path.join(macOSDirPath, pluginName);

                    try {
                        // Patch the binary file
                        await Commands.patchPluginBinary(
                            binaryPath,
                            newClapPluginId,
                            newNSViewId,
                            newAuSubtype,
                            type === 'AUv2MidiFx' ? 'com.cabbageaudio.CabbagePluginMidiFxAUv2' : undefined,
                            type === 'AUv2MidiFx' ? 'com_cabbageaudio__abbage_lugin_idi_xA_v2' : undefined,
                        );

                        // Rename the binary to match the plugin name
                        await fs.promises.rename(binaryPath, newBinaryPath);
                        console.log(`Binary renamed to: ${pluginName}`);

                        // Update the Info.plist
                        await Commands.updateAUPlist(destinationPath, pluginName, newAuSubtype, newAuManufacturer);

                        console.log(`AUv2 component created: ${destinationPath}`);

                        // Sign the AUv2 component after all modifications are complete
                        await Commands.signPlugin(destinationPath, pluginName);

                    } catch (error) {
                        console.error('Failed to patch AUv2 plugin:', error);
                        vscode.window.showErrorMessage(`Failed to patch AUv2 plugin: ${error}`);
                        // Clean up on failure
                        if (fs.existsSync(destinationPath)) {
                            await fs.promises.rm(destinationPath, { recursive: true });
                        }
                        return;
                    }
                }
            } else {
                if (!await ExtensionUtils.isDirectory(binaryFile)) {
                    await fs.promises.copyFile(binaryFile, destinationPath);

                    let newName = await ExtensionUtils.renameFile(destinationPath, pluginName);
                    console.log(`File renamed to ${newName}`);
                    Commands.getOutputChannel().appendLine("Plugin successfully copied to:" + destinationPath);
                    return;
                }
                await Commands.copyDirectory(binaryFile, destinationPath);

                // Rename the executable file inside the folder. Linux VST3
                // bundles keep it in Contents/<arch>-linux, Windows bundles in
                // Contents/x86_64-win.
                if (!await Commands.renamePluginBundleBinary(destinationPath, type, pluginName)) {
                    return;
                }

                this.vscodeOutputChannel.appendLine('='.repeat(60));
                this.vscodeOutputChannel.appendLine(`Export: Plugin successfully exported to: ${destinationPath}`);
                this.vscodeOutputChannel.appendLine('='.repeat(60));
                Commands.getOutputChannel().appendLine("Plugin successfully copied to:" + destinationPath);
            }

        } catch (err) {
            vscode.window.showInformationMessage('Error during plugin copy process:' + err);
            throw err;
        }
    }

    /**
     * Returns the base name of the plugin binary inside a plugin bundle for a
     * given export type. The binaries are built as CabbagePluginEffect or
     * CabbagePluginSynth, with an ARA suffix for the ARA variants.
     */
    private static getPluginBinaryBaseName(type: string): string {
        switch (type) {
            case 'VST3Effect':
            case 'CLAPEffect':
                return 'CabbagePluginEffect';
            case 'VST3Synth':
            case 'CLAPSynth':
                return 'CabbagePluginSynth';
            case 'VST3EffectARA':
                return 'CabbagePluginEffectARA';
            case 'VST3SynthARA':
                return 'CabbagePluginSynthARA';
            case 'AUv2Effect':
                return 'CabbagePluginEffectAUv2';
            case 'AUv2Synth':
                return 'CabbagePluginSynthAUv2';
            case 'AUv2MidiFx':
                return 'CabbagePluginMidiFxAUv2';
            default:
                return 'CabbagePluginEffect';
        }
    }

    /**
     * Finds the directory holding the loadable plugin binary inside a plugin
     * bundle. VST3 bundles use an architecture-specific folder:
     * Contents/<arch>-linux on Linux (e.g. x86_64-linux or aarch64-linux) and
     * Contents/x86_64-win[/Release|/Debug] on older Windows bundles.
     */
    private static findPluginBinaryDirectory(bundlePath: string): string | undefined {
        const contentsDir = path.join(bundlePath, 'Contents');
        if (!fs.existsSync(contentsDir)) {
            return undefined;
        }

        if (os.platform() === 'linux') {
            const archDirs = fs.readdirSync(contentsDir, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && entry.name.endsWith('-linux'))
                .map(entry => path.join(contentsDir, entry.name));

            // Prefer the directory that actually holds a shared library.
            const withLibrary = archDirs.find(dir =>
                fs.readdirSync(dir).some(name => name.endsWith('.so')));
            return withLibrary ?? archDirs[0];
        }

        if (os.platform() === 'win32') {
            const candidates = [
                path.join(contentsDir, 'x86_64-win', 'Release'),
                path.join(contentsDir, 'x86_64-win', 'Debug'),
                path.join(contentsDir, 'x86_64-win'),
            ];
            return candidates.find(dir => fs.existsSync(dir));
        }

        return path.join(contentsDir, 'MacOS');
    }

    /**
     * Renames the binary inside a copied plugin bundle so that it matches the
     * exported plugin name. Hosts locate a bundled plugin by looking for a
     * binary named after the bundle, so an unrenamed binary can make the
     * exported plugin invisible to the host. Returns false when the binary
     * cannot be found or renamed.
     */
    private static async renamePluginBundleBinary(bundlePath: string, type: string, pluginName: string): Promise<boolean> {
        const binaryDir = Commands.findPluginBinaryDirectory(bundlePath);
        if (!binaryDir) {
            Commands.getOutputChannel().appendLine(
                `Error: Could not find the plugin binary directory inside ${bundlePath}. ` +
                `Expected Contents/<arch>-linux on Linux or Contents/x86_64-win on Windows.`);
            return false;
        }

        const extension = os.platform() === 'linux' ? '.so' : '.vst3';
        const expectedPath = path.join(binaryDir, Commands.getPluginBinaryBaseName(type) + extension);
        let originalFilePath = expectedPath;

        if (!fs.existsSync(originalFilePath)) {
            // Fall back to the first binary with the expected extension so
            // exports keep working if the internal binary name changes.
            const fallback = fs.readdirSync(binaryDir)
                .find(name => name.endsWith(extension));
            if (!fallback) {
                Commands.getOutputChannel().appendLine(
                    `Error: Could not find a ${extension} plugin binary in ${binaryDir}`);
                return false;
            }
            originalFilePath = path.join(binaryDir, fallback);
        }

        const newFilePath = path.join(binaryDir, pluginName + extension);
        if (originalFilePath !== newFilePath) {
            await fs.promises.rename(originalFilePath, newFilePath);
        }

        console.log(`File renamed to ${pluginName} in ${binaryDir}`);
        return true;
    }

    /**
     * Recursively copies a directory and its contents to a new location.
     * @param {string} src - The source directory path to copy from
     * @param {string} dest - The destination directory path to copy to
     * @returns {Promise<void>} A promise that resolves when the directory copy is complete
     * @throws {Error} If there are issues with file system operations
     */
    static async copyDirectory(src: string, dest: string): Promise<void> {
        // Check if source is a file (e.g., single .vst3 file on Windows)
        const srcStat = await fs.promises.stat(src);

        if (srcStat.isFile()) {
            // If source is a file, just copy it directly
            await fs.promises.copyFile(src, dest);
            return;
        }

        // Ensure the destination folder exists
        await fs.promises.mkdir(dest, { recursive: true });

        // Read the contents of the source directory
        const entries = await fs.promises.readdir(src, { withFileTypes: true });

        for (const entry of entries) {
            const srcPath = path.join(src, entry.name);
            const destPath = path.join(dest, entry.name);

            if (entry.isDirectory()) {
                // If the entry is a directory, call copyDirectory recursively
                await Commands.copyDirectory(srcPath, destPath);
            } else {
                // If it's a file, copy it using fs.promises.copyFile
                await fs.promises.copyFile(srcPath, destPath);
            }
        }
    }

    private static async getDocumentForEdit(textEditor: vscode.TextEditor | undefined): Promise<vscode.TextDocument | undefined> {
        if (textEditor) {
            return textEditor.document;
        }

        if (this.lastSavedFileName) {
            try {
                return await vscode.workspace.openTextDocument(this.lastSavedFileName);
            } catch (error) {
                console.error("Failed to open document:", error);
            }
        }

        console.error("No text editor is available and no last saved file name.");
        return undefined;
    }

    private static async removeWidgetFromDocument(document: vscode.TextDocument, channel: string): Promise<boolean> {
        const text = document.getText();
        const cabbageRegex = /<Cabbage>([\s\S]*?)<\/Cabbage>/;
        const match = text.match(cabbageRegex);

        if (!match) {
            return false;
        }

        try {
            const cabbageContent = match[1].trim();
            const parsed = parseCabbageJSON(cabbageContent);
            const root = parsed.root;

            // Remove the widget with the specified channel. Match any channel
            // id (not just channels[0]) and legacy `channel` fields too.
            const originalLength = parsed.widgets.length;
            const widgets = parsed.widgets.filter((widget: any) => !widgetMatchesId(widget, channel));
            console.log(`Removed ${originalLength - widgets.length} widgets`);

            // Format and update the Cabbage section using the FracturedJson
            // formatter and config. Reconciling against the original text
            // retains comments in the remaining widgets.
            const config = vscode.workspace.getConfiguration("cabbage");
            const indentSpaces = config.get("jsonIndentSpaces", 4);
            const maxLength = config.get("jsonMaxLength", 120);
            const updatedRoot = Array.isArray(root) ? widgets : { ...root, widgets };
            const reconciled = reconcileJsonDocument(cabbageContent, updatedRoot, { maxLength, indent: indentSpaces });
            const formattedArray = formatJsonText(reconciled, { maxLength: maxLength, indent: indentSpaces });

            const updatedCabbageSection = `<Cabbage>\n${formattedArray}\n</Cabbage>`;

            // Apply the edit
            const edit = new vscode.WorkspaceEdit();
            edit.replace(
                document.uri,
                new vscode.Range(
                    document.positionAt(match.index!),
                    document.positionAt(match.index! + match[0].length)
                ),
                updatedCabbageSection
            );

            return await vscode.workspace.applyEdit(edit);
        } catch (error) {
            console.error('Cabbage: Error processing removeWidget command:', error);
            console.error('Cabbage: Error details:', error instanceof Error ? error.message : 'Unknown error');
            return false;
        }
    }

    /**
     * Patches the binary file to replace plugin IDs and AU codes
     * @param binaryPath Path to the binary file to patch
     * @param newPluginId New CLAP plugin ID 
     * @param newAuSubtype New AU subtype (4 chars)
     */
    private static async patchPluginBinary(
        binaryPath: string,
        newPluginId: string,
        newNSViewId: string,
        newAuSubtype: string,
        originalPluginId: string = "com.cabbageaudio.1d47",
        originalNSViewId: string = "com_cabbageaudio_1d47",
        originalAuSubtype: string = "Cp47",
    ): Promise<void> {
        // Ensure IDs are the same length to avoid binary corruption
        const paddedNewPluginId = newPluginId.length < originalPluginId.length
            ? newPluginId.padEnd(originalPluginId.length, ' ')
            : newPluginId;

        if (paddedNewPluginId.length > originalPluginId.length) {
            throw new Error(`New plugin ID cannot be longer than original ID: '${originalPluginId}' (${originalPluginId.length}) vs '${newPluginId}' (${newPluginId.length})`);
        }

        const paddedNewNSViewId = newNSViewId.length < originalNSViewId.length
            ? newNSViewId + '_'.repeat(originalNSViewId.length - newNSViewId.length)
            : newNSViewId;

        if (paddedNewNSViewId.length > originalNSViewId.length) {
            throw new Error(`New NSView ID cannot be longer than original ID: '${originalNSViewId}' (${originalNSViewId.length}) vs '${newNSViewId}' (${newNSViewId.length})`);
        }

        // Ensure AU codes are exactly 4 characters
        if (originalAuSubtype.length !== 4 || newAuSubtype.length !== 4) {
            throw new Error(`AU codes must be exactly 4 characters: '${originalAuSubtype}' vs '${newAuSubtype}'`);
        }

        // Read the binary file
        const data = await fs.promises.readFile(binaryPath) as Buffer;

        let patchedData = data;

        // Replace plugin ID occurrences
        const pluginIdMatches = Commands.countBufferOccurrences(data, originalPluginId);
        if (pluginIdMatches === 0) {
            console.warn(`Warning: '${originalPluginId}' not found in binary`);
        } else {
            console.log(`Found ${pluginIdMatches} occurrence(s) of '${originalPluginId}' in binary`);
            patchedData = Commands.replaceInBuffer(patchedData, originalPluginId, paddedNewPluginId);
        }

        //Replace NSView occurances too..
        const nsViewMatches = Commands.countBufferOccurrences(patchedData, originalNSViewId);
        if (nsViewMatches === 0) {
            console.warn(`Warning: '${originalNSViewId}' not found in binary`);
        } else {
            console.log(`Found ${nsViewMatches} occurrence(s) of '${originalNSViewId}' in binary`);
            patchedData = Commands.replaceInBuffer(patchedData, originalNSViewId, paddedNewNSViewId);
        }

        // Replace AU subtype occurrences
        const auSubtypeMatches = Commands.countBufferOccurrences(patchedData, originalAuSubtype);
        if (auSubtypeMatches === 0) {
            console.warn(`Warning: '${originalAuSubtype}' (subtype) not found in binary`);
        } else {
            console.log(`Found ${auSubtypeMatches} occurrence(s) of '${originalAuSubtype}' (subtype) in binary`);
            patchedData = Commands.replaceInBuffer(patchedData, originalAuSubtype, newAuSubtype);
        }

        // Write the patched binary back
        await fs.promises.writeFile(binaryPath, patchedData as any);

        console.log(`Successfully patched binary: '${originalPluginId}' -> '${newPluginId}', '${originalAuSubtype}' -> '${newAuSubtype}'`);
    }

    /**
     * Counts occurrences of a string within a buffer
     */
    private static countBufferOccurrences(haystack: Buffer, needle: string): number {
        let count = 0;
        let pos = 0;
        const needleBuffer = Buffer.from(needle, 'utf-8');
        while ((pos = (haystack as any).indexOf(needleBuffer, pos)) !== -1) {
            count++;
            pos += needleBuffer.length;
        }
        return count;
    }

    /**
     * Replaces all occurrences of oldString with newString in buffer data
     */
    private static replaceInBuffer(data: Buffer, oldString: string, newString: string): Buffer {
        if (oldString.length !== newString.length) {
            throw new Error('String lengths must match for safe replacement');
        }

        const oldBuffer = Buffer.from(oldString, 'utf-8');
        const newBuffer = Buffer.from(newString, 'utf-8');

        let result = Buffer.alloc(data.length);
        (data as any).copy(result);
        let pos = 0;

        while ((pos = (result as any).indexOf(oldBuffer, pos)) !== -1) {
            (newBuffer as any).copy(result, pos);
            pos += newBuffer.length;
        }

        return result;
    }

    /**
     * Updates the Info.plist file for AUv2 plugins with new identifiers
     */
    private static async updateAUPlist(
        componentPath: string,
        pluginName: string,
        newSubtype: string,
        newManufacturer: string,
        manufacturerName: string = DEFAULT_CABBAGE_MANUFACTURER,
        bundleIdPrefix: string = 'com.cabbageaudio',
    ): Promise<void> {
        const plistPath = path.join(componentPath, 'Contents', 'Info.plist');

        try {
            console.log(`Updating Info.plist: ${plistPath}`);
            await updateMacBundlePlist(plistPath, [
                { key: 'CFBundleExecutable', value: pluginName },
                { key: 'CFBundleName', value: pluginName },
                { key: 'AudioComponents.0.subtype', value: newSubtype },
                { key: 'AudioComponents.0.name', value: `${manufacturerName}: ${pluginName}` },
                { key: 'AudioComponents.0.manufacturer', value: newManufacturer },
                { key: 'CFBundleIdentifier', value: `${bundleIdPrefix}.${pluginName.toLowerCase()}` },
            ]);
            console.log(`Info.plist updated successfully`);

        } catch (error) {
            console.error(`Error updating Info.plist: ${error}`);
            throw error;
        }
    }

    /**
     * Signs a plugin using codesign for macOS
     * @param pluginPath - The path to the plugin (.vst3 or .component)
     * @param pluginName - The name of the plugin for logging
     */
    private static async signPlugin(pluginPath: string, pluginName: string): Promise<void> {
        if (os.platform() !== 'darwin') {
            console.log('Code signing is only available on macOS');
            return;
        }

        try {
            const { exec } = require('child_process');
            const { promisify } = require('util');
            const execAsync = promisify(exec);

            console.log(`Signing plugin: ${pluginName}`);

            // Use ad-hoc signing (no certificate required)
            // The --force flag will replace any existing signature
            // The --deep flag ensures all nested code is signed
            const signCommand = `codesign --force --deep --sign - "${pluginPath}"`;

            await execAsync(signCommand);
            console.log(`Successfully signed plugin: ${pluginName}`);

            // Verify the signature
            const verifyCommand = `codesign --verify --deep --strict "${pluginPath}"`;
            await execAsync(verifyCommand);
            console.log(`Plugin signature verified: ${pluginName}`);

        } catch (error) {
            console.error(`Error signing plugin ${pluginName}: ${error}`);
            // Don't throw the error - signing failure shouldn't stop the export
            vscode.window.showWarningMessage(`Warning: Failed to sign plugin ${pluginName}. The plugin may still work but could trigger security warnings.`);
        }
    }
}