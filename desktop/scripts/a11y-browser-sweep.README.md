# Desktop real-browser axe sweep

`a11y-browser-sweep.mjs` runs `axe-core` (WCAG 2 A/AA + 2.1 A/AA tags,
`color-contrast` enabled, no disabled rules) in headless Chromium against:

1. the built Desktop web shell (`desktop/dist`, served by `vite preview`
   without a backend, which renders the real shell with the runtime
   connection-lost notice and the onboarding/empty state), and
2. the real Desktop `<App>` shell mounted by `desktop/screenshot.html` with
   the committed deterministic fake runtime
   (`desktop/src/screenshot/fixtures.ts`) for the onboarding, chat, plan,
   artifacts, settings, enterprise and command-palette states.

It writes a deterministic artifact (no timestamps) to
`desktop/evidence/a11y/axe-browser-report.json` and exits `1` on any
serious/critical violation, non-contrast incomplete nodes such as broken ARIA
references, page error or failed state. The artifact is written even when the
exit code is non-zero. `color-contrast` incompletes under gradients stay raw
review candidates, not passes; they require computed or manual contrast review.

## Usage

Run on Linux/CI or `dirgha-server`, not the laptop (laptop policy). From
`desktop/`:

```bash
npm ci
node --test ../scripts/__tests__/a11y-semantic-incomplete.test.mjs
npm run build:web
node scripts/a11y-browser-sweep.mjs
```

Optional flags:

```bash
node scripts/a11y-browser-sweep.mjs --widths=320,1440
node scripts/a11y-browser-sweep.mjs --states=onboarding,settings-search
node scripts/a11y-browser-sweep.mjs --out=evidence/a11y/axe-browser-report.json
node scripts/a11y-browser-sweep.mjs --chromium=/path/to/chrome
```

Requirements:

- `dist/index.html` and `dist/web-build.json` from `npm run build:web`.
- `axe-core` from `desktop/node_modules` (or `AXE_PATH`).
- A Chromium Playwright can launch. The script tries Playwright's default,
  `A11Y_BROWSER_CHROMIUM`, `/usr/bin/chromium*`, `/usr/bin/google-chrome`
  and the cached `~/.cache/ms-playwright/chromium-*` builds.

What it does not cover: the Tauri native window, a live backend, the lab
console (`scripts/capture-lab-console-screens.mjs` covers that), keyboard
focus order/traps, target size or screen-reader output.
