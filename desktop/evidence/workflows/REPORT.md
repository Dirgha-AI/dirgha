# Desktop workflows verification (lane L6)

Date: 2026-12-20
Worktree: `D:\Programs\Capy\workspace\worktrees\avatars-w3-integration`
Scope: verify the real cross-feature workflows of the desktop app end to end.
No source files were edited. No git write commands were run.

## Commands run

| # | Command (from `desktop/`) | Result | Duration |
|---|---|---|---|
| 1 | `npm run test:dom-e2e` | 1 file passed, 29/29 scenarios passed | 56.47 s (cold) |
| 2 | `npm run test:dom-e2e -- --reporter=verbose` | 29/29 passed (per-scenario evidence in `dom-e2e-verbose.log`) | 21.04 s (warm) |
| 3 | `node scripts/run-width-matrix.mjs --out=D:\Programs\Capy\workspace\tmp\width-matrix-l6` | 15/15 passed across 3 widths | see matrix |

Run 2 exists only to capture per-scenario names and timings; run 1 is the
canonical invocation from `package.json`. Both are green.

## Journey results (DOM e2e, jsdom)

Source: `desktop/src/e2e/desktopJourneys.test.tsx`. Every scenario is a named
`it`. Assertions are summarised; all passed.

| # | Journey | Result | Assertion it proves | Time |
|---|---|---|---|---|
| 1 | onboarding: a fresh profile starts at zero of three | PASS | progressbar `aria-valuenow` = 0; text "0 of 3" | 502 ms |
| 2 | onboarding: progress survives a restart | PASS | "1 of 3" after unmount + remount with same storage | 117 ms |
| 3 | onboarding: skip is persisted and stays dismissed | PASS | checklist renders nothing after skip, before and after remount | 221 ms |
| 4 | onboarding: corrupt stored progress falls back to a fresh checklist | PASS | corrupt `{broken` state → "0 of 3" | 39 ms |
| 5 | onboarding: fresh profile reaches its first Turn and the checklist retires | PASS | provider + workspace + first message flow through the fake backend; `backend.turns` = ["Hello from a fresh profile"]; checklist disappears; persisted `completed` = ["provider-key","workspace","first-message"]; stays dismissed after remount | 690 ms |
| 6 | chat: a prompt is delivered once to the backend | PASS | `onSend` called exactly once with ("Fix the failing test", []) | 292 ms |
| 7 | chat: a running Turn switches to guidance and queueing | PASS | queued text appears in "Queued messages"; `onSend` NOT called while the Turn runs | 458 ms |
| 8 | chat: a queued message offers steer into the running Turn | PASS | "Steer message 1 into the running Turn" button exists | 375 ms |
| 9 | chat: Stop turn interrupts the running Turn | PASS | `onInterrupt` called once | 218 ms |
| 10 | chat: an unsent draft survives a remount | PASS | textarea value preserved after unmount + remount | 360 ms |
| 11 | approvals: Allow once responds with approved_once | PASS | `onRespond("apr-1", "approved_once")` | 56 ms |
| 12 | approvals: Deny responds with denied | PASS | `onRespond("apr-1", "denied")` | 33 ms |
| 13 | approvals: the session action names its exact scope | PASS | button label names `` `rm -rf build` ``; `onRespond("apr-1", "approved_session")` | 35 ms |
| 14 | approvals: a busy card cannot decide twice | PASS | every button disabled while busy | 19 ms |
| 15 | approvals: a resolved card shows the outcome and no actions | PASS | status text contains "Denied"; no buttons | 31 ms |
| 16 | settings: a notification preference persists across a remount | PASS | "Approval requests" toggle still unchecked after remount | 112 ms |
| 17 | settings: corrupt notification preferences fall back to defaults | PASS | corrupt JSON → toggle checked (default) | 35 ms |
| 18 | artifacts: HTML renders in a sandboxed iframe | PASS | iframe titled "Rendered preview"; `sandbox="allow-scripts"`, no `allow-same-origin` | 162 ms |
| 19 | artifacts: text falls back to the source view | PASS | "# Notes" shown as text; no rendered-preview iframe | 29 ms |
| 20 | artifacts: a read failure is shown, not hidden | PASS | "artifact store unavailable" visible | 15 ms |
| 21 | updates: checking offers a release but installs nothing yet | PASS | "Dirgha 2.2.0 is available"; `installUpdate` not called | 67 ms |
| 22 | updates: installation runs only after the user clicks Install | PASS | `installUpdate` called once after clicking "Install 2.2.0"; "Installing" shown | 82 ms |
| 23 | updates: an offline check says so instead of up to date | PASS | "The update service is unreachable…"; never "up to date" | 52 ms |
| 24 | updates: an unconfigured channel is named honestly | PASS | exact text "This build does not configure a signed update channel." | 53 ms |
| 25 | notifications: a crashed runtime announces itself and can restart | PASS | alert present; restart button calls `onRestart` once | 19 ms |
| 26 | notifications: a runtime error can be dismissed | PASS | "Dismiss error" calls `onDismissError` once | 23 ms |
| 27 | recovery: a healthy runtime shows no notice | PASS | renders nothing for a ready runtime | 5 ms |
| 28 | recovery: restart is disabled while a restart is in flight | PASS | restart button disabled while `busy` | 16 ms |
| 29 | registers at least 20 named scenarios | PASS | 28 named scenarios, all unique (≥ 20) | 1 ms |

