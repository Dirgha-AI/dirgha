# mobile/www/theme

Theme preference state for the mobile shell.

- `theme.js` — `THEME_PREFERENCES` (`system`, `light`, `dark`),
  `resolveTheme`, `nextTheme`, `applyTheme` (writes `data-theme` on `<html>`)
  and `ThemeController` (persists through the injected storage adapter).

Invariants: unknown stored values fail closed to `system`; palette values live
only in `../styles.css` and mirror `design/tokens.json` (warm-mono tokens);
`prefers-color-scheme` is handled in CSS.

Tests: `cd mobile && npx vitest run --config vitest.config.ts test/theme-safe-area.test.ts`
