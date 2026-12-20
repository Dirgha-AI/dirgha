# mobile/www/i18n

Minimal catalog + `t()` helper for the mobile shell.

- `catalog.js` — `en` source strings and a complete `es` fixture with the same
  key set.
- `i18n.js` — `createI18n`/`I18n`: `t(key, params)` with `{name}`
  interpolation, fallback to `en`, missing-key warnings via an injectable
  `onMissingKey`, and locale-aware `formatDateTime` / `formatNumber` (Intl).

Invariant: every visible UI label in `www/ui/` comes from `t()`; never add a
hardcoded visible string to a renderer.

Tests: `cd mobile && npx vitest run --config vitest.config.ts test/i18n.test.ts`
