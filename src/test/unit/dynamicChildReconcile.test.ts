// Unit tests for dynamic container child reconciliation (cabbageCreate parent
// updates, nested containers, removal, and serialised rapid updates).
// Run with: npm run test:unit
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

class ReconcileWidget {
    props: any;
    widgetDiv: HTMLElement | null = null;
    renderCount = 0;
    unmountCalls = 0;
    lastChanges: any = null;

    constructor() {
        this.props = {
            type: 'reconcileWidget',
            bounds: { top: 0, left: 0, width: 30, height: 30 },
            channels: [{
                id: 'reconcileWidget',
                event: 'valueChanged',
                range: { min: 0, max: 1, value: 0, defaultValue: 0, increment: 0.001 },
            }],
            visible: true,
            active: true,
            automatable: false,
            zIndex: 0,
            style: { opacity: 1 },
            children: [],
        };
    }

    render(changes?: any) {
        this.lastChanges = changes;
        this.renderCount += 1;
        if (this.widgetDiv) {
            const value = this.props.channels?.[0]?.range?.value ?? '';
            this.widgetDiv.textContent = `${this.props.type}:${value}`;
        }
    }

    unmount() {
        this.unmountCalls += 1;
    }
}

(globalThis as any).__reconcileWidgetConstructors = {
    reconcileWidget: ReconcileWidget,
    groupBox: ReconcileWidget,
};

const sharedStateStub = `
export let vscode = null;
export const widgets = globalThis.__cabbageWidgets || (globalThis.__cabbageWidgets = []);
export let cabbageMode = 'nonDraggable';
export let currentCsdPath = '';
export function getCabbageMode() { return cabbageMode; }
export function setCabbageMode(mode) { cabbageMode = mode; }
export function getVSCode() { return vscode; }
export function setVSCode(v) { vscode = v; }
export function postMessageToVSCode() {}
`;

