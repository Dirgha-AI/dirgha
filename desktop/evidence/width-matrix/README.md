# DESK-32 — Responsive width matrix evidence

## Command run

```
cd desktop
node scripts/run-width-matrix.mjs --out=evidence/width-matrix
```

`--out=evidence/width-matrix` was passed so the artifacts land in this evidence
folder (the runner resolves `--out` relative to `desktop/`, default is
`test-results/width-matrix`). No other flags were used; the runner accepts only
`--widths=`, `--suite=` and `--out=` and rejects anything else, so it was run
with its default widths and default suite. No `package.json` or source file was
modified.

## Date

2026-12-20, 11:40:19 UTC (`generatedAt` in `width-matrix.json`).
Host: 8 GB Windows laptop, local run. Whole matrix took ~2.5 s of test time.

## Result

| width | exit | tests | passed | failed | suite errors | duration |
|---|---|---|---|---|---|---|
| 320 px | 0 | 5 | 5 | 0 | 0 | 0.674 s |
| 768 px | 0 | 5 | 5 | 0 | 0 | 0.431 s |
| 1440 px | 0 | 5 | 5 | 0 | 0 | 1.387 s |
| **total** | **0** | **15** | **15** | **0** | **0** | — |

**PASS — 15/15.** No failing rows, so there is no error text to report.

## Coverage

Widths: **320, 768, 1440** (the suite's declared `MATRIX_WIDTHS`).
Suite: `src/qa/widthMatrix.test.tsx`, driven per width through
`DESKTOP_VIEWPORT_WIDTH`; the suite installs `window.innerWidth`/`innerHeight`
and a `matchMedia` shim that answers `max-width`/`min-width` queries from that
number.

Five assertions executed at every width:

1. `runs at a matrix width` — the active width is one of the matrix widths and
   `window.innerWidth` matches it.
2. `resolves the narrow and floating media queries for this width` —
   `useMediaQuery(NARROW_LAYOUT)` equals `width <= 720`, `useMediaQuery(FLOATING_REVIEW)`
   equals `width <= 1180`. This is the real breakpoint boundary check:
   320 → narrow + floating, 768 → wide + floating, 1440 → wide + docked.
3. `keeps the navigation drawer available only on narrow windows` — drawer
   reveals and opens only at `<= 720 px`.
4. `keeps both onboarding launch paths reachable` — "Configure model" and
   "Open project folder" buttons both present in the DOM.
5. `keeps checklist progress and skip reachable` — progressbar, "Skip for now"
   and three step buttons present in the DOM.

## What this evidence does NOT prove

Screenshots were not captured, and the runner says so itself
(`visualEvidence.screenshots = false`):

> No browser or Electron harness is available in this environment; jsdom cannot
> render pixels. DOM assertions and JUnit/JSON results are recorded instead.

So this is a DOM/logic matrix, not a pixel matrix: it proves the responsive
branch decisions and the reachability of primary controls at each width, not
that the layout looks correct. Real visual verification at 320/768/1440 still
needs a browser or Electron/Tauri run.

## Artifacts

- `width-matrix.xml` — JUnit, one `<testsuite>` per width, 15 `<testcase>` rows.
- `width-matrix.json` — combined report (per-width tests, failures, totals, `visualEvidence`).
- `width-320.json`, `width-768.json`, `width-1440.json` — raw per-width vitest
  JSON reporters, kept so any row can be re-checked against the source run.
