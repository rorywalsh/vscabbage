// Tests for the textEditor string-channel widget.
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

describe('TextEditor string-channel widget', () => {
    let TextEditor: any;
    let messages: any[];

    before(async () => {
        installDom();
        ({ TextEditor } = await loadWebviewModule('src/cabbage/widgets/textEditor.js'));
    });

    beforeEach(() => {
        installDom();
        messages = [];
        (globalThis as any).window.sendMessageFromUI = (msg: any) => messages.push(msg);
    });

    it('uses a string channel and falls back to label.text until a value exists', () => {
        const widget = new TextEditor();
        assert.strictEqual(widget.props.channels[0].id, 'textEditor');
        assert.strictEqual(widget.props.channels[0].type, 'string');

        widget.props.label.text = 'Initial text';
        assert.ok(widget.toHTML().includes('Initial text'));

        widget.props.channels[0].stringValue = 'Restored text';
        assert.ok(widget.toHTML().includes('Restored text'));
        assert.ok(!widget.toHTML().includes('Initial text'));
    });

    it('prefers an empty stringValue over the label fallback and escapes HTML', () => {
        const widget = new TextEditor();
        widget.props.label.text = 'Fallback';
        widget.props.channels[0].stringValue = '';
        assert.ok(!widget.toHTML().includes('Fallback'));

        widget.props.channels[0].stringValue = '<script>alert(1)</script>';
        const html = widget.toHTML();
        assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
        assert.ok(!html.includes('<script>alert(1)</script>'));
    });

    it('sends edits on the string channel and removes its input listener on unmount', () => {
        const widget = new TextEditor();
        const div = document.createElement('div');
        document.body.appendChild(div);
        try {
            widget.props.type = 'textEditor';
            widget.widgetDiv = div;
            widget.render();
            widget.mount(div, 'performance');

            const textarea = div.querySelector('textarea') as HTMLTextAreaElement;
            assert.ok(textarea);
            textarea.value = 'Edited text';
            textarea.dispatchEvent(new Event('input', { bubbles: true }));

            assert.strictEqual(widget.props.channels[0].stringValue, 'Edited text');
            assert.strictEqual(messages.length, 1);
            assert.deepStrictEqual(messages[0], {
                command: 'controlData',
                channel: 'textEditor',
                value: 'Edited text',
                gesture: 'complete',
            });

            widget.unmount();
            textarea.value = 'After unmount';
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            assert.strictEqual(messages.length, 1);
        } finally {
            div.remove();
        }
    });
});
