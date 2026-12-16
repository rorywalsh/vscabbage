// Unit tests for the widget lifecycle contract around in-place renderers.
// A widget implements render() to own its inner DOM.
// This is the path used by canvas widgets and by
// DOM renderers such as Preact, React or Web Components.
// Run with: npm run test:unit
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

class InPlaceWidget {
    props: any;
    widgetDiv: HTMLElement | null = null;
    renderCount = 0;
    unmountCalls = 0;
    lastChanges: any = null;

    constructor() {
        this.props = {
            type: 'inPlaceWidget',
            id: 'dom1',
            bounds: { top: 0, left: 0, width: 100, height: 50 },
            channels: [{
                id: 'dom1',
                event: 'valueChanged',
                range: { min: 0, max: 1, value: 0, defaultValue: 0, increment: 0.001 },
            }],
            visible: true,
            active: true,
            automatable: false,
            zIndex: 0,
            style: { opacity: 1 },
        };
    }

    render(changes?: any) {
        if (!this.widgetDiv) {
            throw new Error('this.widgetDiv must be assigned before render()');
        }
        this.lastChanges = changes;
        this.renderCount += 1;
        const value = this.props.channels[0].range.value;
        this.widgetDiv.textContent = `render:${value}`;
    }

    unmount() {
        this.unmountCalls += 1;
    }
}

class InPlaceCanvasWidget extends InPlaceWidget {
    mountCalls = 0;
    mountHadWidgetDiv = false;
    mountBounds: any = null;
    mountMode = '';

    constructor() {
        super();
        this.props.type = 'inPlaceCanvasWidget';
    }

    mount(widgetDiv: HTMLElement, mode: string) {
        // A canvas-style widget: mount() should see the
        // wrapper, merged bounds and fixed mode, and should run only once.
        this.mountCalls += 1;
        this.mountHadWidgetDiv = this.widgetDiv === widgetDiv;
        this.mountBounds = { ...this.props.bounds };
        this.mountMode = mode;
    }
}

(globalThis as any).__widgetConstructors = {
    inPlaceWidget: InPlaceWidget,
    inPlaceCanvasWidget: InPlaceCanvasWidget,
};

const sharedStateStub = `
export let vscode = null;
export const widgets = globalThis.__cabbageWidgets || (globalThis.__cabbageWidgets = []);
export let cabbageMode = 'draggable';
export let currentCsdPath = '';
export function getCabbageMode() { return cabbageMode; }
export function setCabbageMode(mode) { cabbageMode = mode; }
export function getVSCode() { return vscode; }
export function setVSCode(v) { vscode = v; }
export function postMessageToVSCode() {}
`;

const widgetTypesStub = `
export const widgetConstructors = globalThis.__widgetConstructors || {};
export function getBuiltinWidgetTypes() { return []; }
export function getCustomWidgetTypes() { return []; }
export function getCustomWidgetCategories() { return []; }
export function getActiveKitExtraWidgetTypes() { return []; }
export function getActiveWidgetKitName() { return null; }
`;

const propertyPanelStub = `
export class PropertyPanel {
    static minimizePropsForWidget(props) { return props; }
}
`;

const stubs = {
    './widgetTypes.js': widgetTypesStub,
    './sharedState.js': sharedStateStub,
    '../cabbage/sharedState.js': sharedStateStub,
    './cabbage.js': 'export class Cabbage {}',
    '../cabbage/cabbage.js': 'export class Cabbage {}',
    './eventHandlers.js': 'export function handlePointerDown() {} export function setupFormHandlers() {}',
    '../cabbage/eventHandlers.js': 'export function handlePointerDown() {} export function setupFormHandlers() {}',
    './radioGroup.js': 'export function handleRadioGroup() {}',
    '../propertyPanel.js': propertyPanelStub,
    './kitStyle.js': 'export function stripLockedStyleProps(props) { return props; }',
};

function widgetProps(type: string) {
    return {
        type,
        id: 'dom1',
        bounds: { top: 10, left: 20, width: 120, height: 60 },
        channels: [{
            id: 'dom1',
            event: 'valueChanged',
            range: { min: 0, max: 1, value: 0, defaultValue: 0, increment: 0.001 },
        }],
        visible: true,
        active: true,
        automatable: false,
        zIndex: 0,
        style: { opacity: 1 },
    };
}

