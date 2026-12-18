import fs from 'fs';
import path from 'path';

export const DEFAULT_CABBAGE_MANUFACTURER = 'CabbageAudio';

/**
 * Returns the root manufacturer directory used for plugin resources on the
 * given platform.
 *
 * The backend derives this from its compiled-in `LATTICE_MANUFACTURER_NAME`
 * (`cabbage::File::getManufacturerName()`): Pro builds use the customer
 * company name from `pro_info.json`, while stock builds use `CabbageAudio`.
 *
 * Plugin resources are intentionally stored outside the plugin bundle on every
 * platform, so this must stay in sync with the backend's
 * `cabbage::File::getCabbageResourceDir()`.
 */
export function getCabbageResourcePath(
    platform: NodeJS.Platform,
    homeDir: string,
    programData: string | undefined,
    manufacturer: string = DEFAULT_CABBAGE_MANUFACTURER,
): string {
    const vendor = typeof manufacturer === 'string' && manufacturer.trim() !== ''
        ? manufacturer.trim()
        : DEFAULT_CABBAGE_MANUFACTURER;

    if (platform === 'win32') {
        const data = typeof programData === 'string' ? programData.trim() : '';
        return path.win32.join(data !== '' ? data : 'C:\\ProgramData', vendor);
    }

    const base = platform === 'darwin'
        ? path.posix.join(homeDir, 'Library')
        : path.posix.join(homeDir, '.config');

    return path.posix.join(base, vendor);
}

/**
 * Reads the customer company name from a Pro binaries `pro_info.json`.
 * Falls back to a platform's stock `CabbageAudio` directory when the file is
 * missing, malformed, or has no company field.
 */
export function readManufacturerNameFromProInfo(proBinaryPath: string): string {
    const directory = typeof proBinaryPath === 'string' ? proBinaryPath.trim() : '';
    if (directory === '') {
        return DEFAULT_CABBAGE_MANUFACTURER;
    }

    try {
        const info = JSON.parse(fs.readFileSync(path.join(directory, 'pro_info.json'), 'utf8'));
        if (info && typeof info === 'object' && typeof info.company === 'string' && info.company.trim() !== '') {
            return info.company.trim();
        }
    } catch {
        // Fall back to the stock manufacturer directory.
    }

    return DEFAULT_CABBAGE_MANUFACTURER;
}