Failed assertions: **none**. No assertion text to quote.

## Responsive width matrix

Command:
`node scripts/run-width-matrix.mjs --out=D:\Programs\Capy\workspace\tmp\width-matrix-l6`

Matrix: `src/qa/widthMatrix.test.tsx` run at 3 widths.

| Width | Result |
|---|---|
| 320 px | 5 passed, 0 failed |
| 768 px | 5 passed, 0 failed |
| 1440 px | 5 passed, 0 failed |

Total: 15 passed, 0 failed, 0 suite errors.
Artifacts (outside the repo, as required):
`D:\Programs\Capy\workspace\tmp\width-matrix-l6\width-matrix.json`
Screenshots were not captured by the matrix script (DOM-only, no browser harness).

## Playwright web e2e (`desktop/e2e/web.spec.ts`)

Exists: yes. Also present: `native.spec.ts`, `nativeHarness.ts`,
`harnessEnv.ts`, `cssLeaks.ts`, and `playwright.config.ts` (projects `web`
and `native`, chromium, workers: 1).

Needs a live app: the spec starts it itself in `beforeAll` by spawning
`python -m tests.app_server.web_worker <root>` (or `app_server.service` when
installed). It is NOT a suite where you pre-start a dev server. What it needs
on the machine:

- a Python interpreter with the repo's `tests.app_server` package importable:
  `DIRGHA_TEST_PYTHON` if set, else `<repo>/.venv/Scripts/python.exe` (win32).
  **This worktree has no `.venv`**, so the spec cannot run here as-is.
- Playwright chromium installed (`npx playwright install chromium`).
- `git` on PATH (it builds a temp fixture repo).

Operator command (after creating the venv and installing the app deps):

```
cd desktop
npx playwright test --project=web e2e/web.spec.ts
```

Optional live-model variant: set `DIRGHA_WEB_LIVE=1` (raises the timeout to
360 s and drives a real model turn). I did not start any server or run this
suite, per the lane rules.

## What this proves / what it does not prove

Proves:

- The 28 user-facing journeys below hold at the component level: onboarding
  persistence and retirement, chat send/queue/steer/stop/draft, approval
  decisions and their exact payloads, settings persistence and corrupt-storage
  fallbacks, artifact preview sandboxing and error display, update check vs
  install gating and honest offline/unconfigured messages, crashed-runtime
  notice, restart gating, and error dismissal.
- The layouts that the width matrix covers do not break at 320, 768 or
  1440 px in the DOM.
- Where the app persists user state (localStorage, onboarding storage), it
  survives a remount and degrades safely on corrupt data.

Does not prove:

- jsdom is not a real window. No actual rendering, layout, CSS, focus order,
  native dialogs, file pickers, terminal (xterm), monaco editor or Tauri IPC is
  exercised. The e2e file itself says this: it drives real components against
  fake backends.
- The real App Server, real model turns, real filesystem approval round-trips
  and the real updater are not exercised here; those are `web.spec.ts` /
  `native.spec.ts` territory, which were not run (no venv in this worktree).
- Backends are fakes (fake runtime, fake update service, fake first-run
  backend), so this verifies UI contracts, not server behaviour.
- The width matrix is DOM-only: 15 tests is a small slice, not a full visual
  regression suite, and no screenshots were captured.

## Repro notes

- Cold run 56 s, warm run 21 s on this 8 GB machine; both well within bounds.
- Logs: `dom-e2e-verbose.log` (this folder) has the per-scenario output.
- One operator mistake worth recording: `npm run test:dom-e2e` must be run
  from `desktop/`, not the repo root (the root has its own `package.json` and
  no such script).
