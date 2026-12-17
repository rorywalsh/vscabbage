// MIT License
// Copyright (c) 2024 rory Walsh
// See the LICENSE file for details.

import * as vscode from 'vscode';
import { Commands } from './commands';
import os from 'os';
import path from 'path';
import fs from 'fs';
import {
    CabbageSettings,
    getJsSourceDirs,
    normalizeCabbageSettings,
    parseCabbageSettingsJson,
} from './utils/cabbageSettings';

export class Settings {

    private static async copyDirectoryRecursive(source: string, target: string, shouldCopyFile?: (sourcePath: string, name: string, type: vscode.FileType) => boolean) {
        const sourceUri = vscode.Uri.file(source);
        const targetUri = vscode.Uri.file(target);

        // Create target directory if it doesn't exist
        try {
            await vscode.workspace.fs.createDirectory(targetUri);
        } catch (err) {
            // Directory might already exist, that's okay
        }

        // Read source directory
        const entries = await vscode.workspace.fs.readDirectory(sourceUri);

        for (const [name, type] of entries) {
            const sourcePath = path.join(source, name);
            const targetPath = path.join(target, name);

            // Check if we should copy this file/directory
            if (shouldCopyFile && !shouldCopyFile(sourcePath, name, type)) {
                continue; // Skip this file/directory
            }

            if (type === vscode.FileType.Directory) {
                // Recursively copy subdirectory
                await Settings.copyDirectoryRecursive(sourcePath, targetPath, shouldCopyFile);
            } else {
                // Copy file
                const sourceFileUri = vscode.Uri.file(sourcePath);
                const targetFileUri = vscode.Uri.file(targetPath);
                const data = await vscode.workspace.fs.readFile(sourceFileUri);
                await vscode.workspace.fs.writeFile(targetFileUri, data);
            }
        }
    }

    static getPathJsSourceDir(): string {
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (extension) {
            if (vscode.workspace.getConfiguration('cabbage').get('logVerbose')) {
                Commands.getOutputChannel().appendLine('Cabbage: extension path: ' + extension.extensionPath);
            }
            // Construct the path to the src directory
            const returnPath = path.join(extension.extensionPath, 'src');
            // Replace backslashes with forward slashes
            const posixPath = returnPath.split(path.sep).join(path.posix.sep);
            return posixPath;
        }
        else {
            Commands.getOutputChannel().appendLine('Cabbage: Extension not found');
        }
        return ''; // Return an empty string if the extension is not found
    }

    /**
     * Ensures the Cabbage settings file has the current extension JS source path
     * in jsSourceDir. If the first entry is a stale path (e.g. from a previous
     * extension version), it is replaced with the current path. Any additional
     * custom widget directories are preserved. Returns true when the file was
     * repaired, so callers can restart the backend.
     */
    static async ensureExtensionJsSourcePath(): Promise<boolean> {
        let defPath = Settings.getPathJsSourceDir();
        if (!defPath) {
            // Extension lookup failed (e.g. dev/sideloaded builds with a
            // different publisher id) — fall back to scanning the known
            // VS Code-flavoured extensions directories.
            defPath = Settings.findBundledJsSourceDir();
        }
        if (!defPath) {
            Commands.getOutputChannel().appendLine(
                'Cabbage: Could not locate extension JS source directory; leaving jsSourceDir unchanged');
            return false;
        }

        try {
            const settings = await Settings.getCabbageSettings();
            if (typeof settings !== 'object' || settings === null) {
                return false;
            }
            // Very old settings files may lack currentConfig entirely — create
            // it rather than throwing into the catch below and leaving the
            // stale file in place.
            if (typeof (settings as any)['currentConfig'] !== 'object' || (settings as any)['currentConfig'] === null) {
                (settings as any)['currentConfig'] = {};
            }
            const current = (settings as any)['currentConfig']?.['jsSourceDir'];
            let dirs: string[] = [];
            if (Array.isArray(current)) {
                dirs = current as string[];
            } else if (typeof current === 'string' && current.length > 0) {
                dirs = [current as string];
            } else {
                dirs = [];
            }

            // Check if the current primary path is still the same extension src dir.
            // If it's a stale versioned path (different directory), replace it.
            const currentPrimary = dirs.length > 0 ? dirs[0] : '';
            if (currentPrimary !== defPath) {
                if (dirs.length > 0) {
                    dirs[0] = defPath;
                } else {
                    dirs.push(defPath);
                }
                dirs = [...new Set(dirs)];

                (settings as any)['currentConfig']['jsSourceDir'] = dirs;
                await Settings.setCabbageSettings(settings);
                Commands.getOutputChannel().appendLine(
                    `Cabbage: Updated jsSourceDir primary path to ${defPath}`);
                // A running backend may have loaded widget descriptors from the
                // stale location — restart it so the repair takes effect.
                try {
                    await vscode.commands.executeCommand('cabbage.restartBackend');
                } catch (cmdErr) {
                    console.warn('Cabbage: Failed to execute restartBackend command:', cmdErr);
                }
                return true;
            }
            return false;
        } catch (err) {
            console.error('Cabbage: Failed to ensure extension JS source path:', err);
            return false;
        }
    }

    /**
     * Fallback locator for the bundled extension `src/` directory, used when
     * the extension API lookup fails. Scans the well-known VS Code-flavoured
     * extensions directories for `cabbageaudio.vscabbage-*` installs (newest
     * first) and returns the first one that actually contains widget sources.
     * Returns '' when nothing suitable is found.
     */
    private static findBundledJsSourceDir(): string {
        const homeDir = os.homedir();
        const baseDirs = ['.vscode', '.vscode-insiders', '.cursor', '.vscode-oss'];
        for (const base of baseDirs) {
            let entries: string[];
            try {
                entries = fs.readdirSync(path.join(homeDir, base, 'extensions'));
            } catch {
                continue;
            }
            const matches = entries
                .filter((name) => name.startsWith('cabbageaudio.vscabbage-'))
                .sort()
                .reverse();
            for (const name of matches) {
                const srcDir = path.join(homeDir, base, 'extensions', name, 'src');
                try {
                    fs.accessSync(path.join(srcDir, 'cabbage', 'widgets'));
                } catch {
                    continue;
                }
                return srcDir.split(path.sep).join(path.posix.sep);
            }
        }
        return '';
    }

