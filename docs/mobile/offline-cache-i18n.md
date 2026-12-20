# Mobile Offline Read Cache, i18n, Themes and Safe Areas (M2)

The mobile shell under `mobile/www/` now has a local offline-capable surface
for the last successful **runs** and **approvals** lists, a minimal string
catalog with locale-aware formatting, warm-mono light/dark themes, and
safe-area padding for notches and home bars.

## What works

- **Read cache** (`mobile/www/cache/`):
  - `KeyValueStorage` abstraction with an in-memory fake for tests, a
    `localStorage` adapter, and a Capacitor Preferences adapter that accepts
    an injected `{ get, set, remove }` plugin bridge. No new runtime dependency
    is added.
  - `ReadCache` stores one schema-versioned JSON envelope per resource with
    `savedAt`, a 24-hour TTL, a 50-item cap and a 32 KiB byte cap.
  - Schema mismatch, expiry and corrupt payloads remove the entry and return
    an explicit reason (`version-mismatch`, `expired`, `corrupt`).
  - Only allowlisted summary fields are persisted (`runs`: `id`, `title`,
    `status`, `updatedAt`, `branch`; `approvals`: `id`, `action`, `target`,
    `status`, `requestedAt`, `expiresAt`, `runId`). Tokens, headers, cookies,
    credentials and unknown fields are dropped on write and re-sanitized on
    read.
- **Offline fallback** (`mobile/www/cache/offline-read.js`,
  `mobile/www/ui/shell.js`): a successful fetch refreshes the cache; a network
  failure or malformed response falls back to the saved list and renders the
  banner `Offline - showing saved data from <time>` with a retry action. With
  no usable cache the UI shows `Offline - no saved data available` plus the
  specific reason.
- **i18n** (`mobile/www/i18n/`): `en` source catalog and a complete `es`
  fixture, `t(key, params)` interpolation, fallback to `en`, missing-key
  warnings through an injectable sink, and Intl-based `formatDateTime` /
  `formatNumber`. A test renders the shell with a sentinel catalog and scans
  UI source literals so static labels cannot leak outside the catalog.
- **Themes and safe areas** (`mobile/www/styles.css`,
  `mobile/www/theme/theme.js`): warm-mono tokens mirroring
  `design/tokens.json`, `prefers-color-scheme` plus explicit
  `[data-theme="light"|"dark"]` overrides, `viewport-fit=cover`, and
  `env(safe-area-inset-*)` padding on the shell. The theme toggle cycles
  `system -> light -> dark -> system` and persists through the same storage
  adapter; invalid stored values fail closed to `system`.

## What is mock-only / fixture

- The `es` catalog is a complete second-locale fixture, not a claim of a
  shipped translation programme. Missing keys fall back to `en` with a warning.
- The shell's default transports read same-origin `/api/runs` and
  `/api/approvals`; the hosted console remains the source of live detail and
  approval decisions.
- Tests use `MemoryStorage`, injected clocks and jsdom; the Capacitor
  Preferences path is covered with a fake plugin object.

## What is missing

- **No offline write queue.** This branch has no M-series offline outbox, so
  only the read cache is in scope. Approval decisions and prompts are not
  queued while offline.
- **No device smoke yet.** Android/iOS builds were not run on this host. The
  320px layout is asserted at the DOM/CSS level, not by a rendered device
  screenshot.
- `mobile/capacitor.config.json` in this branch still points `server.url` at
  the hosted PWA. The local shell in `mobile/www/` is used when the web bundle
  is synced/loaded locally (the security hardening branch replaces remote
  loading); until then the native shell does not exercise this local UI.

## Tests

```bash
cd mobile
npx vitest run --config vitest.config.ts
npx tsc -p tsconfig.json --noEmit
```

Covered behaviours: cache read/write, TTL expiry boundary, schema-version
invalidation, corrupt payload handling, item/byte bounds, secret stripping,
offline repository fallback and reasons, offline banner rendering with
saved-at time, i18n fallback/missing-key warnings and catalog completeness,
theme toggle/persistence, warm-mono token parity, `prefers-color-scheme`,
safe-area env vars, and 320px layout DOM structure.
