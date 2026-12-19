# vscabbage tests

This directory holds the extension's automated tests. There are two suites:

| Suite | Location | Runner | What it needs |
|---|---|---|---|
| **Unit** | `src/test/unit/` | mocha | Node only (no VS Code) |
| **Integration** | `src/test/integration/` | `@vscode/test-cli` / `@vscode/test-electron` | A downloaded VS Code instance |

The C++ backend has its own Catch2 suite in the [`cabbage`](https://github.com/rorywalsh/cabbage)
repo (`tests/README.md`); that suite is not part of this package but is exercised by
`cabbage/.github/workflows/cabbage3.yaml`.

> **Maintenance rule:** when you add, remove, rename or materially change the scope of a
> test file, update this README in the same PR. Every test file must be listed here.

## Running the tests

```bash
npm run lint               # eslint (TypeScript only)
npm run test:unit          # compile + plain mocha (fast; no VS Code)
npm run test:integration   # compile + webpack + hosted VS Code
npm run test:corpus        # convert the whole Cabbage 2 corpus and compare to the baseline
npm test                   # pretest lint, then unit + integration
```

### Corpus conversion regression guard

The Cabbage 2 → 3 converter is validated against the full example corpus with a
hash manifest (`tools/conversion_manifest.cjs`). The committed
`tools/conversion_manifest.json` is the reviewed baseline. `npm run test:corpus`
re-converts every `.csd` under `SRC_DIR` (default `~/sourcecode/AllCabbageExamples`)
and fails if any file's output has drifted — so a converter change that fixes one
instrument but silently alters another is caught before it ships. When the drift is
intentional, review the converted files and run `node tools/conversion_manifest.cjs --update`.

Notes:

- Unit tests need **Node 24** because `jsdom@31` requires `^22.22 || ^24.15`. CI uses Node 24
  for the test jobs.
- `test:integration` downloads a VS Code build into `.vscode-test/` (gitignored) on first run.
- Both suites are compiled to `out/` by `tsc -p . --outDir out`.

## CI and merge gating

`.github/workflows/build.yaml` runs three jobs on pushes to `main` and on pull requests to
`develop` and `main`:

- **Lint and unit tests** — `npm run lint` + `npm run test:unit`
- **Integration tests (Linux)** — headless (`xvfb-run`) hosted VS Code tests
- **Packaging smoke test** — `npm ci`, a production webpack bundle, and `vsce package`
  using the version pinned in `package-lock.json`. This catches dependency bumps (including
  Dependabot) that break packaging while the tests stay green.

`main` is protected: the two test checks are **required** (with `strict`, i.e. the branch
must be up to date), and force-pushes/deletions are disabled. Add **Packaging smoke test**
as a required check too. The `release` job also depends on both test jobs.

---

## Unit tests (`src/test/unit/`)

### `cabbage2converter.test.ts` — 28 tests
Cabbage 2 → Cabbage 3 conversion.
- `rewriteOrchestra`: k-rate and i-rate multi-arg `cabbageSet` `bounds(...)` → `bounds.left/top/width/height`; `colour(...)` → `style.backgroundColor` via `sprintf`/`sprintfk`; scalar updates and `cabbageSetValue` left untouched.
- `convertCabbage2Section`: default vs explicit range increment; comboBox `valueChanged` + 0-based default; rotary-slider bounds scaling (85% labelled, 80% labelled+value box, 70% knob scale).
- `convertCabbage2ToCabbage3`: records rotary scale notes.
- `detectMouseChannels`: finds `MOUSE_*` references in stable order; ignores other/unknown names.
- `buildMouseChannels`: X/Y ranges sized to the form; press/release pairs share an id; unknown names skipped.
- `detectSoundfilerLoading`: `ftgen` → `tableNumber`; `diskin2` → `file`; no match → empty.
- Full conversion: adds form mouse channels and rewrites `chnget`; rejects an already-JSON section; rejects a document with no `<Cabbage>` section.

### `cabbageResourcePath.test.ts` — 8 tests
Platform-specific root for exported-plugin resources (`src/cabbageResourcePath.ts`).
- macOS `~/Library/CabbageAudio`, Linux `~/.config/CabbageAudio` (regression: the extension used to write to `~/.CabbageAudio`, which the backend never reads), Windows `%PROGRAMDATA%\CabbageAudio`, and the `C:\ProgramData` fallback when `PROGRAMDATA` is missing or blank.
- Custom manufacturer directory for Pro exports (e.g. `~/Library/Flowsonics`) with blank-name fallback.
- `readProInfo` / `readManufacturerNameFromProInfo`: reads `pro_info.json` `company` and `code`; falls back to `CabbageAudio` when missing/invalid.

### `cabbageSettings.test.ts` — 14 tests
Shared Cabbage settings parsing and normalisation (`src/utils/cabbageSettings.ts`).
- `parseCabbageSettingsJson`: valid files are normalised; truncated/empty/non-object JSON returns complete defaults plus an error.
- `normalizeCabbageSettings`: missing or malformed `currentConfig`/`systemAudioMidiIOListing` sections are filled in, valid values and unknown fields are preserved.
- `getJsSourceDirs`: array/string/legacy/empty/malformed `jsSourceDir` values.
- `createDefaultCabbageSettings`: default sections and optional default JS source directory.

### `channelScanner.test.ts` — 18 tests
Channel discovery for “Generate UI from channels”.
- `scanCabbageChannels`: all four opcodes (including bare calls), no `cabbageGetValue` double-count, dynamic/non-literal references skipped, inline `@widget` hint + range parsing, repeat merging (first hint wins), LHS value types (`CabbageStrTrig`/`CabbageNumTrig`).
- `parseWidgetHint`: type-only hints, rejects the old bare-type form, optional comma, min/max/value/increment/skew, malformed ranges.
- `inferWidgetType`: channel-name suffixes and value-type fallbacks.
- `channelToWidget`: hint/range application, string channel for fileButton, no channels for genTable.
- `humanizeChannelName`, `layoutWidgets`, `bottomOfWidgets`, `fitFormHeight`.

### `csdFormat.test.ts` — 4 tests
CSD formatting.
- `formatCsdText`: FracturedJson formatting of the Cabbage section, comment preservation, Csound indentation when there is no Cabbage section.
- `formatCabbageSection`: formats only the Cabbage section, leaving Csound untouched.

### `editorTabs.test.ts` — 5 tests
Open text-tab lookup across editor columns (`src/utils/editorTabs.ts`).
- Finds a tab in the left or right column, returns `undefined` when it is not open, returns the first match when the same document is open in two columns, and handles an empty tab list. This is the lookup that keeps a hidden `.csd` tab in its own column instead of opening a mirrored editor beside the UI.

### `elfGlibc.test.ts` — 13 tests
ELF `GLIBC_*` symbol-version reader (`src/utils/elfGlibc.ts`).
- `compareGlibcVersions` / `highestGlibcVersion`: numeric (not lexical) ordering, missing components, empty list.
- `parseGlibcRequirements`: ELF32/ELF64 `.gnu.version_r`, dedupe and sort, ignores `GLIBCXX_*`/`GLIBC_PRIVATE`, empty dependency list, non-ELF/truncated input.
- `readGlibcRequirements`: file and missing-path behaviour, plus the local Node ELF on Linux.

### `formatting.test.ts` — 9 tests
Legacy formatter helpers (`src/formatting.ts`).
- `formatText`: instr/if indent/dedent, custom indent width, JSON array inside `<Cabbage>`, unparseable Cabbage content kept verbatim.
- `formatJsonObjects`: indentation and comma layout.
- `updateJsonArray`: merges props, strips values matching defaults, leaves non-matching channels untouched.
- `sortOrderOfProperties`: key ordering, ordered `bounds`/`range`, omission of absent sections.

### `jsonc.test.ts` — 16 tests
JSONC parsing and comment-preserving edits.
- `parseJsonc`: line/block comments; rejects trailing commas with a friendly message; `parseCabbageJson` handles array and object roots.
- `findCabbageInclude`: ignores commented-out includes and include-like text inside strings/block comments; finds real directives with their offset.
- `reconcileJsonDocument`: preserves comments across update, rename (id alias), remove, insert, top-level/legacy root shapes, channel add/remove, and generated-form id adoption.
- `reorderJsoncArrayValues`: reorders array values while keeping comments.
- `formatJsonText` / `minifyJsonText`: both keep comments.

### `kitPreset.test.ts` — 8 tests
Widget-kit preset generation.
- `flattenPropsForPicker`: dot-path flattening, skips layout/identity sections, editable-by-default flags.
- `toKitPresetProps`: drops per-instance values, strips channel id/live value, does not mutate input.
- `buildHiddenProps`: base + identity + deduped unchecked paths.
- `buildKitWidgetSource`: subclass preset source, rejects unsupported built-in types.

### `pluginExportPath.test.ts` — 10 tests
Plugin export save-path helpers (`src/utils/pluginExportPath.ts`).
- `pluginExtensionForType`: VST3 (including ARA) → `.vst3`, CLAP → `.clap`, AUv2 → `.component`.
- `ensurePluginExtension`: appends a missing extension (the `~/.vst3/RotaryNotary` regression), leaves existing/mixed-case extensions alone, handles spaces and Windows paths.
- `pluginNameFromPath`: strips only the plugin extension from POSIX/Windows paths.

### `processTermination.test.ts` — 13 tests
Graceful backend shutdown (`src/utils/processTermination.ts`).
- `isProcessRunning`: live child, exited child, non-existent bare PID.
- `waitForExit`: resolves true for an exited process, false once the timeout expires.
- `stopProcess`: a cleanup slower than the old fixed 500 ms completes without SIGKILL (the `Signal: SIGKILL` / `Exit code: null` regression), escalation to SIGKILL after the grace period, `force` skips the graceful phase, already-exited processes are left alone, bare PIDs are accepted, invalid input logs and reports failure, a throwing log sink cannot block termination, invalid grace periods fall back to the default (the wait is always bounded).

### `validateInstallation.test.ts` — 72 tests
Report-only installation probes (`src/validateInstallation.ts`).
- `normalizeSourceDirs`.
- `checkSettingsFile`: missing, invalid JSON, absent `currentConfig`, healthy.
- `checkJsSourceDirs`, `checkPrimarySource` (match/stale/unknown), `checkWidgetSources` (present/missing/skipped).
- `checkLegacySettingsFile`: non-Windows, lingering Windows file, junction alias, distinct file, `realpath` failure.
- `checkServiceBinary`: public, Pro-preferred, Pro-disabled fallback, missing Pro.
- `checkCsoundPresent`: macOS bundle, Windows PATH, `csound7_64.dll`, legacy `csound64.dll`, none.
- `checkServiceBinaryExecutable`: exec bit, missing bit, Pro selection, skips, Windows, `stat` failure.
- `checkServiceBinaryArch`: match/mismatch/unknown, missing binary, Pro selection.
- `checkServiceBinaryGlibc`: non-Linux, compatible/too-new glibc (the `GLIBC_2.43` packaging regression), unknown host, unreadable ELF, static/musl binaries, Pro selection.
- `checkPluginBinaries`: required/optional presence, single-file plugins, macOS/Windows/Linux bundle layouts, architecture match/mismatch/unknown, glibc match/mismatch, hostile directory listing.
- `runAllChecks`/`summarize`/`formatReport`: eleven results, hostile inputs never throw, healthy env, formatted failure report.

### `widgetDirectories.test.ts` — 18 tests
Pure custom-widget path helpers (`src/utils/widgetDirectories.ts`).
- `expandUserPath`: empty/non-string, tilde, `$VAR`/`${VAR}`, `%VAR%` only on Windows.
- `normalizeDirForCompare`: trailing separators, case-folding on Windows/macOS only.
- `resolveWidgetDirectoriesForRoot`: canonical `cabbage/widgets`, plugin `widgets`, both, direct widgets dir, bare folder fallback, nothing on disk.
- `normalizeCustomWidgetRoot`: `.../cabbage/widgets` → root, standalone `widgets` → parent, existing root, lone `cabbage` with/without `widgets`.

### `widgetJson.test.ts` — 9 tests
Pure widget merge/identity helpers (`src/utils/widgetJson.ts`).
- `deepMerge`: nested merge without mutation, arrays replace, `undefined` skipped, `null` kept by default, `deleteOnNull` deletion mode, non-object target.
- `getWidgetChannelId`: explicit `id`, first channel id, legacy `channel`, empty.

### `widgetKitExport.test.ts` — 14 tests
Kit widget export wiring.
- `buildKitWidgetShims`: built-in overrides delegated, kit-only exports and aliases, last-declaration wins, stable sort, URL encoding.
- `buildKitImportOverrides`: built-in mapping, tricky class names, full built-in coverage, last-wins, encoding.
- `applyKitWidgetImportOverrides`: rewrites built-ins while leaving FileButton/InfoButton, no-op without overrides, same-name aliasing.

### `widgetKitStyling.test.ts` — 6 tests
Preset kit style locking (`stripLockedStyleProps` in `src/cabbage/kitStyle.js`, loaded via the esbuild harness).
- Returns the input unchanged when nothing is locked; strips locked `style.*` keys while keeping siblings and layout/label keys; drops an emptied `style` object; never mutates input; ignores non-`style.*` paths; tolerates missing intermediate nodes.

### `widgetScan.test.ts` — 25 tests
Recursive custom-widget discovery.
- `extractWidgetInfoFromFile`: class/type detection, fallbacks, preset markers, static `widgetType`, depth-1 type, commented-out keys, helper-built props, non-class/helper/non-widget rejection.
- `scanForCustomWidgets`: missing dir, root and category discovery, deep nesting, ignored folders/files/tests/templates, helper classes, fallback type, built-in redeclaration, stable order, reserved `kits/`.
- `scanForWidgetKits`: no kits, manifest metadata/categories/overrides, folder-name fallback, hidden kits.

### `widgetSorter.test.ts` — 5 tests
Visual-hierarchy widget ordering.
- Non-array passthrough; forms first then groupboxes with children in layout order; nested groupboxes resolve to the smallest container; row tolerance; missing bounds handled defensively.

### `webviewUtils.test.ts` — 32 tests
Webview `CabbageUtils` / `CabbageColours` (loaded from the plain-ESM source via the esbuild harness).
- Ranges/channels: default range, `getChannels`, missing/partial range filling, legacy channel synthesis, click vs drag increments, `getChannelId` throw, range/parameter lookups, event lookup, DOM id.
- Math/identity: `clamp`, `map`, `getDecimalPlaces`, `getPath`, unique channel/id generation, plugin-parameter count, file-name extraction.
- `sanitizeForEditor`: removes runtime/internal keys and `range.value`, accepts `{props}`, does not mutate.
- Mode helpers: `getCabbageMode`, `isEditMode`, `isPerformanceMode`.
- `applyWidgetPointerEvents` (jsdom): visible+active → `auto`; inactive/hidden → `none`; falls back to `widget.widgetDiv` and tolerates a missing wrapper.
- `findValidId` (jsdom): closest ancestor div id, direct div id, missing target → `null`.
- `CabbageColours`: RGB(A)/hex conversion, inversion, alpha, named colours, lighten/darken.

### `widgetEventContract.test.ts` — 6 tests
Webview widget → backend message contract (real widget classes loaded via the esbuild harness).
- `button`/`checkBox`/`optionButton` pointer events emit `controlData` with the right `channel`, `value`, and `gesture`.
- Edit-mode mounts do not register performance listeners.
- An inactive button emits no `controlData`.
- A label's background rect sets `pointer-events="none"` when inactive and `"all"` when active.

### `widgetInPlaceRendering.test.ts` — 8 tests
Widget lifecycle for render-owned DOM (canvas, Preact/React, Web Components).
- A render-only widget inserts successfully and gets `widgetDiv` before `render()`.
- Value-only and full `widgetJson` updates call `render()`.
- `changes` reports values, top-level props and nested style changes.
- An identical channels array does not trigger a render.
- `mount(widgetDiv, mode)` receives the wrapper, merged bounds and fixed mode.
- `unmountAllWidgets()` unmounts each widget exactly once during a rebuild.

### `genTableLifecycle.test.ts` — 2 tests
The built-in canvas widget after moving canvas setup into mount/render.
- `genTable` mounts/renders its canvas directly into the wrapper.
- Edit-mode mounting does not register performance listeners.

### `widgetMountSmoke.test.ts` — 2 tests
Constructs, mounts and renders every built-in widget and every kit widget in both edit and performance mode.
- All built-in widgets mount/render/unmount without throwing.
- All kit widgets load, mount/render/unmount without throwing.

### `widgetUnmountCleanup.test.ts` — 3 tests
One-shot cleanup for widgets with resources outside their own subtree.
- `comboBox` removes its document pointerdown listener.
- `keyboard` removes its document MIDI listener.
- `xyPad` cancels its active animation frame.

### `widgetProps.test.ts` — 3 tests
Framework-owned widget props.
- Common defaults, forced `type` and widget overrides.
- Reactive pointer-events proxy installation.
- Existing reactive props objects are not double-wrapped.

### `widgetBaseClass.test.ts` — 2 tests
Optional `CabbageWidget` base class.
- Copies `static initialProps`, records declared channel names and exposes `value()`.
- `sendValue()` updates the channel and sends through the shared VS Code handle.

### `numberSliderLabel.test.ts` — 6 tests
`numberSlider` static label rendering (real widget class loaded via the esbuild harness).
- No label region when `label.text` is empty.
- Default/`auto`/`above` put the label above the value; `bottom`/`below` place it below.
- `left`/`right` split the box horizontally.
- `style.label.*` typography is applied and the label text is HTML-escaped.

### `webviewPropertyPanel.test.ts` — 11 tests
Webview `PropertyPanel` serialization/minimization.
- `applyExcludes`: simple keys recursively, dot-notation keys, non-object passthrough, default exclude keys.
- `minimizePropsForWidget`: strips defaults but keeps changed values and identity, preserves channel ids, omits default form channels, honours `serializedChildren`, emits `null` deletion signals, falls back to full props with no identifier, never mutates live props.

### `helpers/loadWebviewModule.ts` — not a test (harness)
Bundles a webview ES module with **esbuild** to CommonJS, auto-stubs its dependency graph, and evaluates it; also installs **jsdom** globals. `aliases` maps stable `cabbage` specifiers to real source files when loading kit widgets. Use it for new webview tests:

```ts
import { installDom, loadWebviewModule } from './helpers/loadWebviewModule';

before(async () => {
    installDom();
    ({ MyWidget } = await loadWebviewModule('src/cabbage/widgets/myWidget.js', {
        stubs: { './sharedState.js': 'export let vscode = null; export function getCabbageMode() { return "x"; }' },
    }));
});
```

---

## Integration tests (`src/test/integration/`)

### `extension.test.ts` — 4 tests
Extension lifecycle through a real VS Code host.
- Extension is discoverable, activates without throwing, registers its core commands, and formats a `.csd` through the `cabbage.formatDocument` command.

### `commands.test.ts` — 5 tests
Document-transforming commands against real `.csd` files.
- `cabbage.reorderWidgets` (visual ordering), `cabbage.addCabbageSection` (top placement), `cabbage.expandCabbageJSON`, `cabbage.collapseCabbageJSON`, `cabbage.moveCabbageSection`.

### `backend.test.ts` — 1 test
Extension host → backend messaging via a **fake `CabbageApp`** (no Csound required).
- A fixture `.csd` (`fixtures/widgetEvents.csd`) is compiled while `cabbage.pathToCabbageBinary` points at a stand-in executable (`fixtures/fakeCabbageApp.js`) that records its stdin to a log. The test asserts the running extension spawns the fake backend and forwards the `onFileChanged` message for the fixture.
- Skipped on Windows (the fake relies on a Unix shebang); CI runs integration tests on Linux.

Fixtures:
- `fixtures/widgetEvents.csd` — a form plus a spread of widgets (button, checkBox, optionButton, comboBox, listBox, rotary/horizontal/vertical sliders, and an `active:false` label over a slider) used as the compile target.
- `fixtures/fakeCabbageApp.js` — the fake backend executable, recording stdin JSON lines to `$CABBAGE_TEST_FAKE_LOG`.

---

## Currently not covered

These are known gaps (see the plan notes; adding them should also add an entry here):

- Real Csound backend round-trips (actual audio, `prints`/`printks` output). The fake-backend test covers the extension→backend pipe, but not the Csound engine itself (needs the packaged binary).
- Full widget-interaction simulation for geometry-heavy widgets (sliders, combo boxes, genTable, …) under jsdom. Only the discrete-click widgets (button, checkBox, optionButton) and label pointer-events are covered so far.
- End-to-end plugin export (bundle copying, binary renaming, resource placement). Unit coverage is limited to the platform resource-root helper (`cabbageResourcePath.test.ts`).
- Widget insert/edit/duplicate flows driven from the webview (need webview command simulation).
- Cabbage 2 instrument import and `goToDefinition`/`jumpToWidgetObject` (need dialog mocking/editor fixtures).
