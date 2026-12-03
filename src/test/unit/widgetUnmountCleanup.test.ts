// Tests for the one-shot unmount() cleanup hook on widgets that register
// resources outside their own DOM subtree.
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

function trackDocumentListeners() {
    const added: string[] = [];
    const removed: string[] = [];
    const originalAdd = document.addEventListener;
    const originalRemove = document.removeEventListener;

    (document as any).addEventListener = function (type: string, ...args: any[]) {
        added.push(type);
        return (originalAdd as any).apply(this, [type, ...args]);
    };
    (document as any).removeEventListener = function (type: string, ...args: any[]) {
        removed.push(type);
        return (originalRemove as any).apply(this, [type, ...args]);
    };

    return {
        added,
        removed,
        restore() {
            (document as any).addEventListener = originalAdd;
            (document as any).removeEventListener = originalRemove;
        },
    };
}

describe('widget unmount cleanup', () => {
    let originalRaf: any;
    let originalCancelRaf: any;

    before(() => {
        installDom('<div id="MainForm"></div>');
        originalRaf = (globalThis as any).requestAnimationFrame;
        originalCancelRaf = (globalThis as any).cancelAnimationFrame;
        (globalThis as any).requestAnimationFrame = () => 0;
    });

    after(() => {
        if (originalRaf === undefined) {
            delete (globalThis as any).requestAnimationFrame;
        } else {
            (globalThis as any).requestAnimationFrame = originalRaf;
        }
        if (originalCancelRaf === undefined) {
            delete (globalThis as any).cancelAnimationFrame;
        } else {
            (globalThis as any).cancelAnimationFrame = originalCancelRaf;
        }
    });

    it('comboBox removes its document listener on unmount', async () => {
        const { ComboBox } = await loadWebviewModule('src/cabbage/widgets/comboBox.js');
        const div = document.createElement('div');
        document.body.appendChild(div);
        const tracker = trackDocumentListeners();
        try {
            const widget = new ComboBox();
            widget.widgetDiv = div;
            widget.mount(div, 'performance');
            assert.ok(tracker.added.includes('pointerdown'), 'comboBox should add a document pointerdown listener');

            widget.unmount();
            assert.ok(tracker.removed.includes('pointerdown'), 'comboBox should remove its document listener');
        } finally {
            tracker.restore();
            div.remove();
        }
    });

    it('keyboard removes its document MIDI listener on unmount', async () => {
        const { MidiKeyboard } = await loadWebviewModule('src/cabbage/widgets/keyboard.js');
        const div = document.createElement('div');
        document.body.appendChild(div);
        const tracker = trackDocumentListeners();
        try {
            const widget = new MidiKeyboard();
            widget.widgetDiv = div;
            widget.mount(div, 'performance');
            assert.ok(tracker.added.includes('midiEvent'), 'keyboard should add a document midiEvent listener');

            widget.unmount();
            assert.ok(tracker.removed.includes('midiEvent'), 'keyboard should remove its document midiEvent listener');
            assert.strictEqual(widget.listenersAdded, false);
        } finally {
            tracker.restore();
            div.remove();
        }
    });

    it('xyPad cancels its animation frame on unmount', async () => {
        const { XyPad } = await loadWebviewModule('src/cabbage/widgets/xyPad.js');
        const cancelled: number[] = [];
        (globalThis as any).cancelAnimationFrame = (id: number) => {
            cancelled.push(id);
        };

        const div = document.createElement('div');
        document.body.appendChild(div);
        try {
            const widget = new XyPad();
            widget.widgetDiv = div;
            widget.mount(div, 'performance');
            widget.isAnimating = true;
            widget.animationFrameId = 42;

            widget.unmount();

            assert.strictEqual(widget.isAnimating, false);
            assert.strictEqual(widget.animationFrameId, null);
            assert.ok(cancelled.includes(42), 'xyPad should cancel its active animation frame');
        } finally {
            div.remove();
            (globalThis as any).cancelAnimationFrame = () => { };
        }
    });
});
