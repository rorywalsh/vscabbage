// MIT License
// Copyright (c) 2024 rory Walsh
// See the LICENSE file for details.

/**
 * Helpers for locating an open text tab across all editor groups.
 *
 * `window.visibleTextEditors` only contains editors that are currently
 * rendered, so an open `.csd` tab that sits behind another tab is missing from
 * it. Calling `showTextDocument` without a `viewColumn` in that situation uses
 * the active group (often the instrument UI) and creates a second, mirrored
 * editor instead of raising the original tab.
 */

/** A text tab and the editor column that owns it. */
export interface OpenTextTab {
    viewColumn: number;
    uri: string;
}

/**
 * Returns the column of the first open text tab matching `documentUri`, or
 * `undefined` when the document has no tab.
 */
export function findViewColumnForUri(
    tabs: readonly OpenTextTab[],
    documentUri: string,
): number | undefined {
    return tabs.find(tab => tab.uri === documentUri)?.viewColumn;
}
