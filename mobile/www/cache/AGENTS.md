# mobile/www/cache

Offline read cache for the last successful runs and approvals lists.

- `storage.js` — injectable async key/value contract; memory fake, localStorage
  adapter, Capacitor Preferences adapter, and `createAppStorage` fallback chain.
- `read-cache.js` — schema-versioned, TTL-bounded, size-bounded envelope cache
  with allowlisted summary fields (never stores tokens/secrets).
- `offline-read.js` — read-through loader: network first, cached fallback on
  failure, explicit `unavailable` reason when no usable cache exists.

Invariants: no secrets in stored payloads; schema mismatch, expiry and corrupt
payloads remove the entry; clocks are injected (no wall-clock assertions in
tests).

Tests: `cd mobile && npx vitest run --config vitest.config.ts test/read-cache.test.ts test/storage.test.ts`
