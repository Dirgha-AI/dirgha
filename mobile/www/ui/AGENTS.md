# mobile/www/ui

Plain-DOM mobile shell renderer (no framework, no runtime dependency).

- `shell.js` — `renderMobileShell(container, state, handlers)` and
  `buildBannerModel`. Renders the header/theme toggle, offline/live banner with
  retry, runs list, approvals list, and cache notice footer.

Invariants: every static label comes from `state.i18n.t(...)`; rows only read
allowlisted data fields; all interactive controls are `type="button"` with
44px minimum targets in `../styles.css`; offline banners report the saved-at
time and never hide cached rows. 320px-first, no inline widths.

Tests: `cd mobile && npx vitest run --config vitest.config.ts test/offline-banner.test.ts test/i18n.test.ts`
