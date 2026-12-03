// Unit tests for the widget lifecycle contract around in-place renderers.
// A widget that implements render() owns its inner DOM and does not need
// to provide getInnerHTML(). This is the path used by canvas widgets and by
// DOM renderers such as Preact, React or Web Components.
// Run with: npm run test:unit
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

class InPlaceWidget {
    props: any;
    widgetDiv: HTMLElement | null = null;
    renderCount = 0;
    unmountCalls = 0;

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

    render() {
        if (!this.widgetDiv) {
            throw new Error('this.widgetDiv must be assigned before render()');
        }
        this.renderCount += 1;
        const value = this.props.channels[0].range.value;
        this.widgetDiv.textContent = `render:${value}`;
    }

    unmount() {
        this.unmountCalls += 1;
    }
}

class InPlaceHtmlWidget extends InPlaceWidget {
    innerHTMLCalls = 0;

    constructor() {
        super();
        this.props.type = 'inPlaceHtmlWidget';
    }

    getInnerHTML() {
        this.innerHTMLCalls += 1;
        return '<div data-template>initial</div>';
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
        // A canvas-style widget may omit getInnerHTML(). mount() should see the
        // wrapper, merged bounds and fixed mode, and should run only once.
        this.mountCalls += 1;
        this.mountHadWidgetDiv = this.widgetDiv === widgetDiv;
        this.mountBounds = { ...this.props.bounds };
        this.mountMode = mode;
    }
}

(globalThis as any).__widgetConstructors = {
    inPlaceWidget: InPlaceWidget,
    inPlaceHtmlWidget: InPlaceHtmlWidget,
    inPlaceCanvasWidget: InPlaceCanvasWidget,
};

const sharedStateStub = `
export let vscode = null;
export const widgets = globalThis.__cabbageWidgets || (globalThis.__cabbageWidgets = []);
export let cabbageMode = 'draggable';
export let currentCsdPath = '';
export function getCabbageMode() { return cabbageMode; }
export function setCabbageMode(mode) { cabbageMode = mode; }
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

    it('inserts a render() widget without getInnerHTML() and assigns widgetDiv first', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');

        const div = document.getElementById('dom1') as HTMLElement;
        assert.ok(div, 'widget wrapper should be in the DOM');

        const widget = (div as any).cabbageInstance;
        assert.strictEqual(widget.widgetDiv, div, 'widgetDiv should be assigned before render');
        assert.strictEqual(widget.renderCount, 1, 'render should render during insertion');
        assert.strictEqual(div.textContent, 'render:0');
    });

    it('uses render() for value-only updates instead of replacing innerHTML', async () => {
        await WidgetManager.insertWidget('inPlaceHtmlWidget', widgetProps('inPlaceHtmlWidget'), '');

        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;
        const rendersAfterInsert = widget.renderCount;
        const htmlCallsAfterInsert = widget.innerHTMLCalls;

        await WidgetManager.updateWidget({ id: 'dom1', value: 0.75 });

        assert.strictEqual(widget.renderCount, rendersAfterInsert + 1);
        assert.strictEqual(widget.innerHTMLCalls, htmlCallsAfterInsert, 'value updates must not rebuild innerHTML');
        assert.strictEqual(div.textContent, 'render:0.75');
    });

    it('uses render() for full widgetJson updates instead of replacing innerHTML', async () => {
        await WidgetManager.insertWidget('inPlaceHtmlWidget', widgetProps('inPlaceHtmlWidget'), '');

        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;
        const rendersAfterInsert = widget.renderCount;
        const htmlCallsAfterInsert = widget.innerHTMLCalls;

        await WidgetManager.updateWidget({
            id: 'dom1',
            widgetJson: JSON.stringify({
                ...widgetProps('inPlaceHtmlWidget'),
                bounds: { top: 30, left: 40, width: 140, height: 70 },
            }),
        });

        assert.strictEqual(widget.renderCount, rendersAfterInsert + 1);
        assert.strictEqual(widget.innerHTMLCalls, htmlCallsAfterInsert, 'property updates must not rebuild innerHTML');
        assert.strictEqual(div.style.width, '140px');
        assert.strictEqual(div.style.height, '70px');
    });

    it('unmounts every widget once during a rebuild', async () => {
        await WidgetManager.insertWidget('inPlaceWidget', widgetProps('inPlaceWidget'), '');
        const div = document.getElementById('dom1') as HTMLElement;
        const widget = (div as any).cabbageInstance;

        WidgetManager.unmountAllWidgets();
        WidgetManager.unmountAllWidgets();

        assert.strictEqual(widget.unmountCalls, 1);
    });

    it('updates a mount() widget that omits getInnerHTML()', async () => {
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