    static getCabbageBinaryPath(type: string): string {
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        const config = vscode.workspace.getConfiguration("cabbage");
        let binaryPath = config.get<string>("pathToCabbageBinary") || '';
        if (extension) {
            if (binaryPath === '') {
                binaryPath = path.join(extension.extensionPath, 'src', 'CabbageBinaries');
            }
            // Construct the path to the src directory
            switch (type) {
                case 'CabbageApp':
                    ////for windows CabbageApp_x64.exe
                    return path.join(binaryPath, os.platform() === 'win32' ? 'CabbageApp.exe' : 'CabbageApp');
                case 'CabbagePluginEffect':
                    return path.join(binaryPath, 'CabbagePluginEffect.vst3');
                case 'CabbagePluginSynth':
                    return path.join(binaryPath, 'CabbagePluginSynth.vst3');
                case 'CabbagePluginCLAPEffect':
                    return path.join(binaryPath, 'CabbagePluginEffect.clap');
                case 'CabbagePluginCLAPSynth':
                    return path.join(binaryPath, 'CabbagePluginSynth.clap');
                case 'CabbagePluginEffectARA':
                    return path.join(binaryPath, 'CabbagePluginEffectARA.vst3');
                case 'CabbagePluginSynthARA':
                    return path.join(binaryPath, 'CabbagePluginSynthARA.vst3');
                case 'CabbageAUv2Effect':
                    return path.join(binaryPath, 'CabbagePluginEffectAUv2.component');
                case 'CabbageAUv2Synth':
                    return path.join(binaryPath, 'CabbagePluginSynthAUv2.component');
                case 'CabbageAUv2MidiFx':
                    return path.join(binaryPath, 'CabbagePluginMidiFxAUv2.component');
                // case 'CabbageStandaloneApp':
                //     return path.join(binaryPath, 'CabbageStandaloneApp.app');
                default:
                    return '';
            }
        }
        return ''; // Return an empty string if the extension is not found
    }

    static getCabbageProBinaryPath(type: string): string {
        const config = vscode.workspace.getConfiguration("cabbage");
        const proBinaryPath = config.get<string>("pathToCabbageProBinary") || '';

        if (proBinaryPath === '') {
            return '';
        }

        switch (type) {
            case 'CabbageApp':
                const binaryName = os.platform() === 'win32' ? 'CabbageApp.exe' : 'CabbageApp';
                return path.join(proBinaryPath, 'CabbageServiceApp', binaryName);
            case 'CabbageProPluginEffect':
                return path.join(proBinaryPath, 'VST3', 'CabbagePluginEffect.vst3');
            case 'CabbageProPluginSynth':
                return path.join(proBinaryPath, 'VST3', 'CabbagePluginSynth.vst3');
            case 'CabbageProPluginCLAPEffect':
                return path.join(proBinaryPath, 'CLAP', 'CabbagePluginEffect.clap');
            case 'CabbageProPluginCLAPSynth':
                return path.join(proBinaryPath, 'CLAP', 'CabbagePluginSynth.clap');
            case 'CabbageProAUv2Effect':
                return path.join(proBinaryPath, 'AU', 'CabbagePluginEffectAUv2.component');
            case 'CabbageProAUv2Synth':
                return path.join(proBinaryPath, 'AU', 'CabbagePluginSynthAUv2.component');
            case 'CabbageProAUv2MidiFx':
                return path.join(proBinaryPath, 'AU', 'CabbagePluginMidiFxAUv2.component');
            case 'CabbageProCLI':
                const cliName = os.platform() === 'win32' ? 'cabbagepro-cli.exe' : 'cabbagepro-cli';
                return path.join(proBinaryPath, 'cli', cliName);
            default:
                return '';
        }
    }

    /**
     * Canonical location of the shared Cabbage settings file (used by the
     * CabbageApp backend, not VS Code itself). This must match the backend:
     * cabbage3/src/CabbageUtils.cpp File::getSettingsFile().
     * Windows uses %LOCALAPPDATA%\Cabbage\settings.json (CSIDL_LOCAL_APPDATA).
     */
    static getCabbageSettingsFilePath(): string {
        const homeDir = os.homedir();
        if (os.platform() === 'darwin') {
            return path.join(homeDir, 'Library', 'Application Support', 'Cabbage', 'settings.json');
        } else if (os.platform() === 'linux') {
            return path.join(homeDir, '.config', 'Cabbage', 'settings.json');
        }
        const localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
        return path.join(localAppData, 'Cabbage', 'settings.json');
    }

    /**
     * Pre-unification Windows location. Older extension versions wrote the
     * settings file here, which the backend never read. Kept for one-time
     * migration only — do not use for new code.
     */
    static getLegacyWindowsSettingsFilePath(): string {
        return path.join(os.homedir(), 'Local Settings', 'Application Data', 'Cabbage', 'settings.json');
    }

