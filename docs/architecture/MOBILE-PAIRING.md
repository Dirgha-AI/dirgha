# Mobile pairing and device management

<!-- evidence: mobile/test/pairing-client.test.ts mobile/test/pairing-protocol.test.ts packages/control-plane/test/pairing-routes.test.ts -->

Status: implemented in `packages/control-plane/src/pairing` and
`mobile/src/pairing` (M8). This document describes the protocol, the security
properties the tests pin, and the ports a native shell has to fill.

## Flow

```
 web console / desktop                         phone
 ─────────────────────                         ─────
 POST /api/v1/pairing/codes  ── code ──▶  QR display / deep link
                                          barcode scanner  ──▶ dirgha://pair?code=…
                                          POST /api/v1/pairing/redeem
                                                │
        ◀── session + csrf + device ─────────────┘
 GET /api/v1/mobile/devices                       (trusted device list)
 PATCH /api/v1/mobile/devices/:id                 (rename)
 DELETE /api/v1/mobile/devices/:id                (revoke: session + push)
```

The create call needs an authenticated session (CSRF protected for cookie
callers). Redeem is public: the code itself is the credential.

## Code format and storage

- Code: `<pairing id>.<secret>` where the id is a public lookup handle
  (`pair_<hex>`) and the secret is 32 random bytes, base64url.
- Only `SHA-256(secret)` is stored (`pairing_codes.code_hash`). The raw code is
  returned exactly once, from the create response.
- The secret comparison is constant-time over the fixed-width digest
  (`timingSafeEqual`); the lookup id reveals nothing about the secret.

## Security properties (each covered by a test)

| Property | Behaviour |
|---|---|
| TTL | 120 s default, capped at 600 s; an expired code is refused with `410` |
| Single use | Atomic conditional update; a replay is refused with `409` and never creates a second session |
| Race | The loser of two concurrent redeems has its just-issued session revoked |
| Attempt lock | 5 wrong secrets lock the code (`429`), even for the correct secret afterwards |
| Rate limit | 10 redeem attempts per client key per 60 s (`429`, `retryAfterSeconds` in details) |
| Revoke | Revokes the paired session first, then calls the push adapter; a failing adapter can never keep the session alive |
| Secrets at rest | No raw code, session token or push token is ever stored where the code hash is |
| Logs | Only ids, status codes and fixed reasons; tests assert codes, session/CSRF/push tokens never appear |

Push delivery belongs to the push slice. Pairing only needs the unregister
edge, exposed as `PushRegistrationPort` (default no-op).

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/pairing/codes` | session/token + CSRF | mint a code, return `{code, expiresAt, deepLink}` |
| POST | `/api/v1/pairing/redeem` | pairing code | spend a code, return `{session:{token,csrfToken,expiresAt}, device}` |
| GET | `/api/v1/mobile/devices` | session/token | trusted devices for the caller (`current` marks this session) |
| PATCH | `/api/v1/mobile/devices/:id` | session/token + CSRF | rename a device (1–60 chars, collapsed whitespace) |
| DELETE | `/api/v1/mobile/devices/:id` | session/token + CSRF | revoke: kill session + unregister push |

Responses never project `session_id` or `push_token`; the device DTO exposes
`pushRegistered: boolean` instead.

## Mobile module map (`mobile/src/pairing`)

| Module | Owns | Port |
|---|---|---|
| `protocol.ts` | deep-link build/parse (`dirgha://pair?code=…&server=…`, https `/pair#code=…` fallback) | — |
| `qr.ts` | QR payload + expiry state | `QrRenderer` |
| `scanner.ts` | scan flow and instrumentation (`scan_started/completed/cancelled/rejected`, code length only) | `BarcodeScanner` |
| `client.ts` | redeem/list/rename/revoke, failure mapping, fetch transport | `PairingTransport` |
| `devices.ts` | trusted-device naming and session-backed device operations | session provider |
| `session.ts` | session token + CSRF vault (Keychain/Keystore in the shell) | `SecureStore` |

Instrumentation events never carry the scanned code; the vault clears expired
sessions on load.

## Verification

```bash
# control plane (fake store + HTTP end-to-end)
node --experimental-strip-types --test packages/control-plane/test/pairing-service.test.ts
node --experimental-sqlite --experimental-strip-types --test packages/control-plane/test/pairing-routes.test.ts

# mobile
node --experimental-strip-types --test mobile/test/pairing-protocol.test.ts mobile/test/pairing-client.test.ts

# types
node_modules/typescript/bin/tsc -p packages/control-plane/tsconfig.json --noEmit
node_modules/typescript/bin/tsc -p mobile/tsconfig.json --noEmit
```

## What remains

- Native wiring in the shell: a barcode-scanner plugin behind `BarcodeScanner`,
  a QR widget behind `QrRenderer`, Keychain/Keystore behind `SecureStore`, and
  `@capacitor/app` deep-link handling for `dirgha://pair`.
- The push sender (M6) implements `PushRegistrationPort` on the server and the
  push-token acquisition on the device; pairing passes the token through at
  redeem and revoke drops it.
- iOS parity (the shell currently ships Android first).
