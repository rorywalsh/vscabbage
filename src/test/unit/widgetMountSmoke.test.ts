// Smoke tests for the mount lifecycle across every built-in and kit widget.
// These do not simulate interactions; they verify that each widget can be
// constructed and mounted in both modes without throwing, and that unmount()
// is safe to call afterwards.
// Run with: npm run test:unit
import assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

const SRC_ROOT = path.resolve(__dirname, '../../../src');
const KITS_ROOT = path.join(SRC_ROOT, 'cabbage', 'widgets', 'kits');

const aliases: Record<string, string> = {
    'cabbage': path.join(SRC_ROOT, 'cabbage', 'cabbage.js'),
    'cabbage/utils.js': path.join(SRC_ROOT, 'cabbage', 'utils.js'),
    'cabbage/sharedState.js': path.join(SRC_ROOT, 'cabbage', 'sharedState.js'),
    'cabbage/radioGroup.js': path.join(SRC_ROOT, 'cabbage', 'radioGroup.js'),
};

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

function kitWidgetFiles(): string[] {
    const files: string[] = [];
    if (!fs.existsSync(KITS_ROOT)) {
        return files;
    }
    for (const kit of fs.readdirSync(KITS_ROOT, { withFileTypes: true })) {
        if (!kit.isDirectory() || kit.name.startsWith('.')) {
            continue;
        }
        const kitDir = path.join(KITS_ROOT, kit.name);
        for (const entry of fs.readdirSync(kitDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.js') || /Kit\.js$/.test(entry.name)) {
                continue;
            }
            files.push(path.join(kitDir, entry.name));
        }
    }
    return files.sort();
}

function firstExportedClass(moduleExports: any): any {
    for (const value of Object.values(moduleExports)) {
        if (typeof value === 'function') {
            return value;
        }
    }
    return null;
}

describe('widget mount smoke tests', () => {
    let widgetTypesModule: any;
    let originalGetContext: any;
    let originalRaf: any;
    let originalCancelRaf: any;

    before(async () => {
        installDom('<div id="MainForm"></div>');
        originalGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function () {
            return fakeContext();
        };
        originalRaf = (globalThis as any).requestAnimationFrame;
        originalCancelRaf = (globalThis as any).cancelAnimationFrame;
        (globalThis as any).requestAnimationFrame = () => 0;
        (globalThis as any).cancelAnimationFrame = () => { };

        widgetTypesModule = await loadWebviewModule('src/cabbage/widgetTypes.js');
    });

    beforeEach(() => {
        // Root-level hooks in other suites replace the jsdom globals between
        // tests, so re-apply the canvas stub for the current window.
        const getContext = function () {
            return fakeContext();
        };
        (HTMLCanvasElement.prototype as any).getContext = getContext;
        ((document.defaultView as any).HTMLCanvasElement.prototype as any).getContext = getContext;
    });

    after(() => {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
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

    it('mounts every built-in widget in edit and performance mode', async () => {
        const failures: string[] = [];
        const types = widgetTypesModule.getBuiltinWidgetTypes();

        for (const type of types) {
            const WidgetClass = await widgetTypesModule.widgetConstructors[type];
            for (const mode of ['edit', 'performance']) {
                const div = document.createElement('div');
                div.id = `smoke_${type}_${mode}`;
                document.body.appendChild(div);
                try {
                    const widget = new WidgetClass();
                    widget.widgetDiv = div;
                    widget.vscode = null;
                    widget.props.type = type;
                    widget.props.visible ??= true;
                    widget.props.active ??= true;
                    widget.props.zIndex ??= 0;
                    for (const channel of widget.props.channels || []) {
                        channel.range ??= { min: 0, max: 1, value: 0, defaultValue: 0, increment: 1 };
                    }
                    if (typeof widget.mount === 'function') {
                        widget.mount(div, mode);
                    }
                    if (type !== 'form' && typeof widget.render === 'function') {
                        widget.render();
                    }
                    if (typeof widget.unmount === 'function') {
                        widget.unmount();
                    }
                } catch (err) {
                    failures.push(`${type} (${mode}): ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                    div.remove();
                }
            }
        }

        assert.deepStrictEqual(failures, [], `mount failures:\n${failures.join('\n')}`);
    });

    it('mounts every kit widget in edit and performance mode', async () => {
        const failures: string[] = [];
        const files = kitWidgetFiles();
        assert.ok(files.length > 0, 'expected to find kit widget files');

        for (const file of files) {
            const relative = path.relative(path.resolve(__dirname, '../../..'), file).replace(/\\/g, '/');
            let WidgetClass: any;
            try {
                const moduleExports = await loadWebviewModule(relative, { aliases });
                WidgetClass = firstExportedClass(moduleExports);
            } catch (err) {
                failures.push(`${relative} (load): ${err instanceof Error ? err.message : String(err)}`);
                continue;
            }
            if (!WidgetClass) {
                failures.push(`${relative} (load): no exported class found`);
                continue;
            }

            for (const mode of ['edit', 'performance']) {
                const div = document.createElement('div');
                div.id = `smoke_kit_${path.basename(file, '.js')}_${mode}`;
                document.body.appendChild(div);
                try {
                    const widget = new WidgetClass();
                    widget.widgetDiv = div;
                    widget.vscode = null;
                    widget.props.type ??= path.basename(file, '.js');
                    widget.props.visible ??= true;
                    widget.props.active ??= true;
                    widget.props.zIndex ??= 0;
                    for (const channel of widget.props.channels || []) {
                        channel.range ??= { min: 0, max: 1, value: 0, defaultValue: 0, increment: 1 };
                    }
                    if (typeof widget.mount === 'function') {
                        widget.mount(div, mode);
                    }
                    if (typeof widget.render === 'function') {
                        widget.render();
                    }
                    if (typeof widget.unmount === 'function') {
                        widget.unmount();
                    }
                } catch (err) {
                    failures.push(`${relative} (${mode}): ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                    div.remove();
                }
            }
        }

        assert.deepStrictEqual(failures, [], `kit mount failures:\n${failures.join('\n')}`);
    });
});
