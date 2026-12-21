# Desktop accessibility axe sweep

**Status: implemented (jsdom component sweep) in S15, 2026-12-21.** `axe-core`
is now an exact devDependency of the Desktop workspace, a committed test runs
it against `SettingsDialog` and `CommandPalette`, and the test writes a
committed deterministic artifact at `desktop/evidence/a11y/axe-report.json`.
The real-browser axe sweep of the built Desktop web shell and the lab console
is still open; see §6.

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
| `scripts/capture-lab-console-screens.mjs` | Still optional (`findAxe()`): resolves `axe-core` from the repo root `node_modules`, `AXE_PATH`, or a Lighthouse path; otherwise logs `axe skipped (axe-core not found)` and does not fail. Installing `axe-core` under `desktop/` does not change that lookup unless `AXE_PATH` points at `desktop/node_modules/axe-core/axe.min.js`. It covers the lab console only. |

### Harness reused by the axe test

- `desktop/vite.config.ts`: Vitest `environment: "jsdom"`,
  `exclude: ["node_modules/**", "e2e/**"]`,
  `setupFiles: ["./src/app/i18n-test-setup.ts"]`.
- `.github/workflows/ci.yml` `desktop` job: runs from `desktop/` with Node 24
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
```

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

## 4. What axe in jsdom covers — and what it cannot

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

## 5. First-run triage rule (unchanged)

Do not add blanket rule disables. Only `color-contrast` is disabled, for the
jsdom limitation above. If axe reports a serious or critical violation in a
component, fix the markup or record the exact rule, node target and owner
before merging. Moderate/minor violations are recorded in the artifact and
should be triaged rather than silently ignored.

## 6. Remaining work — close the real-browser half of P0-2

The jsdom sweep is a component regression guard and a committed artifact for
two overlays; it is not a real-browser audit. To finish P0-2 in
`docs/experience/KEYBOARD-AND-A11Y.md`:

1. Add a Chromium/Playwright pass that loads the built Desktop web shell
   (`npm run build:web` in `desktop/`) and the lab console at 320, 768 and 1440
   px, injects `axe-core`, and runs the WCAG 2 A/AA and 2.1 A/AA tags with
   contrast enabled.
2. Make a missing axe-core a hard failure instead of the current
   `axe skipped (axe-core not found)` path in
   `scripts/capture-lab-console-screens.mjs`.
3. Commit the browser JSON result (widths, build id, violation counts) beside
   the jsdom artifact and record the real-browser result in
   `docs/experience/KEYBOARD-AND-A11Y.md` P0-2 and the axe row.

## 7. Verification performed for this lane

Executed on `dirgha-server` (Linux) under the turnstile lease with Node
v24.24.0 and npm 11.21.3, in a copy of the `desktop/` workspace:

| Check | Result |
|---|---|
| `npm install --save-dev --save-exact axe-core` | Added `axe-core` `4.14.1`; updated `desktop/package.json` and `desktop/package-lock.json`. |
| `npm ci` | Succeeded from the updated lockfile (258 packages). |
| `npx vitest run src/features/__tests__/a11y-axe.test.tsx src/features/__tests__/a11y-semantics.test.tsx` | 2 files passed, 6 tests passed (2 axe + 4 semantics). |
| Repeat `npx vitest run src/features/__tests__/a11y-axe.test.tsx` | 2 tests passed; `desktop/evidence/a11y/axe-report.json` byte-identical to the first run (same sha256). |
| `npx tsc --noEmit` | Exit 0, no diagnostics. |

Local docs gates on the worktree after the doc edits are recorded in the lane
report; `docs/EVIDENCE-INDEX.md` is owned by another lane and was not edited.
