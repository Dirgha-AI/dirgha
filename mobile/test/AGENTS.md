# mobile/test

Vitest (jsdom) contract tests for the mobile shell modules in `../www/`.

- `storage.test.ts` — memory/localStorage/Preferences adapters and fallback order.
- `read-cache.test.ts` — read/write, TTL expiry, schema mismatch, corrupt
  payloads, bounds, secret hygiene, and `OfflineReadRepository` fallback.
- `offline-banner.test.ts` — cached runs/approvals with the saved-at banner,
  unavailable reasons, retry/theme handlers, 320px layout DOM.
- `i18n.test.ts` — `t()` fallback + missing-key warnings, Intl formatting,
  catalog completeness, sentinel-catalog and literal leak checks.
- `theme-safe-area.test.ts` — theme preference/toggle/persistence, warm-mono
  token parity with `design/tokens.json`, `prefers-color-scheme`, safe-area
  env vars, 320px CSS guard.
- `project-file.ts` — resolves repo files from either `mobile/` or repo root.

Run: `cd mobile && npm test && npm run typecheck`
