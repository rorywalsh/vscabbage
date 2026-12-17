// MIT License
// Copyright (c) 2024 rory Walsh
// See the LICENSE file for details.

/**
 * Pure helpers for the shared Cabbage settings file
 * (`~/Library/Application Support/Cabbage/settings.json` on macOS).
 *
 * The file is also written by the CabbageApp backend. If that write is
 * interrupted (for example by a non-UTF-8 device name), the extension can be
 * left with a truncated or partial JSON file. Consumers must therefore never
 * assume `currentConfig` or its nested objects exist.
 */

export type SettingsRecord = Record<string, any>;

export interface CabbageSettings {
    currentConfig: SettingsRecord & {
        audio: SettingsRecord;
        midi: SettingsRecord;
        jsSourceDir: string[];
    };
    systemAudioMidiIOListing: SettingsRecord & {
        audioDrivers: any;
        audioInputDevices: SettingsRecord;
        audioOutputDevices: SettingsRecord;
        midiInputDevices: SettingsRecord;
        midiOutputDevices: SettingsRecord;
    };
    [key: string]: any;
}

function isRecord(value: unknown): value is SettingsRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Creates a complete settings object with the same defaults as the backend. */
export function createDefaultCabbageSettings(defaultJsSourceDir = ''): CabbageSettings {
    return {
        currentConfig: {
            audio: {},
            midi: {},
            jsSourceDir: defaultJsSourceDir ? [defaultJsSourceDir] : [],
        },
        systemAudioMidiIOListing: {
            audioDrivers: '',
            audioInputDevices: {},
            audioOutputDevices: {},
            midiInputDevices: {},
            midiOutputDevices: {},
        },
    };
}

/**
 * Returns the configured JS source directories from any settings shape,
 * normalising the legacy string form to an array and ignoring malformed
 * values instead of throwing.
 */
export function getJsSourceDirs(settings: unknown): string[] {
    if (!isRecord(settings) || !isRecord(settings.currentConfig)) {
        return [];
    }
    const value = settings.currentConfig.jsSourceDir;
    if (Array.isArray(value)) {
        return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
    }
    if (typeof value === 'string' && value.length > 0) {
        return [value];
    }
    return [];
}

/**
 * Normalises a parsed settings value into the full shape consumers expect.
 * Unknown top-level and nested fields are preserved.
 */
export function normalizeCabbageSettings(raw: unknown, defaultJsSourceDir = ''): CabbageSettings {
    const defaults = createDefaultCabbageSettings(defaultJsSourceDir);
    if (!isRecord(raw)) {
        return defaults;
    }

    const currentRaw = isRecord(raw.currentConfig) ? raw.currentConfig : {};
    const listingRaw = isRecord(raw.systemAudioMidiIOListing) ? raw.systemAudioMidiIOListing : {};
    const hasJsSourceDir = Array.isArray(currentRaw.jsSourceDir)
        || typeof currentRaw.jsSourceDir === 'string';
    const jsSourceDirs = getJsSourceDirs(raw);

    return {
        ...raw,
        currentConfig: {
            ...currentRaw,
            audio: isRecord(currentRaw.audio) ? currentRaw.audio : {},
            midi: isRecord(currentRaw.midi) ? currentRaw.midi : {},
            jsSourceDir: hasJsSourceDir
                ? jsSourceDirs
                : defaults.currentConfig.jsSourceDir,
        },
        systemAudioMidiIOListing: {
            ...listingRaw,
            audioDrivers: listingRaw.audioDrivers ?? defaults.systemAudioMidiIOListing.audioDrivers,
            audioInputDevices: isRecord(listingRaw.audioInputDevices) ? listingRaw.audioInputDevices : {},
            audioOutputDevices: isRecord(listingRaw.audioOutputDevices) ? listingRaw.audioOutputDevices : {},
            midiInputDevices: isRecord(listingRaw.midiInputDevices) ? listingRaw.midiInputDevices : {},
            midiOutputDevices: isRecord(listingRaw.midiOutputDevices) ? listingRaw.midiOutputDevices : {},
        },
    };
}

export interface ParsedCabbageSettings {
    settings: CabbageSettings;
    /** Present when the file was not valid JSON or had a non-object root. */
    error?: string;
}

/**
 * Parses the contents of settings.json without throwing. On corruption it
 * returns a complete default settings object and the parse error so callers
 * can back up/repair the file.
 */
export function parseCabbageSettingsJson(text: string, defaultJsSourceDir = ''): ParsedCabbageSettings {
    const fallback = createDefaultCabbageSettings(defaultJsSourceDir);
    if (!text.trim()) {
        return { settings: fallback, error: 'Settings file is empty' };
    }
    try {
        const parsed = JSON.parse(text);
        if (!isRecord(parsed)) {
            return { settings: fallback, error: 'Settings file root is not a JSON object' };
        }
        return { settings: normalizeCabbageSettings(parsed, defaultJsSourceDir) };
    } catch (error) {
        return {
            settings: fallback,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
