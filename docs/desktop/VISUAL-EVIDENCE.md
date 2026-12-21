# Desktop visual evidence (rendered screenshot matrix)

Status: rendered PNGs captured on 2026-12-20 with headless Chromium at
**320x800**, **768x1024** and **1440x900** for nine desktop screens.

All 27 images (9 screens × 3 widths) live under
`docs/validation/screenshots/desktop/` with an auto-generated `INDEX.md`
(path + byte size per cell).

## Matrix

| Screen | 320x800 | 768x1024 | 1440x900 |
|---|---|---|---|
| Onboarding checklist (`onboarding`) | [320/onboarding.png](../validation/screenshots/desktop/320/onboarding.png) | [768/onboarding.png](../validation/screenshots/desktop/768/onboarding.png) | [1440/onboarding.png](../validation/screenshots/desktop/1440/onboarding.png) |
| Chat / thread (`chat-thread`) | [320/chat-thread.png](../validation/screenshots/desktop/320/chat-thread.png) | [768/chat-thread.png](../validation/screenshots/desktop/768/chat-thread.png) | [1440/chat-thread.png](../validation/screenshots/desktop/1440/chat-thread.png) |
| Plan review (`plan-review`) | [320/plan-review.png](../validation/screenshots/desktop/320/plan-review.png) | [768/plan-review.png](../validation/screenshots/desktop/768/plan-review.png) | [1440/plan-review.png](../validation/screenshots/desktop/1440/plan-review.png) |
| Artifacts preview (`artifacts`) | [320/artifacts.png](../validation/screenshots/desktop/320/artifacts.png) | [768/artifacts.png](../validation/screenshots/desktop/768/artifacts.png) | [1440/artifacts.png](../validation/screenshots/desktop/1440/artifacts.png) |
| Notifications settings (`notifications`) | [320/notifications.png](../validation/screenshots/desktop/320/notifications.png) | [768/notifications.png](../validation/screenshots/desktop/768/notifications.png) | [1440/notifications.png](../validation/screenshots/desktop/1440/notifications.png) |
| Settings / updates (`settings-updates`) | [320/settings-updates.png](../validation/screenshots/desktop/320/settings-updates.png) | [768/settings-updates.png](../validation/screenshots/desktop/768/settings-updates.png) | [1440/settings-updates.png](../validation/screenshots/desktop/1440/settings-updates.png) |
| Settings search (`settings-search`) | [320/settings-search.png](../validation/screenshots/desktop/320/settings-search.png) | [768/settings-search.png](../validation/screenshots/desktop/768/settings-search.png) | [1440/settings-search.png](../validation/screenshots/desktop/1440/settings-search.png) |
| Enterprise control plane (`enterprise-control-plane`) | [320/enterprise-control-plane.png](../validation/screenshots/desktop/320/enterprise-control-plane.png) | [768/enterprise-control-plane.png](../validation/screenshots/desktop/768/enterprise-control-plane.png) | [1440/enterprise-control-plane.png](../validation/screenshots/desktop/1440/enterprise-control-plane.png) |
| Enterprise offline evidence (`enterprise-evidence`) | [320/enterprise-evidence.png](../validation/screenshots/desktop/320/enterprise-evidence.png) | [768/enterprise-evidence.png](../validation/screenshots/desktop/768/enterprise-evidence.png) | [1440/enterprise-evidence.png](../validation/screenshots/desktop/1440/enterprise-evidence.png) |

## How to regenerate

From the repository root:

```bash
cd desktop
node scripts/desktop-screenshots.mjs
```

The script `desktop/scripts/desktop-screenshots.mjs` starts a local Vite server for `desktop/screenshot.html`, mounts
the real `App` from `src/screenshot/harness.tsx` against the deterministic
fake runtime in `src/screenshot/fixtures.ts`, drives the shell in headless
Chromium through Playwright, and writes the PNGs plus `INDEX.md`.

Optional flags: `--widths=320,768`, `--scenes=onboarding,artifacts`,
`--out=<dir>`, `--chromium=<path>`.

If no Chromium is found the script prints
`SKIP: Chromium is not available on this host; no PNGs were written.` and
exits 0. It looks at `DESKTOP_SCREENSHOT_CHROMIUM`, `/usr/bin/chromium-browser`,
`/usr/bin/chromium`, `/usr/bin/google-chrome`, and the Playwright browser
cache.

Validation test (checks script presence, PNG header/dimensions, file size,
index, doc and the skip path):

```bash
cd desktop
./node_modules/.bin/vitest run src/screenshot/screenshotMatrix.test.ts
```

## What is real vs fixture (honesty note)

- **Real:** the full desktop React shell (`App`, sidebar, thread header,
  conversation, inspector/side pane, settings dialog, control-plane and
  evidence pages), production CSS/tokens/fonts, and the real user click path
  used to open settings, artifacts, notifications, updates and destinations.
- **Fixture:** all RPC responses and local data come from
  `src/screenshot/fixtures.ts`. There is no sidecar, network, database or
  filesystem access. Update availability (`2.2.4`), chat history, plan steps,
  the HTML artifact and diagnostics numbers are illustrative fixture data, not
  live measurements.
- **Onboarding screen:** fixture profile has no configured provider, no
  project and no turns, so the checklist shows `0 of 3` above the launchpad.
  The checklist is mounted in the App shell as an in-flow dock; skip/progress
  persistence is covered by `App.test.tsx` and `OnboardingChecklist.test.tsx`.
- **Notifications screen:** this base has machine-local notification
  *preferences* (Settings → Notifications), not a separate notification-center
  inbox, so the screenshot shows the preferences card. It is not claimed as a
  notification center.
- **Enterprise screens:** Control plane is the honest unconfigured state (no
  live control-plane connection in the harness); Evidence is the offline
  bundle-verification page with no bundle loaded. They prove shell/layout
  rendering, not a live enterprise backend.
- **Known narrow-width limitation visible in the evidence:** at 320px the
  Settings dialog keeps its 200px navigation rail, which squeezes the content
  column; the screenshot records that real state rather than hiding it.
