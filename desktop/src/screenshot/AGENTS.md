# desktop/src/screenshot

Purpose: render the real desktop `<App>` against deterministic fake backends
for the rendered screenshot matrix (headless Chromium).

Entry points:
- `harness.tsx` — Vite entry mounted by `desktop/screenshot.html`;
  `?screen=<scene>` selects fixture data.
- `fixtures.ts` — `SCREENSHOT_SCENES`, fake `ClientRuntime` and fixture
  events (chat, plan, artifacts, updates). Unhandled RPC methods throw so a
  screenshot never silently renders an error state.
- `desktop/scripts/desktop-screenshots.mjs` — starts Vite, drives Chromium
  via Playwright, writes PNGs to `docs/validation/screenshots/desktop/`.

Invariants:
- Fixture only: no network, filesystem or sidecar calls.
- Keep each scene deterministic (fixed timestamps and content).
- Screenshots are the real App shell, not standalone component mocks; the
  Playwright script performs the same clicks a user would.

Test command: `cd desktop && ./node_modules/.bin/vitest run src/screenshot`.
