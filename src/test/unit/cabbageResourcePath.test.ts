// Unit tests for the resource root used by exported plugins.
// Run with: npm run test:unit (plain mocha, no VS Code instance needed).
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
    DEFAULT_CABBAGE_MANUFACTURER,
    getCabbageResourcePath,
    readManufacturerNameFromProInfo,
    readProInfo,
} from '../../cabbageResourcePath';

describe('getCabbageResourcePath', () => {
    it('uses ~/Library/CabbageAudio on macOS', () => {
        assert.strictEqual(
            getCabbageResourcePath('darwin', '/Users/me', undefined),
            path.posix.join('/Users/me', 'Library', 'CabbageAudio'));
    });

    it('uses ~/.config/CabbageAudio on Linux', () => {
        // Regression test: this used to be ~/.CabbageAudio, which the backend
        // never reads, so exported Linux plugins could not find their UI/CSD.
        assert.strictEqual(
            getCabbageResourcePath('linux', '/home/me', undefined),
            path.posix.join('/home/me', '.config', 'CabbageAudio'));
    });

    it('uses PROGRAMDATA on Windows', () => {
        assert.strictEqual(
            getCabbageResourcePath('win32', 'C:\\Users\\me', 'D:\\ProgramData'),
            path.win32.join('D:\\ProgramData', 'CabbageAudio'));
    });

    it('falls back to C:\\ProgramData on Windows when PROGRAMDATA is missing', () => {
        assert.strictEqual(
            getCabbageResourcePath('win32', 'C:\\Users\\me', undefined),
            path.win32.join('C:\\ProgramData', 'CabbageAudio'));
        assert.strictEqual(
            getCabbageResourcePath('win32', 'C:\\Users\\me', '   '),
            path.win32.join('C:\\ProgramData', 'CabbageAudio'));
    });

    it('uses the Pro manufacturer directory when one is provided', () => {
        assert.strictEqual(
            getCabbageResourcePath('darwin', '/Users/me', undefined, 'Flowsonics'),
            path.posix.join('/Users/me', 'Library', 'Flowsonics'));
        assert.strictEqual(
            getCabbageResourcePath('linux', '/home/me', undefined, 'Flowsonics'),
            path.posix.join('/home/me', '.config', 'Flowsonics'));
        assert.strictEqual(
            getCabbageResourcePath('win32', 'C:\\Users\\me', 'D:\\ProgramData', 'Flowsonics'),
            path.win32.join('D:\\ProgramData', 'Flowsonics'));
    });

    it('falls back to CabbageAudio for a blank manufacturer', () => {
        assert.strictEqual(
            getCabbageResourcePath('darwin', '/Users/me', undefined, '   '),
            path.posix.join('/Users/me', 'Library', 'CabbageAudio'));
    });
});

describe('readManufacturerNameFromProInfo', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    function makeProDir(contents?: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabbage-pro-info-'));
        tempDirs.push(dir);
        if (contents !== undefined) {
            fs.writeFileSync(path.join(dir, 'pro_info.json'), contents, 'utf8');
        }
        return dir;
    }

    it('reads the company name from pro_info.json', () => {
        const dir = makeProDir(JSON.stringify({ company: 'Flowsonics' }));
        assert.strictEqual(readManufacturerNameFromProInfo(dir), 'Flowsonics');
        assert.deepStrictEqual(readProInfo(dir), { company: 'Flowsonics', code: undefined });
    });

    it('reads the manufacturer code from pro_info.json', () => {
        const dir = makeProDir(JSON.stringify({ company: 'Flowsonics', code: 'Flow' }));
        assert.deepStrictEqual(readProInfo(dir), { company: 'Flowsonics', code: 'Flow' });
    });

    it('falls back to CabbageAudio when pro_info.json is missing or invalid', () => {
        assert.strictEqual(readManufacturerNameFromProInfo(makeProDir()), DEFAULT_CABBAGE_MANUFACTURER);
        assert.strictEqual(readManufacturerNameFromProInfo(makeProDir('not json')), DEFAULT_CABBAGE_MANUFACTURER);
        assert.strictEqual(readManufacturerNameFromProInfo(makeProDir(JSON.stringify({ company: '   ' }))), DEFAULT_CABBAGE_MANUFACTURER);
        assert.strictEqual(readManufacturerNameFromProInfo(''), DEFAULT_CABBAGE_MANUFACTURER);
    });
});
