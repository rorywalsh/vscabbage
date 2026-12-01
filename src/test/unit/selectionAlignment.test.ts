// Unit tests for the form's multi-selection alignment commands.
// Run with: npm run test:unit
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

// eventHandlers reads its live widget list from the shared-state module, so the
// stub exposes a plain state object the tests can reset between cases.
const sharedStateStub = `
export const state = globalThis.__alignmentState;
export const vscode = null;
export const cabbageMode = 'draggable';
export const widgets = state.widgets;
export const postMessageToVSCode = (msg) => state.messages.push(msg);
`;

const stubs = {
    './sharedState.js': sharedStateStub,
    '../cabbage/utils.js': `
        export class CabbageUtils {
            static getChannelId(props) {
                return props && props.channels && props.channels[0]
                    ? props.channels[0].id
                    : props.id;
            }
        }
        export const CabbageColours = {};
    `,
    '../widgetClipboard.js': `export const widgetClipboard = {};`,
    '../cabbage/zoom.js': `export function screenToFormCoordinates(x, y) { return { x, y }; }`,
    '../cabbage/widgetManager.js': `export class WidgetManager {}`,
    '../cabbage/cabbage.js': `export class Cabbage {}`,
    '../propertyPanel.js': `
        export class PropertyPanel {
            static defaultExcludeKeys = [];
            static minimizePropsForWidget(props) { return JSON.parse(JSON.stringify(props)); }
            static applyExcludes(props) { return props; }
        }
    `,
};

const state = {
    widgets: [] as any[],
    messages: [] as any[],
};

let selectedElements: Set<HTMLElement>;
let alignSelectedWidgets: (type: string) => Promise<void>;

before(async () => {
    installDom();
    (globalThis as any).__alignmentState = state;

    const module = await loadWebviewModule('src/cabbage/eventHandlers.js', { stubs });
    selectedElements = module.selectedElements;
    alignSelectedWidgets = module.alignSelectedWidgets;
});

beforeEach(() => {
    installDom();
    state.widgets.length = 0;
    state.messages.length = 0;
    selectedElements.clear();
});

function makeWidget(id: string, left: number, top: number, width: number, height: number): any {
    return {
        props: {
            id,
            type: 'button',
            bounds: { left, top, width, height },
            channels: [{ id }],
        },
    };
}

function select(...widgets: any[]): void {
    for (const widget of widgets) {
        state.widgets.push(widget);
        const element = document.createElement('div');
        element.id = widget.props.id;
        document.body.appendChild(element);
        selectedElements.add(element);
    }
}

describe('selection alignment', () => {
    it('centers selected widgets horizontally without moving them vertically', async () => {
        const left = makeWidget('left', 0, 10, 100, 20);
        const right = makeWidget('right', 200, 40, 50, 20);
        select(left, right);

        await alignSelectedWidgets('centerHorizontally');

        // Selection spans 0..250, so the centre is x = 125.
        assert.strictEqual(left.props.bounds.left, 75);
        assert.strictEqual(right.props.bounds.left, 100);
        assert.strictEqual(left.props.bounds.top, 10);
        assert.strictEqual(right.props.bounds.top, 40);
        assert.strictEqual(state.messages.length, 2);
    });

    it('centers selected widgets vertically without moving them horizontally', async () => {
        const top = makeWidget('top', 10, 0, 20, 20);
        const bottom = makeWidget('bottom', 40, 100, 20, 60);
        select(top, bottom);

        // Selection spans 0..160, so the centre is y = 80.
        await alignSelectedWidgets('centerVertically');

        assert.strictEqual(top.props.bounds.top, 70);
        assert.strictEqual(bottom.props.bounds.top, 50);
        assert.strictEqual(top.props.bounds.left, 10);
        assert.strictEqual(bottom.props.bounds.left, 40);
        assert.strictEqual(state.messages.length, 2);
    });

    it('rounds centre positions to whole pixels', async () => {
        const a = makeWidget('a', 0, 0, 10, 10);
        const b = makeWidget('b', 11, 0, 10, 10);
        select(a, b);

        // Selection spans 0..21, so the centre is x = 10.5.
        await alignSelectedWidgets('centerHorizontally');

        assert.strictEqual(a.props.bounds.left, 6);
        assert.strictEqual(b.props.bounds.left, 6);
    });
});
