// Unit tests for locating an open text tab across editor columns.
// Run with: npm run test:unit (plain mocha, no VS Code instance needed).
import assert from 'assert';
import { findViewColumnForUri, OpenTextTab } from '../../utils/editorTabs';

describe('findViewColumnForUri', () => {
    const tabs: OpenTextTab[] = [
        { viewColumn: 1, uri: 'file:///work/instrument.csd' },
        { viewColumn: 2, uri: 'file:///work/cabbage.project.json' },
    ];

    it('finds a tab in the left column', () => {
        assert.strictEqual(findViewColumnForUri(tabs, 'file:///work/instrument.csd'), 1);
    });

    it('finds a tab in the right column', () => {
        assert.strictEqual(findViewColumnForUri(tabs, 'file:///work/cabbage.project.json'), 2);
    });

    it('returns undefined when the document has no open tab', () => {
        assert.strictEqual(findViewColumnForUri(tabs, 'file:///work/other.csd'), undefined);
    });

    it('returns the first matching tab when the document is open in two columns', () => {
        const duplicated: OpenTextTab[] = [
            ...tabs,
            { viewColumn: 2, uri: 'file:///work/instrument.csd' },
        ];
        assert.strictEqual(findViewColumnForUri(duplicated, 'file:///work/instrument.csd'), 1);
    });

    it('returns undefined for an empty tab list', () => {
        assert.strictEqual(findViewColumnForUri([], 'file:///work/instrument.csd'), undefined);
    });
});
