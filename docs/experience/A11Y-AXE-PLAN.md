# Desktop accessibility axe sweep

**Status: implemented for Desktop (jsdom overlays in S15 + real-browser sweep
in S20, re-swept clean in S21), 2026-12-22.** `axe-core` is an exact
devDependency of the Desktop workspace. The S15 test sweeps `SettingsDialog`
and `CommandPalette` in jsdom and writes
`desktop/evidence/a11y/axe-report.json`. S20 adds a headless Chromium sweep
(`desktop/scripts/a11y-browser-sweep.mjs`) over the built Desktop web shell and
the real App shell states at 320/768/1440 with `color-contrast` enabled; it
writes `desktop/evidence/a11y/axe-browser-report.json`. The S20 run reported
**76 violation nodes (26 critical, 50 serious)** across three rules; S21 fixed
all three rule groups (`d44811c5`, `ecf55c6a`, `f2e9682e`). C1.16 (#492,
`fa6d239d`) fixes the six `aria-valid-attr-value` incompletes and fails the
browser sweep on new non-contrast incomplete nodes. The current committed artifact
retains **197 incomplete raw `color-contrast` nodes**: axe reports 143 with
gradient backgrounds, 48 with overlap/obscuring, and six with background
images, which require a computed or manual contrast check; see §7.
The lab-console capture (#490, `3c95da7d`) now requires axe. Unresolved
contrast nodes remain separate manual-review work; #492's zero-violation
browser capture does not independently prove the historical jsdom component
artifact's incompletes are fixed or imply whole-application WCAG conformance.

Related documents:
[`docs/experience/KEYBOARD-AND-A11Y.md`](KEYBOARD-AND-A11Y.md) (P0-2 tracks
the axe evidence), [`docs/experience/INDUSTRY-STANDARDS.md`](INDUSTRY-STANDARDS.md),
[`docs/experience/HIG-CHECKLIST.md`](HIG-CHECKLIST.md).

## 1. What exists today (verified 2026-12-21)

| Check | Result |
|---|---|
| `desktop/package.json` devDependencies | Adds `axe-core` pinned to `4.14.1` (exact, no caret). No `vitest-axe` or `jest-axe` wrapper is installed; the test calls `axe.run` directly. |
| `desktop/package-lock.json` | Updated by npm 11.21.3 on Node v24.24.0; `npm ci` succeeds from the lockfile. |
| `desktop/src/features/__tests__/a11y-axe.test.tsx` | Committed axe-core sweep for `SettingsDialog` and `CommandPalette`. Fails on any `serious` or `critical` violation. |
| `desktop/evidence/a11y/axe-report.json` | Committed machine-readable artifact written by the test: axe-core version, per-component violation counts, rule ids, pass/incomplete/inapplicable counts, totals. No timestamp or other volatile field. |
| `desktop/src/features/__tests__/a11y-semantics.test.tsx` | Existing dependency-free role/name test; still passes alongside the axe sweep. |
| `desktop/scripts/a11y-browser-sweep.mjs` | S20 real-browser sweep script (Playwright Chromium + Vite preview/dev server). Fails if `axe-core` is missing or the web build is absent; exits 1 on serious/critical violations, non-contrast incomplete nodes such as broken ARIA references, page errors or failed states while still writing the artifact. Contrast incompletes (including gradient, overlap/obscuring and background-image candidates) remain review candidates, not passes. Usage in `desktop/scripts/a11y-browser-sweep.README.md`. |
| `desktop/evidence/a11y/axe-browser-report.json` | Committed browser artifact (`dirgha.desktop.a11y.axe-browser-report/1`), regenerated for C1.16: axe-core `4.14.1`, Chromium `154.0.8037.57`, 33 runs (11 states x 320/768/1440), **0 violation nodes** (0 critical/serious/moderate/minor), 917 passes, 197 incomplete, 1162 inapplicable, 0 page errors, 0 horizontal overflow; per-run counts, rule ids, node targets, no timestamps, deterministic `artifactSha256`. The historical S21-3 result is preserved below. |
| `scripts/capture-lab-console-screens.mjs` | Required, scoped browser evidence (#490 `3c95da7d`): `requireAxePath()` resolves an existing `AXE_PATH` override or the installed
  `axe-core` package's minified module entry and fails closed when it is unavailable. Commits `docs/lab/evidence/lab-console-a11y-{320,768,1440}.json` and `lab-console-evidence.json`; `scripts/__tests__/capture-lab-console-screens.test.mjs` covers the boundary. This is lab-console coverage only and does not replace Desktop browser sweep or disabled-rule review. |

### Harness reused by the axe test

- `desktop/vite.config.ts`: Vitest `environment: "jsdom"`,
  `exclude: ["node_modules/**", "e2e/**"]`,
  `setupFiles: ["./src/app/i18n-test-setup.ts"]`.
- `.github/workflows/ci-heavy.yml` `desktop` job: runs from `desktop/` with Node 24
  and npm 11 (`npm ci`, `npm run typecheck`, `npm test`, `npm run build:web`).
  `npm test` is `vitest run`, so the new test and its artifact write run in CI
  with no workflow change.
- Fixtures and cleanup follow `SettingsDialog.test.tsx` and
  `CommandPalette.test.tsx`: `fakeRuntime()`, the `settings`/`project`/`thread`
  fixtures, `makeContext()`, `ResizeObserver` and `scrollIntoView` stubs,
  locale/hash reset, `__resetEscapeLayersForTests()` and
  `__resetDialogsForTests()`.

## 2. How to run

Run on Linux/CI or the Linux test server, not the laptop (laptop policy). From
`desktop/`:

```bash
npm ci
npx vitest run src/features/__tests__/a11y-axe.test.tsx src/features/__tests__/a11y-semantics.test.tsx
npm run typecheck

# S20 real-browser sweep (needs a Chromium Playwright can launch)
npm run build:web
node scripts/a11y-browser-sweep.mjs
```

The browser sweep accepts `--widths=320,1440`, `--states=...`, `--out=...`
and `--chromium=/path/to/chrome`; see
`desktop/scripts/a11y-browser-sweep.README.md`. It requires
`dist` to be built first and fails hard when `axe-core` is absent (it does
not silently skip).

The axe test writes `desktop/evidence/a11y/axe-report.json` on every run,
including a failing run, so a regression leaves the exact rule ids and node
targets in the artifact. When invoked from the repository root the test falls
back to `<cwd>/desktop/evidence/a11y/axe-report.json`; `npm test` and
`npx vitest run` from `desktop/` use `desktop/` directly.

## 3. What the test asserts

- Runs `axe.run(container, { rules: { "color-contrast": { enabled: false } } })`
  on the rendered Settings dialog and the rendered Command Palette dialog.
- Guards against a silent no-op: the result must name `axe-core` as its test
  engine and must have evaluated at least one rule
  (`passes + violations + incomplete > 0`).
- Records all violation impacts (`critical`, `serious`, `moderate`, `minor`,
  `total`) in the artifact, then fails only on `serious` or `critical`
  violations with the full axe violation JSON in the assertion message. No
  other rule is disabled.
- Writes the artifact from `afterAll` with sorted components and sorted rule
  ids/node targets so repeated runs are byte-identical.

### Artifact shape (`desktop/evidence/a11y/axe-report.json`)

- `schema`: `dirgha.desktop.a11y.axe-report/1`
- `generator`: `desktop/src/features/__tests__/a11y-axe.test.tsx`
- `axeCoreVersion`: `4.14.1`
- `environment`: `jsdom`
- `disabledRules`: the single `color-contrast` disable and its reason
- `components`: one entry per component with `violations` counts,
  `seriousOrCritical`, `violationIds`, `incompleteIds`, `passes`,
  `incomplete`, `inapplicable`, and `details` (`id`, `impact`, `help`, `nodes`)
- `totals` and `seriousOrCritical`

## 4. Real-browser sweep (S20, 2026-12-21; re-swept in S21, 2026-12-22)

`desktop/scripts/a11y-browser-sweep.mjs` runs `axe-core` `4.14.1` in headless
Chrome for Testing `160.0.8195.19` at 320x800, 768x1024 and 1440x900 with the
WCAG 2 A/AA + 2.1 A/AA tags (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`),
`color-contrast` enabled and **no disabled rules**. It covers two targets:

- **Built Desktop web shell** (`desktop/dist`, build `2.2.8`, build id
  `d77ce2ddfb47d1d3e072`, served by `vite preview` without a backend): state
  `web-shell-no-backend`, which renders the real shell with the runtime
  connection-lost notice and the onboarding/empty state.
- **Real Desktop App shell via the screenshot harness**
  (`desktop/screenshot.html` + `desktop/src/screenshot/harness.tsx` with the
  committed deterministic fake runtime in
  `desktop/src/screenshot/fixtures.ts`): states `onboarding`, `chat-thread`,
  `plan-review`, `artifacts`, `notifications`, `settings-updates`,
  `settings-search`, `enterprise-control-plane`, `enterprise-evidence` and
  `command-palette`. Fixture data only; no network or sidecar calls.

Each run waits for the state to settle (stable body text for 1.5 s; the web
shell additionally waits 3.5 s after its connection-lost notice), disables
animations/transitions for the final paint, and records violations, passes,
incomplete and inapplicable counts. The artifact has no timestamps and carries
a deterministic `artifactSha256` over its run data.

### Results (33 runs = 11 states x 3 viewports)

The historical S20/S21 measurements are retained below. The S21 column records
the preceding round, not the current C1.16 artifact.

**Current C1.16 artifact (Chromium `154.0.8037.57`, 2026-12-26): 33 runs,
0 violations, 917 passes, 197 raw `color-contrast` incompletes, 1,162
inapplicable, and 0 semantic incompletes, page errors or horizontal overflow.**

| Metric | S20 (2026-12-21) | S21 re-sweep (2026-12-22, historical) |
|---|---|---|
| Violation nodes | **76** (critical 26, serious 50, moderate 0, minor 0) | **0** (0 critical, 0 serious, 0 moderate, 0 minor) |
| Runs with serious/critical violations | 28 of 33 | 0 of 33 |
| Passes | 909 | **913** |
| Incomplete | 203 (197 `color-contrast` + 6 `aria-valid-attr-value`) | 203 (197 `color-contrast` + 6 `aria-valid-attr-value`) |
| Inapplicable | 1166 | 1166 |
| Horizontal overflow / page errors / failed states | 0 / 0 / 0 | 0 / 0 / 0 |

| Rule | Impact | S20 nodes / runs | Where | S21 fix |
|---|---|---|---|---|
| `aria-required-attr` | critical | 7 / 7 (1440 px only) | `ConversationSplitter` (`desktop/src/features/thread/ConversationSplitter.tsx`) | `d44811c5`: `role="separator"` exposes `aria-valuemin`/`aria-valuemax`/`aria-valuenow`/`aria-valuetext`, tracked through drag and resize (`ConversationSplitter.test.tsx:152, 170, 183`). |
| `aria-required-children` | critical | 19 / 19 (all widths) | `TabStrip` (`desktop/src/features/shell/TabStrip.tsx`) | `ecf55c6a`: `role="tablist"` sits on the tabs-only container and the new-tab `+` button is a sibling outside it (`ShellChrome.test.tsx:178`). |
| `label-content-name-mismatch` | serious | 50 / 27 (all widths) | `DesktopSidebar` command-palette button, `ModelPicker` trigger, `SessionRow` button | `f2e9682e`: the accessible names now include the visible text (palette button relies on its visible label plus shortcut hint, `ModelPicker` names the model and effort it shows, `SessionRow` appends the badge text); tests updated in `App.test.tsx`, `ModelPicker.test.tsx`, `DesktopSidebar.test.tsx`, `SessionRow.test.tsx`, `SessionTree.test.tsx` and `lanesJourney.test.tsx`. |

The historical S21 artifact records none of the three rules as a violation.

Honest contrast note: the historical S21 re-sweep, with `color-contrast`
enabled, produced **0 violations** but left 197 contrast nodes and six
`aria-valid-attr-value` nodes incomplete. C1.16 retains **197 unresolved
contrast nodes**: 143 gradient, 48 overlap/obscuring, and six
background-image reasons. They are neither passes nor verified failures and
still need a manual/computed check; the equivalent pending-thread startup
reference is also fixed.

### Artifact shape (`desktop/evidence/a11y/axe-browser-report.json`)

- `schema`: `dirgha.desktop.a11y.axe-browser-report/1`
- `generator`: `desktop/scripts/a11y-browser-sweep.mjs`
- `axeCoreVersion`, `browserVersion`, `targets` (web build metadata + harness
  description), `standard` (tags, contrast enabled, disabledRules empty)
- `viewports`, `states`, and `runs` (state, target, viewport, violation counts,
  `seriousOrCritical`, `violationIds`, `incompleteIds`, `passes`, `incomplete`,
  `inapplicable`, `horizontalOverflow`, `details` with rule id/impact/help/node
  targets/html/failure summary, `incompleteDetails`, `semanticIncomplete` on
  successful sweeps (nodes not already needing a contrast review), `pageErrors`)
- `totals`, `seriousOrCritical`, `semanticIncomplete` (aggregate non-contrast incomplete nodes), `artifactSha256`

## 5. What axe in jsdom covers — and what it cannot

Recorded on 2026-12-21 from the committed run (Node v24.24.0, npm 11.21.3,
Vitest 5.1.2, Linux):

| Component | Passes | Violations (critical/serious/moderate/minor) | Incomplete | Inapplicable |
|---|---|---|---|---|
| `CommandPalette` | 21 | 0 / 0 / 0 / 0 | 0 | 67 |
| `SettingsDialog` | 28 | 0 / 0 / 0 / 0 | 0 | 60 |

What the jsdom run does check: static ARIA/HTML rule violations axe can decide
from the DOM — roles and accessible names, required ARIA attributes and valid
attribute values, duplicate ids, label/control associations, heading order,
list/listitem structure, dialog/modal attributes, and similar rule-based
markup checks on the rendered overlay markup.

What it does **not** check (and does not claim):

- **Colour contrast** — disabled because jsdom has no layout or canvas. The
  token gate (`scripts/design-conformance.mjs`) covers semantic palettes and
  CLI themes; rendered Desktop contrast still needs a browser audit.
- **Focus visibility, focus order, focus traps and Escape behaviour** — axe
  cannot judge runtime keyboard behaviour; jsdom has no real focus ring or
  paint. Existing keyboard tests and the planned P0-1 browser audit cover
  these separately.
- **Target size (24×24 CSS px)** — no layout in jsdom; the CSS rule is checked
  by text assertions only.
- **Rendered layout at 320/768/1440 px, overflow, reduced motion, animations**
  — no layout engine in jsdom.
- **Screen-reader output and real browser quirks** — not simulated.
- **Other Desktop surfaces** — only `SettingsDialog` and `CommandPalette` are
  in this sweep; the Inspector, sidebar, transcript, approval card and web
  build are not yet covered.

## 6. First-run triage rule (unchanged)

Do not add blanket rule disables. Only `color-contrast` is disabled, for the
jsdom limitation above. If axe reports a serious or critical violation in a
component, fix the markup or record the exact rule, node target and owner
before merging. Moderate/minor violations are recorded in the artifact and
should be triaged rather than silently ignored.

## 7. Remaining work — close the rest of P0-2

S20 added the Desktop browser sweep for 11 states at 320/768/1440 px with
contrast enabled; S21 fixed its three rule findings and C1.16 resolved its
six invalid ARIA references without converting the unresolved contrast
backgrounds into apparent passes. Integrated follow-ups and remaining limits:

1. **Resolved: the six `aria-valid-attr-value` incompletes.** The workspace
   region pointed to `thread-title` on six enterprise destination runs, where
   the Threads heading is absent (`App.tsx`). The region now uses its localised
   `Workspace` accessible name on those destinations and retains the Threads
   heading association when visible. `App.test.tsx` also checks the pending
   startup skeleton and its readiness transition alongside every enterprise
   destination. The browser sweep fails on new
   non-contrast incomplete nodes; the regenerated 197-node raw contrast backlog
   below still needs a computed contrast check or manual review and is neither
   a pass nor a violation.
2. **Integrated (#490): Lab console capture.** Chromium/Playwright axe at
   320/768/1440 with contrast enabled is committed under `docs/lab/evidence/`.
   `requireAxePath()` in `scripts/capture-lab-console-screens.mjs` makes a
   missing axe dependency a hard failure. Lab-only exclusions remain.
3. **Surfaces not in this sweep**: live-backend and Tauri native windows, dark
   theme, Inspector/sidebar/transcript/approval card/terminal/editor/LSP
   overlay states, and the built web shell after a real access link. The
   harness states are fixture-only.
4. **P0-1 partially addressed (#486/#499)**: the first-run Chromium round and
   later five-fixture audit cover explicit keyboard/focus/24px-target paths.
   They do not cover the whole application, native windows, screen readers,
   dark theme or every unvisited/hidden control.

## 8. Verification performed for these lanes

Executed on `dirgha-server` (Linux) under the turnstile lease with Node
v24.24.0 and npm 11.21.3, in a copy of the `desktop/` workspace:

| Check | Result |
|---|---|
| `npm install --save-dev --save-exact axe-core` | Added `axe-core` `4.14.1`; updated `desktop/package.json` and `desktop/package-lock.json`. |
| `npm ci` | Succeeded from the updated lockfile (258 packages). |
| `npx vitest run src/features/__tests__/a11y-axe.test.tsx src/features/__tests__/a11y-semantics.test.tsx` | 2 files passed, 6 tests passed (2 axe + 4 semantics). |
| Repeat `npx vitest run src/features/__tests__/a11y-axe.test.tsx` | 2 tests passed; `desktop/evidence/a11y/axe-report.json` byte-identical to the first run (same sha256). |
| `npx tsc --noEmit` | Exit 0, no diagnostics. |

S20 browser sweep, same Linux test server under the turnstile lease. The server
had no Node 24 binary, so Node v22.23.5 and npm 10.9.9 were used; `npm ci` and
`build:web` both succeeded:

| Check | Result |
|---|---|
| `npm ci` | Added 258 packages from the lockfile, exit 0. |
| `npm run build:web` | Exit 0; `tsc --noEmit` clean, Vite built the web bundle in 51.50 s (build id `633598f1cdbfbf09376b`). |
| `node scripts/a11y-browser-sweep.mjs` | 33 runs, 0 failed states, 0 page errors; wrote `desktop/evidence/a11y/axe-browser-report.json` with 76 violation nodes (26 critical, 50 serious), 909 passes, 203 incomplete; exit 1 as designed for serious/critical findings. |
| Repeat of the built web-shell state (`--states=web-shell-no-backend`) | Stable after the settle wait: 320 px 21 passes / 4 incomplete / 0 violations; 768 px and 1440 px 24 passes / 0 incomplete / 1 serious each. |

S21 re-sweep (commit `f2e9682e`), read from the committed artifact in this docs
lane and not re-executed here:

| Check | Result |
|---|---|
| `desktop/evidence/a11y/axe-browser-report.json` | 33 runs (11 states x 3 viewports), **0 violation nodes** (0 critical, 0 serious, 0 moderate, 0 minor), 913 passes, 203 incomplete (197 `color-contrast` + 6 `aria-valid-attr-value`), 1166 inapplicable, 0 page errors, 0 horizontal overflow; `artifactSha256` `962dce7aa80bb7581708b0718c507d4390ebc13bf082d549a4192af518a9aed5`; built web shell build id `d77ce2ddfb47d1d3e072`. |

Local docs gates on the worktree after the doc edits are recorded in the lane
report; `docs/EVIDENCE-INDEX.md` is owned by another lane and was not edited.
