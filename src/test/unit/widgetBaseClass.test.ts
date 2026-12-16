// Tests for the optional CabbageWidget base class and its channel helpers.
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

describe('CabbageWidget base class', () => {
    let CabbageWidget: any;
    let messages: any[];

    before(async () => {
        installDom();
        ({ CabbageWidget } = await loadWebviewModule('src/cabbage/cabbage.js'));
    });

    beforeEach(() => {
        installDom();
        messages = [];
        (globalThis as any).window.sendMessageFromUI = (msg: any) => messages.push(msg);
    });

    it('copies static initialProps and records declared channel names', () => {
        class Demo extends CabbageWidget {
            static initialProps = {
                bounds: { top: 0, left: 0, width: 100, height: 40 },
                channels: [
                    { id: 'x', range: { min: 0, max: 1, value: 0.25, defaultValue: 0 } },
                    { id: 'y', range: { min: 0, max: 1, value: 0.75, defaultValue: 0 } },
                ],
            };
        }

        const widget = new Demo();
        assert.strictEqual(widget.props.channels[0].range.value, 0.25);
        assert.deepStrictEqual(widget.channelNames, ['x', 'y']);
        assert.strictEqual(widget.value('x'), 0.25);
        assert.strictEqual(widget.value(1), 0.75);
        assert.strictEqual(widget.value('missing'), undefined);
    });

    it('updates a channel and sends without requiring this.vscode', () => {
        class Demo extends CabbageWidget {
            static initialProps = {
                channels: [{ id: 'rangeX', range: { min: 0, max: 1, value: 0, defaultValue: 0 } }],
            };
        }

        const widget = new Demo();
        widget.sendValue('rangeX', 0.6, 'value');

        assert.strictEqual(widget.value('rangeX'), 0.6);
        assert.strictEqual(messages.length, 1);
        assert.deepStrictEqual(messages[0], {
            command: 'controlData',
            channel: 'rangeX',
            value: 0.6,
            gesture: 'value',
        });
    });
});
