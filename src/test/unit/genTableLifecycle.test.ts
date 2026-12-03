// Regression tests for genTable after moving canvas setup/positioning into the
// mount/render lifecycle. genTable is the only built-in canvas widget, so this
// covers the path that no longer has getInnerHTML() or framework canvas prep.
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

function fakeContext(): any {
    return {
        clearRect() { },
        drawImage() { },
        save() { },
        restore() { },
        beginPath() { },
        closePath() { },
        moveTo() { },
        lineTo() { },
        arcTo() { },
        fill() { },
        stroke() { },
        fillRect() { },
        clip() { },
        fillText() { },
        measureText(text: string) { return { width: String(text).length * 6 }; },
        globalAlpha: 1,
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
    };
}

describe('genTable mount/render lifecycle', () => {
    let GenTable: any;
    let originalGetContext: any;

    before(async () => {
        installDom('<div id="MainForm"></div>');
        originalGetContext = HTMLCanvasElement.prototype.getContext;
        ({ GenTable } = await loadWebviewModule('src/cabbage/widgets/genTable.js'));
    });

    beforeEach(() => {
        installDom('<div id="MainForm"></div>');
        const getContext = function () {
            return fakeContext();
        };
        (HTMLCanvasElement.prototype as any).getContext = getContext;
        ((document.defaultView as any).HTMLCanvasElement.prototype as any).getContext = getContext;
    });

    after(() => {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
    });

    it('mounts and renders a canvas without getInnerHTML()', () => {
        const div = document.createElement('div');
        document.body.appendChild(div);

        const widget = new GenTable();
        widget.widgetDiv = div;
        widget.vscode = null;

        assert.strictEqual(typeof widget.getInnerHTML, 'undefined');
        assert.strictEqual(typeof widget.mount, 'function');
        assert.strictEqual(typeof widget.render, 'function');

        widget.mount(div, 'performance');
        widget.render();

        assert.ok(widget.canvas instanceof HTMLCanvasElement);
        assert.strictEqual(div.firstElementChild, widget.canvas);
        assert.strictEqual(widget.canvas.style.position, 'absolute');
        assert.strictEqual(widget.canvas.style.left, '0px');
        assert.strictEqual(widget.canvas.style.top, '0px');
        assert.strictEqual(widget.canvas.style.width, '200px');
        assert.strictEqual(widget.canvas.style.height, '100px');

        div.remove();
    });

    it('does not attach performance listeners when mounted in edit mode', () => {
        const div = document.createElement('div');
        document.body.appendChild(div);

        let added = 0;
        const originalAdd = div.addEventListener;
        div.addEventListener = function (...args: any[]) {
            added += 1;
            return originalAdd.apply(this, args as any);
        };

        const widget = new GenTable();
        widget.widgetDiv = div;
        widget.mount(div, 'edit');

        assert.strictEqual(added, 0, 'edit-mode genTable mount must not register performance listeners');
        assert.ok(widget.canvas instanceof HTMLCanvasElement);

        div.remove();
    });
});
