// Static guard for the C++ widget descriptor extractor.
//
// CabbageApp extracts each built-in widget's default JSON directly from the
// `this.props = { ... }` literal in the JavaScript source. If `type` or the
// common backend fields disappear from that literal, parsing a CSD fails even
// though the JS runtime would fill them in.
import assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const WIDGETS_DIR = path.resolve(__dirname, '../../../src/cabbage/widgets');

function propsLiteral(source: string): string | null {
    const start = source.indexOf('this.props = {');
    if (start === -1) {
        return null;
    }
    const brace = source.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < source.length; i++) {
        if (source[i] === '{') {
            depth += 1;
        } else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) {
                return source.slice(start, i + 1);
            }
        }
    }
    return null;
}

describe('built-in widget source descriptors', () => {
    it('keeps the common props required by the C++ descriptor extractor', () => {
        const files = fs.readdirSync(WIDGETS_DIR)
            .filter((file) => file.endsWith('.js'))
            .sort();

        const failures: string[] = [];
        for (const file of files) {
            const source = fs.readFileSync(path.join(WIDGETS_DIR, file), 'utf8');
            const literal = propsLiteral(source);
            if (!literal) {
                continue; // helper module or widget without a props literal
            }

            const expectedType = file === 'CustomWidgetTemplate.js'
                ? 'customWidget'
                : path.basename(file, '.js');

            for (const key of ['type', 'zIndex', 'visible', 'active', 'persistence']) {
                if (!new RegExp(`["']?${key}["']?\\s*:`).test(literal)) {
                    failures.push(`${file}: props literal is missing ${key}`);
                }
            }

            if (!new RegExp(`["']type["']\\s*:\\s*["']${expectedType}["']`).test(literal)) {
                failures.push(`${file}: props.type should be "${expectedType}"`);
            }
        }

        assert.deepStrictEqual(failures, [], failures.join('\n'));
    });
});
