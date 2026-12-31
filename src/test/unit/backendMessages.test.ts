// Unit tests for CabbageApp stdout JSON message routing.
// Run with: npm run test:unit (plain mocha, no VS Code instance needed).
import assert from 'assert';
import {
    BackendMessagePanel,
    dispatchBackendJsonMessage,
} from '../../utils/backendMessages';

interface FakePanel extends BackendMessagePanel {
    posted: any[];
    disposed: boolean;
}

function makePanel(): FakePanel {
    const panel: FakePanel = {
        posted: [],
        disposed: false,
        webview: {
            postMessage(message: any) {
                panel.posted.push(message);
                return Promise.resolve(true);
            },
        },
        dispose() {
            panel.disposed = true;
        },
    };
    return panel;
}

describe('dispatchBackendJsonMessage', () => {
    it('forwards a commandless cabbageSendMessage payload unchanged', () => {
        const panel = makePanel();
        const payload = { probe: 1 };

        dispatchBackendJsonMessage(payload, { panel, currentCsdPath: '/tmp/test.csd' });

        assert.strictEqual(panel.posted.length, 1);
        assert.strictEqual(panel.posted[0], payload);
        assert.strictEqual(panel.disposed, false);
    });

    it('forwards an unknown command unchanged', () => {
        const panel = makePanel();
        const payload = { command: 'customAppMessage', value: 42 };

        dispatchBackendJsonMessage(payload, { panel });

        assert.deepStrictEqual(panel.posted, [payload]);
    });

    it('handles widgetUpdate once with the current CSD path', () => {
        const panel = makePanel();

        dispatchBackendJsonMessage(
            { command: 'widgetUpdate', id: 'gain', value: 0.5 },
            { panel, currentCsdPath: '/tmp/test.csd' },
        );

        assert.deepStrictEqual(panel.posted, [{
            command: 'widgetUpdate',
            id: 'gain',
            value: 0.5,
            currentCsdPath: '/tmp/test.csd',
        }]);
    });

    it('preserves the existing handled commands without forwarding duplicates', () => {
        const panel = makePanel();

        dispatchBackendJsonMessage(
            { command: 'vuMeter', levels: [0.1, 0.2], rms: [0.3, 0.4] },
            { panel },
        );
        dispatchBackendJsonMessage(
            { command: 'csoundOutputUpdate', text: 'hello' },
            { panel },
        );
        dispatchBackendJsonMessage({ command: 'backendReady' }, { panel });

        assert.deepStrictEqual(panel.posted, [
            { command: 'vuMeter', levels: [0.1, 0.2], rms: [0.3, 0.4] },
            { command: 'csoundOutputUpdate', text: 'hello' },
            { command: 'backendReady' },
        ]);
    });

    it('disposes the panel for failedToCompile without posting the raw message', () => {
        const panel = makePanel();

        dispatchBackendJsonMessage({ command: 'failedToCompile' }, { panel });

        assert.deepStrictEqual(panel.posted, []);
        assert.strictEqual(panel.disposed, true);
    });

    it('ignores malformed or non-object payloads safely', () => {
        const panel = makePanel();

        for (const payload of [null, undefined, 42, 'hello', []]) {
            dispatchBackendJsonMessage(payload, { panel });
        }

        assert.deepStrictEqual(panel.posted, []);
    });
});