const widgetTypesStub = `
export const widgetConstructors = globalThis.__reconcileWidgetConstructors || {};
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

function channel(id: string, value = 0) {
    return {
        id,
        event: 'valueChanged',
        range: { min: 0, max: 1, value, defaultValue: 0, increment: 0.001 },
    };
}

function widgetProps(type: string, id: string, left: number, top: number, extra: any = {}) {
    return {
        type,
        id,
        bounds: { left, top, width: 30, height: 30 },
        channels: [channel(id)],
        visible: true,
        active: true,
        automatable: false,
        zIndex: 0,
        style: { opacity: 1 },
        children: [],
        ...extra,
    };
}

function childProps(id: string, left: number, top: number, value = 0, extra: any = {}) {
    return {
        type: 'reconcileWidget',
        id,
        bounds: { left, top, width: 30, height: 30 },
        channels: [channel(id, value)],
        ...extra,
    };
}

describe('dynamic child reconciliation', () => {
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
        WidgetManager.pendingWidgets.clear();
        WidgetManager.childReconcileQueues.clear();
    });

    it('inserts, updates, and removes children from parent widget updates', async () => {
        await WidgetManager.insertWidget(
            'groupBox',
            widgetProps('groupBox', 'gridPanel', 100, 50),
            ''
        );

        const parentDiv = document.getElementById('gridPanel') as HTMLElement;
        const parentWidget = (parentDiv as any).cabbageInstance;
        parentWidget.props.bounds = { left: 100, top: 50, width: 400, height: 300 };

        await WidgetManager.updateWidget({
            id: 'gridPanel',
            widgetJson: JSON.stringify({
                type: 'groupBox',
                id: 'gridPanel',
                bounds: { left: 100, top: 50, width: 400, height: 300 },
                children: [
                    childProps('cell0', 10, 20),
                    childProps('cell1', 50, 20),
                ],
            }),
        });

        assert.strictEqual(parentWidget.props.children.length, 2);
        const cell0Div = document.getElementById('cell0') as HTMLElement;
        const cell1Div = document.getElementById('cell1') as HTMLElement;
        assert.ok(cell0Div, 'cell0 should be inserted into the DOM');
        assert.ok(cell1Div, 'cell1 should be inserted into the DOM');
        assert.strictEqual(cell0Div.style.transform, 'translate(110px, 70px)');
        assert.strictEqual(cell0Div.style.width, '30px');
        assert.strictEqual(cell0Div.getAttribute('data-parent-channel'), 'gridPanel');
        assert.ok(Number(cell0Div.style.zIndex) > Number(parentDiv.style.zIndex));

        const cell0Widget = (cell0Div as any).cabbageInstance;
        assert.strictEqual(cell0Widget.props.parentChannel, 'gridPanel');
        assert.strictEqual(cell0Widget.props.bounds.left, 10, 'child bounds stay parent-relative');
        assert.ok(widgets.includes(cell0Widget));

        const cell0RendersBefore = cell0Widget.renderCount;
        const cell1Widget = (cell1Div as any).cabbageInstance;

        await WidgetManager.updateWidget({
            id: 'gridPanel',
            widgetJson: JSON.stringify({
                type: 'groupBox',
                id: 'gridPanel',
                bounds: { left: 100, top: 50, width: 400, height: 300 },
                children: [
                    childProps('cell0', 20, 25, 0.75),
                    childProps('cell2', 90, 20, 0.25),
                ],
            }),
        });

        const updatedCell0Div = document.getElementById('cell0') as HTMLElement;
        assert.strictEqual((updatedCell0Div as any).cabbageInstance, cell0Widget, 'existing child instance is reused');
        assert.strictEqual(cell0Widget.renderCount, cell0RendersBefore + 1);
        assert.strictEqual(cell0Widget.props.bounds.left, 20);
        assert.strictEqual(cell0Widget.props.channels[0].range.value, 0.75);
        assert.strictEqual(updatedCell0Div.style.transform, 'translate(120px, 75px)');
        assert.strictEqual(cell0Widget.props.parentChannel, 'gridPanel');

        assert.strictEqual(document.getElementById('cell1'), null, 'removed child DOM node is gone');
        assert.ok(!widgets.includes(cell1Widget), 'removed child is removed from widget registry');
        assert.strictEqual(cell1Widget.unmountCalls, 1);
        assert.strictEqual(parentWidget.props.children.length, 2);

        const cell2Div = document.getElementById('cell2') as HTMLElement;
        assert.ok(cell2Div, 'new child is inserted');
        assert.strictEqual((cell2Div as any).cabbageInstance.props.channels[0].range.value, 0.25);
    });

    it('reconciles nested containers with cumulative positions and visibility', async () => {
        await WidgetManager.insertWidget(
            'groupBox',
            widgetProps('groupBox', 'panel', 100, 50),
            ''
        );
        const panelDiv = document.getElementById('panel') as HTMLElement;
        const panelWidget = (panelDiv as any).cabbageInstance;
        panelWidget.props.bounds = { left: 100, top: 50, width: 400, height: 300 };

        await WidgetManager.updateWidget({
            id: 'panel',
            widgetJson: JSON.stringify({
                type: 'groupBox',
                id: 'panel',
                bounds: { left: 100, top: 50, width: 400, height: 300 },
                children: [
                    {
                        type: 'groupBox',
                        id: 'tabs',
                        bounds: { left: 10, top: 10, width: 200, height: 150 },
                        channels: [channel('tabs')],
                        children: [childProps('nestedCell', 5, 5, 0.5)],
                    },
                ],
            }),
        });

        const tabsDiv = document.getElementById('tabs') as HTMLElement;
        const nestedDiv = document.getElementById('nestedCell') as HTMLElement;
        assert.ok(tabsDiv);
        assert.ok(nestedDiv);
        assert.strictEqual(tabsDiv.style.transform, 'translate(110px, 60px)');
        assert.strictEqual(nestedDiv.style.transform, 'translate(115px, 65px)');
        assert.strictEqual(nestedDiv.getAttribute('data-parent-channel'), 'tabs');

        const tabsWidget = (tabsDiv as any).cabbageInstance;
        panelWidget.props.visible = false;
        assert.strictEqual(panelDiv.style.display, 'none');
        assert.strictEqual(tabsDiv.style.display, 'none');
        assert.strictEqual(nestedDiv.style.display, 'none');
        panelWidget.props.visible = true;
        assert.strictEqual(panelDiv.style.display, '');
        assert.strictEqual(tabsDiv.style.display, '');
        assert.strictEqual(nestedDiv.style.display, '');
        // Child-specific visibility still gates descendants and its own wrapper.
        tabsWidget.props.visible = false;
        assert.strictEqual(tabsDiv.style.display, 'none');
        assert.strictEqual(nestedDiv.style.display, 'none');
        tabsWidget.props.visible = true;
        assert.strictEqual(tabsDiv.style.display, '');
        assert.strictEqual(nestedDiv.style.display, '');
    });

    it('serialises rapid child-list updates without duplicate insertion', async () => {
        await WidgetManager.insertWidget(
            'groupBox',
            widgetProps('groupBox', 'gridPanel', 10, 10),
            ''
        );

        const updates = [];
        for (let count = 1; count <= 5; count++) {
            const children = [];
            for (let i = 0; i < count; i++) {
                children.push(childProps(`cell${i}`, i * 30, 0));
            }
            updates.push(WidgetManager.updateWidget({
                id: 'gridPanel',
                widgetJson: JSON.stringify({
                    type: 'groupBox',
                    id: 'gridPanel',
                    bounds: { left: 10, top: 10, width: 400, height: 300 },
                    children,
                }),
            }));
        }
        await Promise.all(updates);

        for (let i = 0; i < 5; i++) {
            const matching = widgets.filter((w) => w.props && w.props.id === `cell${i}`);
            assert.strictEqual(matching.length, 1, `cell${i} should be inserted exactly once`);
            assert.strictEqual(document.querySelectorAll(`#cell${i}`).length, 1);
        }
    });

    it('removes nested descendants when a child container is removed', async () => {
        await WidgetManager.insertWidget(
            'groupBox',
            widgetProps('groupBox', 'panel', 0, 0),
            ''
        );

        await WidgetManager.updateWidget({
            id: 'panel',
            widgetJson: JSON.stringify({
                type: 'groupBox',
                id: 'panel',
                bounds: { left: 0, top: 0, width: 400, height: 300 },
                children: [
                    {
                        type: 'groupBox',
                        id: 'tabs',
                        bounds: { left: 10, top: 10, width: 200, height: 150 },
                        channels: [channel('tabs')],
                        children: [childProps('nestedCell', 5, 5)],
                    },
                ],
            }),
        });

        const nestedWidget = (document.getElementById('nestedCell') as any).cabbageInstance;

        await WidgetManager.updateWidget({
            id: 'panel',
            widgetJson: JSON.stringify({
                type: 'groupBox',
                id: 'panel',
                bounds: { left: 0, top: 0, width: 400, height: 300 },
                children: [],
            }),
        });

        assert.strictEqual(document.getElementById('tabs'), null);
        assert.strictEqual(document.getElementById('nestedCell'), null);
        assert.strictEqual(widgets.length, 1, 'only the parent remains');
        assert.strictEqual(nestedWidget.unmountCalls, 1);
    });
});
