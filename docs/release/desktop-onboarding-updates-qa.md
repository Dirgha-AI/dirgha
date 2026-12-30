# Desktop onboarding, updates and QA matrix (D15)

Status: implemented as DOM-level feature modules and tests, with the
checklist mounted in the App shell. Rendered PNG screenshots are produced by
`desktop/scripts/desktop-screenshots.mjs` (real `App` shell + fake runtime in
headless Chromium) at 320x800, 768x1024 and 1440x900; see
`docs/desktop/VISUAL-EVIDENCE.md` and `docs/validation/screenshots/desktop/`.

## Onboarding checklist

`desktop/src/features/onboarding/OnboardingChecklist.tsx` is the first-run
checklist for the three steps that take a fresh profile to its first Turn:

1. **Connect a model provider** (API key or local model server)
2. **Open a workspace**
3. **Send your first message**

Behavior:

- Progress is stored under `dirgha.desktop.onboarding.v1` in local storage
  (`{version: 1, completed: [...], skipped: boolean}`).
- Completion is monotonic. Live signals (`signals` prop) only add completed
  steps; closing a panel never un-completes one.
- **Skip for now** sets `skipped` and hides the checklist on this and later
  launches. `resetOnboardingState` clears it.
- Corrupt, unknown-version or unknown-step values fall back to a fresh
  checklist; unavailable storage never breaks the UI.
- A progress bar exposes `aria-valuenow` so assistive tech and tests read the
  same number the user sees.

The fresh-profile-to-first-turn journey is exercised end to end in
`desktop/src/e2e/desktopJourneys.test.tsx` with a fake first-run backend that
refuses a Turn until a provider and workspace exist.

The checklist is mounted in `desktop/src/App.tsx` as an in-flow dock above
the thread viewport (never a modal), with live signals for provider,
workspace and first-turn completion and persisted skip/progress in
`localStorage`. App-shell mounting tests live in `desktop/src/App.test.tsx`.

After C1.16 (#485) and subsequent recovery fixes, provider readiness comes
from `provider/list` rather than the legacy provider/model settings view.
Enabled API-key, environment and OAuth connections can be usable; a local
no-key connection requires an explicit save or Session selection. Save emits
`saved_and_applied`, returns to Setup and reloads the catalog locally.
Opening Settings shows the live catalog; `provider-upserted` and
reconnect/resume events reload while mounted. `providerReadiness.ts` and
`useProviderConnections.ts` separate readiness from monotonic checklist
progress. The model chip never falls back to the unconnected Ollama template.

Provider, refresh, recovery and first-turn paths have DOM coverage in
`providerReadiness.test.ts`, `useProviderConnections.test.tsx` and the App
tests. `connectionDraft.ts` and its tests cover the validate-save contract;
persisting a key alone does not prove token validity. Broker-side model
detection/readiness probes below are package evidence, not a substitute for
first-run browser coverage or a composer-liveness claim. First-run browser
and packaged recovery still require their own scoped evidence.

## Update channel

`desktop/src/features/settings/updates/` holds the injectable update policy
in front of the Tauri updater:

- `semver.ts` implements SemVer 2.0.0 precedence, including prerelease
  ordering (`alpha < alpha.1 < beta < beta.2 < beta.11 < rc.1 < release`),
  numeric-vs-alphanumeric identifiers, ignored build metadata, and rejection
  of malformed or leading-zero identifiers.
- `updateChannel.ts` exposes `checkForUpdate({currentVersion, channel,
  installId, fetchReleases})` returning one of `available`, `up-to-date`,
  `offline` or `error`. A failed check is never reported as up to date.
- Channels: `stable` installations receive stable releases; `beta`
  installations receive beta and stable, and the highest eligible version
  wins.
- Staged rollout: each release carries `rolloutPercent` (0-100). Eligibility
  is a deterministic FNV-1a bucket of `installId:version`, so the same
  installation always gets the same answer and a partial rollout can be
  proven in tests.
- Consent: `installUpdate({release, consent}, installer)` is the only path
  that calls the installer. `pending` and `declined` return without running
  it; checking for an update never installs.
- `runDownloadFixture(chunks, listener)` feeds the same progress event shape
  the native updater emits (started/progress/finished) without timers or
  network; `downloadPercent` turns it into the displayed percentage.

The Updates settings card uses the same percentage helper and reports
offline versus unconfigured versus generic failures with distinct, honest
copy.

## 3-width QA matrix

`desktop/scripts/run-width-matrix.mjs` runs the DOM suite at **320, 768 and
1440** by setting `DESKTOP_VIEWPORT_WIDTH`, then writes:

- `desktop/test-results/width-matrix/width-<width>.json` (raw Vitest JSON)
- `desktop/test-results/width-matrix/width-matrix.json` (merged summary)
- `desktop/test-results/width-matrix/width-matrix.xml` (JUnit)

```bash
cd desktop
npm run test:widths
# or: node scripts/run-width-matrix.mjs --widths=320,768,1440 \
#       --suite=src/qa/widthMatrix.test.tsx --out=test-results/width-matrix
```

`desktop/src/qa/widthMatrix.test.tsx` verifies at each width that:

- the suite really runs at a matrix width (`window.innerWidth` matches),
- the narrow (<=720px) and floating-review (<=1180px) media queries resolve
  correctly,
- the navigation drawer only opens on narrow windows,
- the onboarding launch paths, checklist progress and skip stay reachable
  (nothing is width-gated out of the DOM).

CI: `.github/workflows/desktop-qa-matrix.yml` runs the typecheck, the DOM e2e
journeys and the matrix on every desktop pull request, and uploads the
JUnit/JSON report.

### What the DOM matrix does not prove

jsdom has no layout engine, so the JUnit/JSON DOM matrix alone cannot prove
pixel overflow, clipping, stacking or visual regressions. The rendered PNG
matrix at 320/768/1440 is produced separately by
`desktop/scripts/desktop-screenshots.mjs` in headless Chromium and lives in
`docs/validation/screenshots/desktop/` with the honesty note in
`docs/desktop/VISUAL-EVIDENCE.md`.

## Desktop DOM e2e suite

`desktop/src/e2e/desktopJourneys.test.tsx` holds **29 registered cases**: 28
named scenarios plus a guard asserting at least 20 unique names. One
notification-permission scenario is intentionally skipped in jsdom; it must
not be counted as a passing browser notification test. Groups:

| Journey | Scenarios |
|---|---|
| Onboarding | fresh profile, restart persistence, skip persistence, corrupt fallback, fresh profile to first Turn |
| Chat | send once, guidance/queue while running, interrupt, draft survives remount |
| Approvals | allow once, deny, session scope, busy card, resolved outcome |
| Settings | notification preference persistence, corrupt fallback |
| Artifacts | sandboxed HTML iframe, source fallback, read failure |
| Updates | check-only, consent before install, offline, unconfigured channel |
| Notifications / recovery | crashed runtime restart, dismissible error, healthy no-op, busy restart |

```bash
cd desktop
npm run test:dom-e2e
```

These are DOM-level journeys against fake backends, not a browser run; the
Playwright suites in `desktop/e2e/` remain the browser/native layer.
