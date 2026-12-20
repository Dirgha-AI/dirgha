# mobile

Capacitor 7 wrapper plus the local offline-capable shell in `www/`.

- `www/` — local shell (`index.html`, `styles.css`, `app.js`) with
  `cache/`, `i18n/`, `theme/`, `ui/` modules; see each directory's AGENTS.md.
- `test/` — Vitest jsdom contract tests; `vitest.config.ts` anchors root to
  `mobile/`.
- `tsconfig.json` — strict typecheck with `allowJs`/`checkJs` over `www/` and
  `test/` (no emit, no new runtime dependencies).

Commands: `cd mobile && npm test && npm run typecheck`.
Invariants: no secrets stored; no hardcoded visible UI strings; no competitor
names in code/docs/tests.