    /**
     * One-time migration of the legacy Windows settings file to the canonical
     * location. Runs before any read; a no-op unless the canonical file is
     * missing and a valid legacy file exists.
     */
    private static async migrateLegacyWindowsSettingsFileIfNeeded(canonicalPath: string): Promise<void> {
        if (os.platform() !== 'win32') {
            return;
        }
        try {
            try {
                await vscode.workspace.fs.stat(vscode.Uri.file(canonicalPath));
                return; // Canonical file already exists, nothing to do.
            } catch {
                // Canonical file missing — try to migrate the legacy one.
            }
            const legacyUri = vscode.Uri.file(Settings.getLegacyWindowsSettingsFilePath());
            const data = await vscode.workspace.fs.readFile(legacyUri);
            // Validate it's JSON before migrating.
            JSON.parse(new TextDecoder('utf-8').decode(data));
            await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(canonicalPath)));
            await vscode.workspace.fs.writeFile(vscode.Uri.file(canonicalPath), data);
            await vscode.workspace.fs.delete(legacyUri, { useTrash: false });
            Commands.getOutputChannel().appendLine(
                'Cabbage: Migrated settings file from legacy Windows location to ' + canonicalPath);
        } catch (err) {
            // Non-fatal: no legacy file, invalid JSON, or FS error — the
            // defaults path in getCabbageSettings() handles it.
            console.warn('Cabbage: Legacy settings migration skipped:', err);
        }
    }

    /**
     * Backs up a corrupt settings file before it is replaced with defaults so
     * nothing already present on disk is lost silently.
     */
    private static async backupCorruptedSettings(settingsPath: string, rawData: Uint8Array): Promise<void> {
        const now = new Date();
        const pad = (value: number) => String(value).padStart(2, '0');
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-`
            + `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        let backupPath = `${settingsPath}.broken-${stamp}`;
        for (let suffix = 1; suffix < 100; suffix++) {
            try {
                await vscode.workspace.fs.stat(vscode.Uri.file(backupPath));
                backupPath = `${settingsPath}.broken-${stamp}-${suffix}`;
            } catch {
                break;
            }
        }
        try {
            await vscode.workspace.fs.writeFile(vscode.Uri.file(backupPath), rawData);
            Commands.getOutputChannel().appendLine(
                `Cabbage: Backed up corrupt settings file to ${backupPath}`);
        } catch (backupError) {
            console.warn('Cabbage: Could not back up corrupt settings file:', backupError);
        }
    }

    static async getCabbageSettings(): Promise<CabbageSettings> {
        const settingsPath = Settings.getCabbageSettingsFilePath();
        await Settings.migrateLegacyWindowsSettingsFileIfNeeded(settingsPath);
        const fileUri = vscode.Uri.file(settingsPath);
        const defaultSettings = () => normalizeCabbageSettings(
            undefined,
            Settings.getPathJsSourceDir(),
        );

        try {
            // Try to read the settings file
            const fileData = await vscode.workspace.fs.readFile(fileUri);
            const fileContent = new TextDecoder('utf-8').decode(fileData);
            const parsed = parseCabbageSettingsJson(fileContent, Settings.getPathJsSourceDir());
            if (parsed.error) {
                // The backend can leave a truncated file if a write fails part
                // way through. Keep a copy, then replace it with valid defaults
                // so commands such as Pro export keep working.
                console.error('Cabbage: Settings file is corrupt:', parsed.error);
                await Settings.backupCorruptedSettings(settingsPath, fileData);
                try {
                    const repaired = new TextEncoder().encode(JSON.stringify(parsed.settings, null, 4));
                    await vscode.workspace.fs.writeFile(fileUri, repaired);
                } catch (repairError) {
                    console.error('Cabbage: Error repairing settings file:', repairError);
                }
                return parsed.settings;
            }
            return parsed.settings;
        } catch (error) {
            if (error instanceof Error && (error as any).code === 'FileNotFound') {

                // Ensure the directory structure exists
                const directoryUri = vscode.Uri.file(path.dirname(settingsPath));
                try {
                    await vscode.workspace.fs.createDirectory(directoryUri);
                } catch (dirError) {
                    console.error('Cabbage: Error creating settings directory:', dirError);
                }

                // Write default settings to the new file
                try {
                    const defaults = defaultSettings();
                    const fileContent = new TextEncoder().encode(JSON.stringify(defaults, null, 4));
                    await vscode.workspace.fs.writeFile(fileUri, fileContent);
                    return defaults;
                } catch (writeError) {
                    console.error('Cabbage: Error writing default settings to file:', writeError);
                }
            } else {
                console.error('Cabbage: Error reading file:', error);
            }
        }

        // Never return a bare object: callers expect the standard sections.
        return defaultSettings();
    }

    static async setCabbageSettings(newSettings: object) {
        // Get the path to the settings file
        const settingsPath = Settings.getCabbageSettingsFilePath();

        const fileUri = vscode.Uri.file(settingsPath);
        try {
            // Convert the JSON object to a string
            const fileContent = JSON.stringify(newSettings, null, 4); // Pretty print with 4-space indentation    
            // Encode the string to Uint8Array for writing
            const encodedContent = new TextEncoder().encode(fileContent);
            // Write the encoded string to the file, overwriting the existing contents
            await vscode.workspace.fs.writeFile(fileUri, encodedContent);
        } catch (error) {
            console.error('Cabbage: Error writing file:', error);
            vscode.window.showErrorMessage('Failed to update settings.');
        }
    }

    static async selectSamplingRate() {
        const config = vscode.workspace.getConfiguration('cabbage');
        // Retrieve the current settings from your configuration file
        let settings = await Settings.getCabbageSettings();
        const audioConfig = settings.currentConfig.audio;
        let currentDevice = audioConfig?.['outputDevice'];
        const audioOutputDevices = settings.systemAudioMidiIOListing?.audioOutputDevices || {};

        if (!currentDevice || !Object.prototype.hasOwnProperty.call(audioOutputDevices, currentDevice)) {
            vscode.window.showErrorMessage('The current device is not available. Please try another device.');
            return;
        }

        if (!Object.prototype.hasOwnProperty.call(audioOutputDevices[currentDevice] || {}, 'sampleRates')) {
            vscode.window.showErrorMessage('No sampling rates available for the current device. Please try another device.');
            return;
        }
        // Get the list of available sampling rates for the current device
        let samplingRates = audioOutputDevices[currentDevice]['sampleRates'];
        // Show available sample rates in a drop-down (QuickPick)
        const selectedRateStr = await vscode.window.showQuickPick(
            samplingRates.map((rate: { toString: () => any; }) => rate.toString()), // Convert to string for display
            { placeHolder: 'Select a sampling rate from the list' }
        );


        // If a valid sampling rate is selected, parse it to an integer and update the configuration
        if (selectedRateStr) {
            const selectedRate = Number(selectedRateStr); // Parse as a number
            if (!isNaN(selectedRate)) { // Ensure the selected rate is a valid number
                await config.update('audioSampleRate', selectedRate, vscode.ConfigurationTarget.Global);
                vscode.window.showInformationMessage(`Sampling rate updated to: ${selectedRate}`);
                settings.currentConfig.audio.sr = selectedRate;
                await Settings.setCabbageSettings(settings);
            } else {
                vscode.window.showErrorMessage('Invalid sampling rate selected.');
            }
        } else {
            vscode.window.showWarningMessage('No sampling rate selected.');
        }

    }


    static async selectBufferSize() {
        const config = vscode.workspace.getConfiguration('cabbage');
        // Retrieve the current settings from your configuration file
        let settings = await Settings.getCabbageSettings();
        // Get the list of available sampling rates for the current device
        let bufferSizes =
            [16, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 480, 512, 576, 640, 704, 768, 832, 896, 960, 1024,
                1088, 1152, 1216, 1280, 1344, 1408, 1472, 1536, 1600, 1664, 1728, 1792, 1856, 1920, 1984, 2048, 2112, 2176, 2240, 2304,
                2368, 2432, 2496, 2560, 2624, 2688, 2752, 2816, 2880, 2944, 3008, 3072, 3136, 3200, 3264, 3328, 3392, 3456, 3520, 3584,
                3648, 3712, 3776, 3840, 3904, 3968, 4032, 4096
            ];

        // Show available sample rates in a drop-down (QuickPick)
        const selectedBufferSize = await vscode.window.showQuickPick(
            bufferSizes.map((rate: { toString: () => any; }) => rate.toString()), // Convert to string for display
            { placeHolder: 'Select a buffer size from the list' }
        );

        // If a valid sampling rate is selected, update the configuration
        if (selectedBufferSize) {
            await config.update('audioBufferSize', selectedBufferSize, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(`Buffer size updated to: ${selectedBufferSize}`);
            settings.currentConfig.audio.bufferSize = parseInt(selectedBufferSize);
            await Settings.setCabbageSettings(settings);
        } else {
            vscode.window.showWarningMessage('No buffer size selected.');
        }
    }

    static async selectAudioDriver() {
        const config = vscode.workspace.getConfiguration('cabbage');
        let settings = await Settings.getCabbageSettings();

        if (os.platform() === 'win32') {
            const drivers = settings.systemAudioMidiIOListing?.audioDrivers;
            if (!Array.isArray(drivers)) {
                vscode.window.showWarningMessage('No audio drivers available.');
                return;
            }

            const selectedDriver = await vscode.window.showQuickPick(
                drivers, // Directly pass the array as it's already a list of strings
                { placeHolder: `Select an audio driver` }
            );

            if (selectedDriver) {
                const selectedIndex = drivers.indexOf(selectedDriver);

                await config.update(`audioDriver`, selectedIndex, vscode.ConfigurationTarget.Global);
                vscode.window.showInformationMessage(`Selected driver index: ${selectedIndex}`);

                settings.currentConfig.audio.driver = selectedIndex;
                await Settings.setCabbageSettings(settings);
            } else {
                vscode.window.showWarningMessage(`No driver selected.`);
            }
        } else {
            vscode.window.showWarningMessage('Audio drivers can only be selected on Windows.');
        }
    }



    static async selectAudioDevice(type: 'input' | 'output') {
        const config = vscode.workspace.getConfiguration('cabbage');
        let settings = await Settings.getCabbageSettings();

        // Get the list of available devices based on the type (input or output)
        const listing = settings.systemAudioMidiIOListing || ({} as any);
        const devices = Object.keys(type === 'output'
            ? (listing.audioOutputDevices || {})
            : (listing.audioInputDevices || {}));

        // Show available devices in a drop-down (QuickPick)
        const selectedDevice = await vscode.window.showQuickPick(
            devices.map(device => device.toString()), // Convert to string for display
            { placeHolder: `Select an audio ${type} device` }
        );

        // If a valid device is selected, update the configuration and save settings
        if (selectedDevice) {
            await config.update(`audio${type.charAt(0).toUpperCase() + type.slice(1)}Device`, selectedDevice, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(`Selected ${type} device: ${selectedDevice}`);
            settings.currentConfig.audio[`${type}Device`] = selectedDevice;
            await Settings.setCabbageSettings(settings);
        } else {
            vscode.window.showWarningMessage(`No ${type} device selected.`);
        }
    }

    static async updatePath(event: vscode.ConfigurationChangeEvent) {
        let settings = await Settings.getCabbageSettings();
        const config = vscode.workspace.getConfiguration('cabbage');

        // OS-specific JS source path settings
        // ------------------------------------
        // We maintain separate pathToJsSource{Windows,macOS,Linux} VS Code settings
        // so that users who enable VS Code Settings Sync don't end up with
        // cross-platform path mismatches (e.g. a Windows path synced to macOS).
        // Each OS gets its own setting; only the one matching the current platform
        // is read and synced into the shared Cabbage settings file (jsSourceDir).

        // Check if any of the OS-specific configurations have changed.
        if (
            event.affectsConfiguration('cabbage.pathToJsSourceWindows') ||
            event.affectsConfiguration('cabbage.pathToJsSourceMacOS') ||
            event.affectsConfiguration('cabbage.pathToJsSourceLinux')
        ) {
            let newPath = '';

            // Use os.platform() to determine the current OS and get the corresponding config.
            switch (os.platform()) {
                case 'win32':
                    newPath = config.get('pathToJsSourceWindows', '');
                    break;
                case 'darwin':
                    newPath = config.get('pathToJsSourceMacOS', '');
                    break;
                case 'linux':
                    newPath = config.get('pathToJsSourceLinux', '');
                    break;
                default:
                    vscode.window.showWarningMessage(`Unsupported platform: ${os.platform()}`);
                    return;
            }

            if (!newPath) return;

            // Normalise existing jsSourceDir into an array
            let dirs: string[] = getJsSourceDirs(settings);

            // Replace the primary source dir (first entry) with the new path.
            // Any additional custom widget directories are preserved.
            if (dirs.length > 0) {
                dirs[0] = newPath;
            } else {
                dirs.push(newPath);
            }

            dirs = [...new Set(dirs)];

            settings.currentConfig.jsSourceDir = dirs;
            await Settings.setCabbageSettings(settings);
        }

        // If the user changed or reset the list of custom widget directories in
        // VS Code settings, update our external Cabbage settings file so the
        // backend (and extension) stay in sync. This handles the case where the
        // user resets the VS Code setting (removing their custom paths) and
        // expects those locations to be removed from the Cabbage settings file
        // as well.
        if (event.affectsConfiguration('cabbage.customWidgetDirectories')) {
            try {
                // Read the VS Code setting (may be undefined/null if reset)
                const customDirs = config.get<string[]>('customWidgetDirectories') || [];

                const defPath = Settings.getPathJsSourceDir();

                // Normalize existing jsSourceDir into an array
                const dirs: string[] = getJsSourceDirs(settings);

                // Determine the primary source dir: keep the current first entry
                // if it exists, otherwise use the default extension path.
                const primary = dirs.length > 0 ? dirs[0] : defPath;

                // Rebuild: primary first, then all custom dirs (no duplicates)
                const newDirs: string[] = [];
                if (primary && !newDirs.includes(primary)) newDirs.push(primary);
                for (const d of customDirs) {
                    if (d && !newDirs.includes(d)) newDirs.push(d);
                }

                // If the VS Code setting was reset to empty, this will result in
                // only the default path being kept. Persist the new settings.
                settings.currentConfig.jsSourceDir = newDirs;
                await Settings.setCabbageSettings(settings);

                // Trigger a backend rescan so the change takes effect immediately
                // (restartBackend command is already used elsewhere in the
                // extension).
                try {
                    await vscode.commands.executeCommand('cabbage.restartBackend');
                } catch (cmdErr) {
                    // Non-fatal; command might not be registered at the moment.
                    console.warn('Cabbage: Failed to execute restartBackend command:', cmdErr);
                }
            } catch (err) {
                console.error('Cabbage: Error syncing customWidgetDirectories to settings file:', err);
            }
        }

        // Selecting a different widget kit changes which classes back the
        // built-in widget types in the webview. This does not require a
        // CabbageApp restart (and restarting here can race with process
        // termination). Push the new registry and ask the user to reload.
        if (event.affectsConfiguration('cabbage.widgetKit')) {
            try {
                await Commands.pushCustomWidgetInfo();
                if (Commands.getPanel()) {
                    vscode.window.showInformationMessage('Cabbage: Widget kit changed. Reload the instrument to apply it.');
                }
            } catch (err) {
                console.warn('Cabbage: Failed to apply widget kit change:', err);
            }
        }
    }

    /**
     * Normalizes a folder to the root custom widget folder (the folder that
     * should contain `cabbage/`). Idempotent: selecting the `cabbage` dir
     * itself, its `widgets` subdir, or an already-configured root all
     * resolve to the same root instead of nesting `cabbage/cabbage`.
     * Kept local (mirrors ExtensionUtils) to avoid a Settings↔ExtensionUtils
     * import cycle.
     */
    static normalizeCustomWidgetRoot(selected: string): string {
        if (!selected || typeof selected !== 'string') { return ''; }
        let expanded = selected.trim();
        if (expanded.startsWith('~')) {
            expanded = path.join(os.homedir(), expanded.slice(1));
        }
        expanded = path.normalize(expanded);
        const existsDir = (p: string) => {
            try { return fs.statSync(p).isDirectory(); } catch { return false; }
        };
        if (/cabbage[\\/]widgets$/.test(expanded)) {
            return path.normalize(path.dirname(path.dirname(expanded)));
        }
        const base = path.basename(expanded);
        if (base === 'widgets') {
            const parent = path.dirname(expanded);
            if (path.basename(parent) === 'cabbage') {
                return path.normalize(path.dirname(parent));
            }
            return path.normalize(parent);
        }
        if (base === 'cabbage') {
            const hasNestedCabbage = existsDir(path.join(expanded, 'cabbage'));
            const hasWidgets = existsDir(path.join(expanded, 'widgets'));
            if (hasNestedCabbage || !hasWidgets) {
                return path.normalize(expanded);
            }
            return path.normalize(path.dirname(expanded));
        }
        return path.normalize(expanded);
    }

    /**
     * Prompts the user to select a custom widget directory and stores it alongside
     * the default JS source directory. The selected directory will be appended to
     * currentConfig.jsSourceDir (an array). Duplicate paths are ignored.
     */
    static async selectCustomWidgetDirectory() {
        let settings = await Settings.getCabbageSettings();

        const jsSourceDirs = settings?.['currentConfig']?.['jsSourceDir'];
        const currentDir = Array.isArray(jsSourceDirs) && jsSourceDirs.length > 0
            ? jsSourceDirs[0]
            : (typeof jsSourceDirs === 'string' ? jsSourceDirs : '');
        const defaultUri = currentDir ? vscode.Uri.file(currentDir) : undefined;

        const selectedPath = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select custom widget directory',
            defaultUri
        });

        if (!selectedPath || selectedPath.length === 0) {
            return;
        }

        const pickedPath = selectedPath[0].fsPath;
        // Normalize the picked folder to the root custom folder so
        // re-selecting `.../cabbage` or `.../cabbage/widgets` doesn't nest
        // `cabbage/cabbage` on repeat runs.
        const folderPath = Settings.normalizeCustomWidgetRoot(pickedPath);
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (!extension) {
            vscode.window.showErrorMessage('Cabbage: Extension not found.');
            return;
        }

        // Copy the cabbage folder structure to the custom widget directory
        const sourceCabbageDir = path.join(extension.extensionPath, 'src', 'cabbage');
        const targetCabbageDir = path.join(folderPath, 'cabbage');

        // List of built-in widget files to exclude from copying
        const builtInWidgetFiles = [
            'button.js', 'checkBox.js', 'comboBox.js', 'csoundOutput.js',
            'fileButton.js', 'form.js', 'genTable.js', 'groupBox.js',
            'horizontalRangeSlider.js', 'horizontalSlider.js', 'image.js',
            'infoButton.js', 'keyboard.js', 'label.js', 'listBox.js',
            'numberSlider.js', 'optionButton.js', 'rotarySlider.js',
            'textEditor.js', 'verticalSlider.js', 'xyPad.js'
        ];

        try {
            // Copy the entire cabbage directory recursively, excluding internal widget files
            await Settings.copyDirectoryRecursive(sourceCabbageDir, targetCabbageDir, (sourcePath, name, type) => {
                const relativeSource = path.relative(sourceCabbageDir, sourcePath).split(path.sep).join('/');

                // Framework demo/web-component files are not needed in a custom
                // widget folder (and discovery ignores them).
                if (relativeSource === 'widgets/htmlElements' || relativeSource.startsWith('widgets/htmlElements/')) {
                    return false;
                }
                if (relativeSource === 'widgets/test.html') {
                    return false;
                }
                // Bundled widget kits stay with the extension; users can add
                // their own kits under <customRoot>/cabbage/widgets/kits.
                if (relativeSource === 'widgets/kits' || relativeSource.startsWith('widgets/kits/')) {
                    return false;
                }

                // If this is a file in the widgets directory, check if it's a built-in widget
                if (type === vscode.FileType.File && sourcePath.includes(path.join('cabbage', 'widgets'))) {
                    // Skip built-in widget files
                    if (builtInWidgetFiles.includes(name)) {
                        Commands.getOutputChannel().appendLine(`Cabbage: Skipping internal widget file: ${name}`);
                        return false; // Don't copy this file
                    }

                    // Also skip any existing files in the widgets folder to preserve custom widgets
                    // (except CustomWidgetTemplate.js which should be updated)
                    if (name !== 'CustomWidgetTemplate.js') {
                        const targetFilePath = sourcePath.replace(sourceCabbageDir, targetCabbageDir);
                        try {
                            // Check if file exists to preserve custom widgets
                            if (fs.existsSync(targetFilePath)) {
                                Commands.getOutputChannel().appendLine(`Cabbage: Preserving existing custom widget: ${name}`);
                                return false; // Don't overwrite existing custom widget
                            }
                        } catch (err) {
                            // File doesn't exist, proceed with copy
                        }
                    }
                }
                return true; // Copy everything else (and overwrite infrastructure files)
            });
            Commands.getOutputChannel().appendLine(`Cabbage: Copied cabbage folder structure to ${targetCabbageDir} (excluding internal widget files)`);

            // Older versions copied framework-only files into custom folders.
            // Remove them so they don't linger alongside the user's widgets.
            if (path.resolve(targetCabbageDir) !== path.resolve(sourceCabbageDir)) {
                const stalePaths = [
                    path.join(targetCabbageDir, 'widgets', 'htmlElements'),
                    path.join(targetCabbageDir, 'widgets', 'test.html'),
                ];
                for (const stalePath of stalePaths) {
                    try {
                        if (fs.existsSync(stalePath)) {
                            fs.rmSync(stalePath, { recursive: true, force: true });
                            Commands.getOutputChannel().appendLine(`Cabbage: Removed stale framework path: ${stalePath}`);
                        }
                    } catch (err) {
                        Commands.getOutputChannel().appendLine(`Cabbage: Could not remove ${stalePath}: ${String(err)}`);
                    }
                }
            }

            // Give user kits a conventional home: <customRoot>/cabbage/widgets/kits
            try {
                const userKitsDir = path.join(targetCabbageDir, 'widgets', 'kits');
                await vscode.workspace.fs.createDirectory(vscode.Uri.file(userKitsDir));
            } catch (err) {
                // Non-fatal; the folder is optional.
            }
        } catch (err) {
            console.error('Cabbage: Failed to copy cabbage folder', err);
            vscode.window.showErrorMessage(`Cabbage: Failed to copy cabbage folder: ${String(err)}`);
            return;
        }

        // Normalise into array and append custom folder if not present
        // (normalized comparison so `~/x` vs `/Users/.../x` and trailing
        // slashes don't create duplicates).
        const normKey = (p: string) => {
            let n = p.trim();
            if (n.startsWith('~')) { n = path.join(os.homedir(), n.slice(1)); }
            n = path.normalize(n).replace(/[/\\]+$/, '');
            return (process.platform === 'win32' || process.platform === 'darwin') ? n.toLowerCase() : n;
        };
        let dirs: string[] = getJsSourceDirs(settings);

        // Migrate any legacy entries that point inside the structure
        // (e.g. `.../cabbage`) up to the normalized root.
        dirs = dirs.map(d => {
            const n = Settings.normalizeCustomWidgetRoot(d);
            return n || d;
        });

        // Append custom folder if not already present
        if (!dirs.some(d => normKey(d) === normKey(folderPath))) {
            dirs.push(folderPath);
        }
        // Deduplicate (keep first occurrence)
        dirs = dirs.filter((d, i) => dirs.findIndex(o => normKey(o) === normKey(d)) === i);

        settings.currentConfig.jsSourceDir = dirs;
        await Settings.setCabbageSettings(settings);

        // Also update VS Code settings for visibility
        const defPath = Settings.getPathJsSourceDir();
        const customDirs = dirs.filter(d => normKey(d) !== normKey(defPath));
        const config = vscode.workspace.getConfiguration('cabbage');
        await config.update('customWidgetDirectories', customDirs, vscode.ConfigurationTarget.Global);

        // Trigger a rescan by sending backend restart command if there's an active panel
        // This ensures the new custom widget directory is picked up immediately
        await vscode.commands.executeCommand('cabbage.restartBackend');

        vscode.window.showInformationMessage(`Cabbage: Custom widget directory set to ${folderPath}\nCabbage folder structure copied successfully.`);
    }

    /**
     * Creates a new custom widget from the template, prompting the user to choose the save location.
     * The custom widgets directory is used as the default location.
     * Fails with an error if no custom directory is configured.
     */
    static async createNewCustomWidget() {
        const extension = vscode.extensions.getExtension('cabbageaudio.vscabbage');
        if (!extension) {
            vscode.window.showErrorMessage('Cabbage: Extension not found.');
            return;
        }

        // Resolve template path
        const templatePath = path.join(extension.extensionPath, 'src', 'cabbage', 'widgets', 'CustomWidgetTemplate.js');

        // Load settings and extract js source directories
        const settings = await Settings.getCabbageSettings();
        const defPath = Settings.getPathJsSourceDir();
        const dirs: string[] = getJsSourceDirs(settings);

        // Custom directories are those not equal to the default extension src path
        // (normalized: legacy entries pointing inside the structure collapse
        // to the same root).
        const normKey = (p: string) => {
            let n = (p || '').trim();
            if (n.startsWith('~')) { n = path.join(os.homedir(), n.slice(1)); }
            n = path.normalize(n).replace(/[/\\]+$/, '');
            return (process.platform === 'win32' || process.platform === 'darwin') ? n.toLowerCase() : n;
        };
        const customDirs = dirs
            .map(d => Settings.normalizeCustomWidgetRoot(d) || d)
            .filter((d, i, arr) => normKey(d) !== normKey(defPath) && arr.findIndex(o => normKey(o) === normKey(d)) === i);
        if (customDirs.length === 0) {
            vscode.window.showErrorMessage('Cabbage: No custom widget directory configured. Use "Cabbage: Set Custom Widget Directory" first.');
            return;
        }

        // If multiple, ask user to choose the default directory
        let defaultDir = customDirs[0];
        if (customDirs.length > 1) {
            const picked = await vscode.window.showQuickPick(customDirs, { placeHolder: 'Select the default directory for the new widget' });
            if (!picked) return;
            defaultDir = picked;
        }

        // Default to the widgets subdirectory
        const defaultWidgetsDir = path.join(defaultDir, 'cabbage', 'widgets');
        const defaultUri = vscode.Uri.file(defaultWidgetsDir);

        // Prompt user to choose save location
        const saveUri = await vscode.window.showSaveDialog({
            defaultUri: defaultUri,
            filters: {
                'JavaScript files': ['js']
            },
            saveLabel: 'Create Custom Widget'
        });

        if (!saveUri) {
            return; // User cancelled
        }

        // List of built-in widget types to prevent conflicts
        const builtInWidgets = [
            'rotarySlider', 'horizontalSlider', 'horizontalRangeSlider', 'verticalSlider', 'numberSlider',
            'keyboard', 'form', 'button', 'fileButton', 'infoButton', 'optionButton',
            'genTable', 'label', 'image', 'listBox', 'comboBox', 'groupBox', 'checkBox',
            'csoundOutput', 'textEditor', 'xyPad'
        ];


        // Extract class name from filename (remove .js extension)
        const fileName = path.basename(saveUri.fsPath, '.js');

        // Validate that the filename is a valid JavaScript class name
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(fileName)) {
            vscode.window.showErrorMessage('Cabbage: Filename must be a valid JavaScript class name (e.g., MyWidget, TestButton)');
            return;
        }

        // Check if the camelCase version conflicts with built-in widgets
        const widgetType = fileName.charAt(0).toLowerCase() + fileName.slice(1);
        if (builtInWidgets.includes(widgetType)) {
            vscode.window.showErrorMessage(`Cabbage: Widget type "${widgetType}" conflicts with a built-in widget. Please choose a different filename.`);
            return;
        }

        const widgetName = fileName;

        try {
            // Read template
            const templateUri = vscode.Uri.file(templatePath);
            const data = await vscode.workspace.fs.readFile(templateUri);
            let content = Buffer.from(data).toString('utf8');

            // Convert widget name to camelCase for the type identifier
            const widgetType = widgetName.charAt(0).toLowerCase() + widgetName.slice(1);

            // Replace class name
            content = content.replace(/export class\s+CustomWidgetTemplate\b/, `export class ${widgetName}`);

            // Replace widget type identifier in the props (e.g., "type": "customWidget" -> "type": "testButton")
            content = content.replace(/"type":\s*"customWidget"/g, `"type": "${widgetType}"`);

            // Replace channel id (e.g., "id": "customWidget" -> "id": "testButton")
            content = content.replace(/"id":\s*"customWidget"/g, `"id": "${widgetType}"`);

            // Check if file exists and ask for overwrite
            try {
                await vscode.workspace.fs.stat(saveUri);
                const overwrite = await vscode.window.showQuickPick(['Overwrite', 'Cancel'], { placeHolder: `${path.basename(saveUri.fsPath)} already exists. Overwrite?` });
                if (overwrite !== 'Overwrite') return;
            } catch { /* file does not exist, continue */ }

            // Write file
            await vscode.workspace.fs.writeFile(saveUri, new TextEncoder().encode(content));

            // Open the new file in editor
            const doc = await vscode.workspace.openTextDocument(saveUri);
            await vscode.window.showTextDocument(doc);

            // Trigger a rescan so the new widget appears in the context menu immediately
            await vscode.commands.executeCommand('cabbage.restartBackend');

            vscode.window.showInformationMessage(`Cabbage: Created custom widget ${widgetName} at ${saveUri.fsPath}`);
        } catch (err) {
            console.error('Cabbage: Failed to create custom widget', err);
            vscode.window.showErrorMessage(`Cabbage: Failed to create custom widget: ${String(err)}`);
        }
    }

    static async selectCabbageJavascriptSourcePath() {
        let settings = await Settings.getCabbageSettings();

        const jsSourceDirs = settings?.['currentConfig']?.['jsSourceDir'];
        const currentDir = Array.isArray(jsSourceDirs) && jsSourceDirs.length > 0
            ? jsSourceDirs[0]
            : (typeof jsSourceDirs === 'string' ? jsSourceDirs : '');
        const defaultUri = currentDir ? vscode.Uri.file(currentDir) : undefined;

        const selectedPath = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Cabbage JavaScript path',
            defaultUri
        });

        if (selectedPath && selectedPath.length > 0) {
            const fsPath = selectedPath[0].fsPath;

            // Normalise existing jsSourceDir into an array
            let dirs: string[] = getJsSourceDirs(settings);

            // Replace the primary source dir (first entry) with the selected path.
            // Any additional custom widget directories are preserved.
            if (dirs.length > 0) {
                dirs[0] = fsPath;
            } else {
                dirs.push(fsPath);
            }

            // Remove duplicates (in case selected path was already in the list)
            dirs = [...new Set(dirs)];

            settings.currentConfig.jsSourceDir = dirs;
            await Settings.setCabbageSettings(settings);

            // Trigger a backend rescan
            try {
                await vscode.commands.executeCommand('cabbage.restartBackend');
            } catch (cmdErr) {
                console.warn('Cabbage: Failed to execute restartBackend command:', cmdErr);
            }

            vscode.window.showInformationMessage(`Cabbage: JavaScript source path set to ${fsPath}`);
        }
    }

    static async resetSettingsFile() {
        const settingsPath = Settings.getCabbageSettingsFilePath();
        const fileUri = vscode.Uri.file(settingsPath);
        const userResponse = await vscode.window.showWarningMessage(
            'Are you sure you want to reset the CabbageApp (not vscode) settings file? A new default file will be created in its place.',
            { modal: true },
            'Yes', 'No'
        );

        if (userResponse === 'Yes') {
            try {
                await vscode.workspace.fs.delete(fileUri, { useTrash: false });
                vscode.window.showInformationMessage('Settings file has been reset.');
            } catch (error) {
                console.error('Cabbage: Error deleting settings file:', error);
                vscode.window.showErrorMessage('Failed to reset settings file.');
            }
        } else {
            vscode.window.showInformationMessage('Reset action cancelled.');
        }
    }

    static async selectCabbageBinaryPath() {
        // Load the configuration for the correct section and key
        const config = vscode.workspace.getConfiguration('cabbage');
        const currentPath = config.get<string>('pathToCabbageBinary', '');
        const defaultUri = currentPath ? vscode.Uri.file(currentPath) : undefined;

        const cabbagePath = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Cabbage binary path',
            defaultUri
        });

        if (cabbagePath && cabbagePath.length > 0) {
            // Use the correct key name that matches your package.json configuration
            await config.update('pathToCabbageBinary', cabbagePath[0].fsPath, vscode.ConfigurationTarget.Global);
        }
    }

    /**
     * Sync the Pro context keys used by package.json `enablement` and `when`
     * clauses with the current settings. VS Code does not expose configuration
     * values as context keys automatically, so both keys must be set here.
     */
    static async updateProContext(): Promise<void> {
        const config = vscode.workspace.getConfiguration('cabbage');
        const proBinaryPath = (config.get<string>('pathToCabbageProBinary') || '').trim();
        const proPluginsEnabled = config.get<boolean>('proPluginsEnabled', true);

        await vscode.commands.executeCommand('setContext', 'cabbage.proEnabled', proBinaryPath !== '');
        await vscode.commands.executeCommand('setContext', 'cabbage.proPluginsEnabled', proPluginsEnabled);
    }

    static async setupCabbageProBinaries() {
        const config = vscode.workspace.getConfiguration('cabbage');
        const currentPath = config.get<string>('pathToCabbageProBinary', '');
        const defaultUri = currentPath ? vscode.Uri.file(currentPath) : undefined;

        const proBinaryPath = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select CabbagePro binaries folder (containing VST3, AU, and cli folders)',
            defaultUri
        });

        if (proBinaryPath && proBinaryPath.length > 0) {
            const selectedPath = proBinaryPath[0].fsPath;

            // Verify the folder contains expected pro binaries
            const fs = require('fs');
            const path = require('path');
            const cliPath = path.join(selectedPath, 'cli');

            if (!fs.existsSync(cliPath)) {
                vscode.window.showErrorMessage('Selected folder does not appear to contain CabbagePro binaries. Expected cli/ subfolder.');
                return;
            }

            await config.update('pathToCabbageProBinary', selectedPath, vscode.ConfigurationTarget.Global);

            // Set context to enable pro commands
            await Settings.updateProContext();

            vscode.window.showInformationMessage('CabbagePro binaries configured successfully! Pro export commands are now available.');
        }
    }

    static async selectCsoundIncludeDir() {
        // Load the configuration for the correct section and key
        const config = vscode.workspace.getConfiguration('cabbage');
        const currentPath = config.get<string>('pathToCsoundIncludeDir', '');
        const defaultUri = currentPath ? vscode.Uri.file(currentPath) : undefined;

        const cabbagePath = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Csound include directory (for Daisy)',
            defaultUri
        });

        if (cabbagePath && cabbagePath.length > 0) {
            // Use the correct key name that matches your package.json configuration
            await config.update('pathToCsoundIncludeDir', cabbagePath[0].fsPath, vscode.ConfigurationTarget.Global);
        }
    }

    static async selectCsoundLibraryDir() {
        // Load the configuration for the correct section and key
        const config = vscode.workspace.getConfiguration('cabbage');
        const currentPath = config.get<string>('pathToCsoundLibraryDir', '');
        const defaultUri = currentPath ? vscode.Uri.file(currentPath) : undefined;

        const cabbagePath = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Csound library directory (for Daisy)',
            defaultUri
        });

        if (cabbagePath && cabbagePath.length > 0) {
            // Use the correct key name that matches your package.json configuration
            await config.update('pathToCsoundLibraryDir', cabbagePath[0].fsPath, vscode.ConfigurationTarget.Global);
        }
    }

    static async selectMidiDevice(type: 'input' | 'output') {
        const config = vscode.workspace.getConfiguration('cabbage');
        let settings = await Settings.getCabbageSettings();

        // Check if the type is valid
        if (type !== 'input' && type !== 'output') {
            vscode.window.showErrorMessage('Invalid MIDI device type. Must be "input" or "output".');
            return;
        }

        // Get the list of available MIDI devices based on the type
        const listing = settings.systemAudioMidiIOListing || ({} as any);
        const midiDevices = Object.keys(type === 'output'
            ? (listing.midiOutputDevices || {})
            : (listing.midiInputDevices || {}));

        // Check if there are any MIDI devices available
        if (midiDevices.length === 0) {
            vscode.window.showWarningMessage(`No MIDI ${type} devices available.`);
            return;
        }

        // Show available MIDI devices in a drop-down (QuickPick)
        const selectedMidiDevice = await vscode.window.showQuickPick(
            midiDevices.map(device => device.toString()), // Convert to string for display
            { placeHolder: `Select a MIDI ${type} device` }
        );

        // If a valid MIDI device is selected, update the configuration and save settings
        if (selectedMidiDevice) {
            await config.update(`midi${type.charAt(0).toUpperCase() + type.slice(1)}Device`, selectedMidiDevice, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(`Selected MIDI ${type} device: ${selectedMidiDevice}`);
            settings.currentConfig.midi[`${type}Device`] = selectedMidiDevice;
            await Settings.setCabbageSettings(settings);
        } else {
            vscode.window.showWarningMessage(`No MIDI ${type} device selected.`);
        }
    }


}