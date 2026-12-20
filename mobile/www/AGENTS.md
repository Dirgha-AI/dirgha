# mobile/www

Local offline-capable mobile shell served by Capacitor's `webDir`.

- `index.html` — viewport-fit=cover shell loading `styles.css` and `app.js`.
- `styles.css` — warm-mono tokens (mirrors `design/tokens.json`),
  `prefers-color-scheme` + explicit `data-theme` overrides, safe-area
  `env(safe-area-inset-*)` padding, 320px-first layout, 44px touch targets.
- `app.js` — wires storage, `ReadCache`, `OfflineReadRepository`, i18n,
  `ThemeController` and `renderMobileShell`; refreshes on online/offline.
- `cache/` — injectable storage, versioned/expiring/bounded read cache,
  network-first fallback loader.
- `i18n/` — `en` + `es` catalog and `t()`/Intl helpers.
- `theme/` — theme preference controller (`system`/`light`/`dark`).
- `ui/` — plain-DOM shell renderer.

Invariants: no hardcoded visible UI strings outside `i18n/catalog.js`; no
secrets in cache payloads; no new runtime dependencies.

Tests: `cd mobile && npm test && npm run typecheck`
