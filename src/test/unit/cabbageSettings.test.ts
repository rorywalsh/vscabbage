// Unit tests for shared Cabbage settings parsing/normalisation.
import assert from 'assert';
import {
    createDefaultCabbageSettings,
    getJsSourceDirs,
    normalizeCabbageSettings,
    parseCabbageSettingsJson,
} from '../../utils/cabbageSettings';

describe('cabbageSettings', () => {
    describe('createDefaultCabbageSettings', () => {
        it('creates all sections consumers expect', () => {
            const settings = createDefaultCabbageSettings('/ext/src');
            assert.deepStrictEqual(settings.currentConfig.audio, {});
            assert.deepStrictEqual(settings.currentConfig.midi, {});
            assert.deepStrictEqual(settings.currentConfig.jsSourceDir, ['/ext/src']);
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.audioInputDevices, {});
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.audioOutputDevices, {});
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.midiInputDevices, {});
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.midiOutputDevices, {});
        });

        it('uses an empty jsSourceDir when no default is supplied', () => {
            assert.deepStrictEqual(createDefaultCabbageSettings().currentConfig.jsSourceDir, []);
        });
    });

    describe('normalizeCabbageSettings', () => {
        it('fills missing sections for an empty settings object', () => {
            const settings = normalizeCabbageSettings({}, '/ext/src');
            assert.deepStrictEqual(settings.currentConfig.jsSourceDir, ['/ext/src']);
            assert.deepStrictEqual(settings.currentConfig.audio, {});
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.audioOutputDevices, {});
        });

        it('fills missing sections for a truncated/partial settings object', () => {
            const settings = normalizeCabbageSettings({
                currentConfig: { audio: { outputDevice: 'Built-in Output' } },
                systemAudioMidiIOListing: { audioOutputDevices: { 'USB Mic': { deviceId: 1 } } },
            }, '/ext/src');
            assert.strictEqual(settings.currentConfig.audio.outputDevice, 'Built-in Output');
            assert.deepStrictEqual(settings.currentConfig.midi, {});
            assert.deepStrictEqual(settings.currentConfig.jsSourceDir, ['/ext/src']);
            assert.strictEqual(settings.systemAudioMidiIOListing.audioOutputDevices['USB Mic'].deviceId, 1);
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.midiInputDevices, {});
        });

        it('preserves valid settings, unknown fields and custom widget paths', () => {
            const settings = normalizeCabbageSettings({
                currentConfig: {
                    audio: { outputDevice: 'MacBook Neo-høyttalere' },
                    midi: { inputDevice: 'no input' },
                    jsSourceDir: ['/ext/src', '/custom/widgets'],
                    customField: 42,
                },
                systemAudioMidiIOListing: {
                    audioDrivers: ['CoreAudio'],
                    audioInputDevices: { Input: { deviceId: 0 } },
                    audioOutputDevices: {
                        'MacBook Neo-høyttalere': { deviceId: 3 },
                    },
                    midiInputDevices: {},
                    midiOutputDevices: {},
                },
                extra: 'kept',
            }, '/other');

            assert.deepStrictEqual(settings.currentConfig.jsSourceDir, ['/ext/src', '/custom/widgets']);
            assert.strictEqual(settings.currentConfig.audio.outputDevice, 'MacBook Neo-høyttalere');
            assert.strictEqual(settings.currentConfig.customField, 42);
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.audioDrivers, ['CoreAudio']);
            assert.strictEqual(settings.extra, 'kept');
        });

        it('normalises a legacy string jsSourceDir to an array', () => {
            const settings = normalizeCabbageSettings({
                currentConfig: { jsSourceDir: '/legacy/src' },
            });
            assert.deepStrictEqual(settings.currentConfig.jsSourceDir, ['/legacy/src']);
        });

        it('preserves an explicit empty jsSourceDir instead of applying the default', () => {
            const settings = normalizeCabbageSettings({
                currentConfig: { jsSourceDir: [] },
            }, '/ext/src');
            assert.deepStrictEqual(settings.currentConfig.jsSourceDir, []);
        });

        it('replaces non-object section values with empty objects', () => {
            const settings = normalizeCabbageSettings({
                currentConfig: { audio: null, midi: 'bad', jsSourceDir: 123 },
                systemAudioMidiIOListing: { audioInputDevices: [], audioOutputDevices: 'bad' },
            }, '/ext/src');
            assert.deepStrictEqual(settings.currentConfig.audio, {});
            assert.deepStrictEqual(settings.currentConfig.midi, {});
            assert.deepStrictEqual(settings.currentConfig.jsSourceDir, ['/ext/src']);
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.audioInputDevices, {});
            assert.deepStrictEqual(settings.systemAudioMidiIOListing.audioOutputDevices, {});
        });

        it('returns defaults for null/array/non-object input', () => {
            for (const value of [null, undefined, [], 'text', 3]) {
                const settings = normalizeCabbageSettings(value, '/ext/src');
                assert.deepStrictEqual(settings.currentConfig.jsSourceDir, ['/ext/src']);
                assert.deepStrictEqual(settings.systemAudioMidiIOListing.midiOutputDevices, {});
            }
        });
    });

    describe('parseCabbageSettingsJson', () => {
        it('parses and normalises valid JSON', () => {
            const result = parseCabbageSettingsJson(JSON.stringify({
                currentConfig: { jsSourceDir: ['/ext/src'], audio: { sr: 48000 } },
            }));
            assert.strictEqual(result.error, undefined);
            assert.deepStrictEqual(result.settings.currentConfig.jsSourceDir, ['/ext/src']);
            assert.strictEqual(result.settings.currentConfig.audio.sr, 48000);
        });

        it('recovers from the truncated-file case with full defaults', () => {
            const truncated = '{"currentConfig":{"audio":{},"jsSourceDir":["/ext/src"],'
                + '"midi":{}},"systemAudioMidiIOListing":{"audioOutputDevices": {\\n }';
            const result = parseCabbageSettingsJson(truncated, '/fallback/src');
            assert.ok(result.error, 'expected a parse error');
            assert.deepStrictEqual(result.settings.currentConfig.jsSourceDir, ['/fallback/src']);
            assert.deepStrictEqual(result.settings.currentConfig.audio, {});
            assert.deepStrictEqual(result.settings.systemAudioMidiIOListing.audioOutputDevices, {});
        });

        it('treats empty files as corrupt and returns defaults', () => {
            const result = parseCabbageSettingsJson('   ', '/ext/src');
            assert.ok(result.error);
            assert.deepStrictEqual(result.settings.currentConfig.jsSourceDir, ['/ext/src']);
        });

        it('rejects non-object JSON roots', () => {
            const result = parseCabbageSettingsJson('[]', '/ext/src');
            assert.ok(result.error);
            assert.deepStrictEqual(result.settings.currentConfig.jsSourceDir, ['/ext/src']);
        });
    });

    describe('getJsSourceDirs', () => {
        it('handles arrays, strings and malformed values without throwing', () => {
            assert.deepStrictEqual(getJsSourceDirs({ currentConfig: { jsSourceDir: ['/a', '', 2, '/b'] } }), ['/a', '/b']);
            assert.deepStrictEqual(getJsSourceDirs({ currentConfig: { jsSourceDir: '/a' } }), ['/a']);
            assert.deepStrictEqual(getJsSourceDirs({ currentConfig: {} }), []);
            assert.deepStrictEqual(getJsSourceDirs({}), []);
            assert.deepStrictEqual(getJsSourceDirs(null), []);
        });
    });
});
