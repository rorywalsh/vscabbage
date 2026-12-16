// Tests for framework-owned widget props.
import assert from 'assert';
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

describe('framework-owned widget props', () => {
    let CabbageUtils: any;

    before(async () => {
        installDom();
        ({ CabbageUtils } = await loadWebviewModule('src/cabbage/utils.js'));
    });

    it('fills common defaults, forces type and preserves widget props', () => {
        const widget: any = {};
        const props = CabbageUtils.createWidgetProps(widget, 'myWidget', {
            bounds: { top: 1, left: 2, width: 3, height: 4 },
            channels: [{ id: 'myWidget', event: 'valueChanged' }],
            automatable: true,
            persistence: { session: false },
            custom: 'value',
        });

        assert.strictEqual(props.type, 'myWidget');
        assert.strictEqual(props.zIndex, 0);
        assert.strictEqual(props.visible, true);
        assert.strictEqual(props.active, true);
        assert.strictEqual(props.automatable, true, 'widget overrides win');
        assert.deepStrictEqual(props.persistence, { preset: true, session: false });
        assert.strictEqual(props.custom, 'value');
        assert.deepStrictEqual(props.bounds, { top: 1, left: 2, width: 3, height: 4 });
    });

    it('installs the reactive pointer-events proxy', () => {
        const widget: any = {};
        const div = document.createElement('div');
        widget.widgetDiv = div;
        const props = CabbageUtils.createWidgetProps(widget, 'myWidget', {});
        widget.props = props;

        assert.strictEqual(div.style.pointerEvents, '');
        props.visible = false;
        assert.strictEqual(div.style.pointerEvents, 'none');
        props.visible = true;
        assert.strictEqual(div.style.pointerEvents, 'auto');
        props.active = false;
        assert.strictEqual(div.style.pointerEvents, 'none');
    });

    it('does not double-wrap an existing reactive props object', () => {
        const widget: any = {};
        const own = { bounds: { top: 0, left: 0, width: 10, height: 10 } };
        const wrapped = CabbageUtils.createReactiveProps(widget, own);
        widget.props = wrapped;

        const result = CabbageUtils.createWidgetProps(widget, 'myWidget', wrapped);
        assert.strictEqual(result, wrapped);
        assert.strictEqual(result.type, 'myWidget');
    });
});