describe('widget in-place rendering lifecycle', () => {
    let WidgetManager: any;
    let widgets: any[];

    before(async () => {
        installDom('<div id="MainForm"></div>');
        ({ WidgetManager } = await loadWebviewModule('src/cabbage/widgetManager.js', { stubs }));
        widgets = (globalThis as any).__cabbageWidgets;
    });

    beforeEach(() => {
        installDom('<div id="MainForm"></div>');
        widgets.length = 0;
    });

    it('inserts a render-only widget and assigns widgetDiv first', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');

        const div = document.getElementById('dom1') as HTMLElement;
        assert.ok(div, 'widget wrapper should be in the DOM');

        const widget = (div as any).cabbageInstance;
        assert.strictEqual(widget.widgetDiv, div, 'widgetDiv should be assigned before render');
        assert.strictEqual(widget.renderCount, 1, 'render should render during insertion');
        assert.strictEqual(widget.lastChanges, undefined, 'initial render should be a full render');
        assert.strictEqual(div.textContent, 'render:0');
    });

    it('uses render() for value-only updates', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');

        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;
        const rendersAfterInsert = widget.renderCount;

        await WidgetManager.updateWidget({ id: 'dom1', value: 0.75 });

        assert.strictEqual(widget.renderCount, rendersAfterInsert + 1);
        assert.deepStrictEqual(widget.lastChanges, { values: ['dom1'] });
        assert.strictEqual(div.textContent, 'render:0.75');
    });

    it('uses render() for full widgetJson updates', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');

        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;
        const rendersAfterInsert = widget.renderCount;

        await WidgetManager.updateWidget({
            id: 'dom1',
            widgetJson: JSON.stringify({
                ...widgetProps('inPlaceWidget'),
                bounds: { top: 30, left: 40, width: 140, height: 70 },
            }),
        });

        assert.strictEqual(widget.renderCount, rendersAfterInsert + 1);
        assert.ok(widget.lastChanges?.props?.includes('bounds'));
        assert.strictEqual(div.style.width, '140px');
        assert.strictEqual(div.style.height, '70px');
    });

    it('marks both channels and value when channel data changes', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');
        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;
        widget.lastChanges = null;

        await WidgetManager.updateWidget({
            id: 'dom1',
            widgetJson: JSON.stringify({
                channels: [{
                    id: 'dom1',
                    event: 'valueChanged',
                    range: { min: 0, max: 1, value: 0.5, defaultValue: 0, increment: 0.001 },
                }],
            }),
        });

        assert.ok(widget.lastChanges?.props?.includes('channels'));
        assert.deepStrictEqual(widget.lastChanges?.values, ['dom1']);
    });

    it('does not report an identical channels array as changed', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');
        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;
        const rendersAfterInsert = widget.renderCount;

        await WidgetManager.updateWidget({
            id: 'dom1',
            widgetJson: JSON.stringify({
                channels: [{
                    id: 'dom1',
                    event: 'valueChanged',
                    range: { min: 0, max: 1, value: 0, defaultValue: 0, increment: 0.001, skew: 1 },
                }],
            }),
        });

        assert.strictEqual(widget.renderCount, rendersAfterInsert, 'identical channel data must not trigger render');
    });

    it('reports nested style changes as a top-level style change', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');
        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;

        await WidgetManager.updateWidget({
            id: 'dom1',
            widgetJson: JSON.stringify({ style: { opacity: 0.25 } }),
        });

        assert.deepStrictEqual(widget.lastChanges, { props: ['style'], values: [] });
    });

    it('unmounts every widget once during a rebuild', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');
        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;

        WidgetManager.unmountAllWidgets();
        WidgetManager.unmountAllWidgets();

        assert.strictEqual(widget.unmountCalls, 1);
    });

    it('calls mount() once with the wrapper, merged bounds and fixed mode', async () => {
        await WidgetManager.insertWidget('inPlaceCanvasWidget', widgetProps('inPlaceCanvasWidget'), '');

        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;
        const rendersAfterInsert = widget.renderCount;

        assert.strictEqual(widget.mountCalls, 1, 'mount should run once during insertion');
        assert.strictEqual(widget.mountHadWidgetDiv, true, 'mount should receive this.widgetDiv');
        assert.strictEqual(widget.mountMode, 'edit', 'mount should receive the fixed instance mode');
        assert.deepStrictEqual(
            widget.mountBounds,
            { top: 10, left: 20, width: 120, height: 60 },
            'mount should see merged bounds',
        );

        await WidgetManager.updateWidget({
            id: 'dom1',
            widgetJson: JSON.stringify({
                ...widgetProps('inPlaceCanvasWidget'),
                bounds: { top: 50, left: 60, width: 160, height: 80 },
            }),
        });

        assert.strictEqual(widget.mountCalls, 1, 'mount must not run again on update');
        assert.strictEqual(widget.renderCount, rendersAfterInsert + 1);
        assert.strictEqual(div.style.width, '160px');
        assert.strictEqual(div.style.height, '80px');

        WidgetManager.unmountWidget(widget);
        WidgetManager.unmountWidget(widget);
        assert.strictEqual(widget.unmountCalls, 1, 'unmount should run at most once');
    });
});
