// Routing for newline-delimited JSON messages emitted by CabbageApp on stdout.
// Kept independent of the VS Code API so the forwarding contract can be unit
// tested without launching the extension host.

export interface BackendMessagePanel {
    webview: {
        postMessage(message: any): unknown;
    };
    dispose(): void;
}

export interface BackendMessageOptions {
    panel: BackendMessagePanel | undefined;
    currentCsdPath?: string;
}

export function dispatchBackendJsonMessage(msg: unknown, options: BackendMessageOptions): void {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        return;
    }

    const message = msg as Record<string, any>;
    const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(message, key);
    const { panel, currentCsdPath } = options;
    let handled = false;

    if (hasOwn('command')) {
        switch (message['command']) {
            case 'widgetUpdate':
                handled = true;
                if (panel) {
                    if (hasOwn('widgetJson')) {
                        const id = message['id'];
                        try {
                            JSON.parse(message['widgetJson']);
                        } catch (e) {
                            console.error('Extension: Failed to parse widgetJson:', e);
                        }

                        panel.webview.postMessage({
                            command: 'widgetUpdate',
                            id: id,
                            widgetJson: message['widgetJson'],
                            currentCsdPath: currentCsdPath,
                        });
                    } else if (hasOwn('value')) {
                        panel.webview.postMessage({
                            command: 'widgetUpdate',
                            id: message['id'],
                            value: message['value'],
                            currentCsdPath: currentCsdPath,
                        });
                    }
                }
                break;
            case 'failedToCompile':
                handled = true;
                if (panel) {
                    panel.dispose();
                }
                break;
            case 'vuMeter':
                handled = true;
                if (panel) {
                    panel.webview.postMessage({
                        command: 'vuMeter',
                        levels: message['levels'],
                        rms: message['rms'],
                    });
                }
                break;
            case 'csoundOutputUpdate':
                handled = true;
                // Csound console output (printf, opcode messages, ...):
                // always forward to the webview so the csoundOutput widget
                // shows it, independent of logVerbose.
                if (panel) {
                    panel.webview.postMessage({
                        command: 'csoundOutputUpdate',
                        text: message['text'],
                    });
                }
                break;
            case 'backendReady':
                handled = true;
                // Backend proves audio is flowing (or that no audio device
                // exists): lift the webview's gated overlay.
                if (panel) {
                    panel.webview.postMessage({
                        command: 'backendReady',
                    });
                }
                break;
        }
    }

    // Forward arbitrary backend messages (including commandless
    // cabbageSendMessage payloads and recording status replies) to the
    // webview unchanged.
    if (!handled && panel) {
        panel.webview.postMessage(msg);
    }
}
