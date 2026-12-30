# Mobile security hardening (M10)

<!-- evidence: mobile/src/__tests__/cert-pinning.test.ts mobile/src/__tests__/privacy-screen.test.ts mobile/src/__tests__/secure-storage.test.ts mobile/src/__tests__/webview-navigation.test.ts mobile/src/__tests__/masvs.test.ts mobile/src/__tests__/ios-capability-gate.test.ts mobile/src/__tests__/crash-free.test.ts -->

Scope: the mobile shell in `mobile/` (Capacitor wrapper for the Dirgha console)
and its platform capability gate. Every control below is either backed by an
automated check in `mobile/src/__tests__/` or explicitly marked **manual** with
the device check still required. Nothing here claims an OWASP MASVS
certification.

## Evidence map

| Control | Code | Automated tests |
|---|---|---|
| Certificate pin policy + fail-closed | `mobile/src/security/cert-pinning.ts` | `cert-pinning.test.ts` |
| Pin rotation drill | `runPinRotationDrill` in `mobile/src/security/cert-pinning.ts` | `cert-pinning.test.ts` |
| Privacy screen / screenshot boundary | `mobile/src/security/privacy-screen.ts` | `privacy-screen.test.ts` |
| Secure storage boundary | `mobile/src/security/secure-storage.ts` | `secure-storage.test.ts` |
| WebView navigation allowlist | `mobile/src/security/webview-navigation.ts` | `webview-navigation.test.ts` |
| Configuration reader + MASVS checks | `mobile/src/config/capacitor-config.ts`, `mobile/src/security/masvs.ts` | `masvs.test.ts` |
| iOS PWA / Web Push / passkey gate | `mobile/src/platform/ios-capability-gate.ts` | `ios-capability-gate.test.ts` |
| Crash-free gate | `mobile/src/observability/crash-free.ts` | `crash-free.test.ts` |

Shipped configuration: `mobile/capacitor.config.json` sets
`server.cleartext=false`, `server.androidScheme="https"`,
`server.allowNavigation=[]`, `android.allowMixedContent=false` and
`android.webContentsDebuggingEnabled=false`. The empty allowlist is the
deny-all posture: Capacitor opens any host that is not listed in the system
browser, so no remote origin can load inside the WebView that carries the
native bridge, and `scripts/verify-config.test.mjs` fails the build if an
origin is added. The MASVS checks read these real fields through
`readCapacitorHardening`; missing fields default to the unsafe value where
applicable.

## Certificate pinning and rotation runbook

The pinning adapter is pure: it evaluates a presented chain's SPKI hashes and
is injected into native transport (URLSession delegate, OkHttp/network security
config, or a Capacitor HTTP path). It does not replace TLS or ATS and it does
not pin the WebView document request.

Rules enforced by `createCertificatePinAdapter`:

- Release policy requires **at least two distinct pins** (`sha256/<base64 SPKI>`)
  for the API host, so one key can rotate without locking out installed clients.
- Release policy with **no pins** fails closed (`no-pins`); release policy with
  **one pin** fails closed (`insufficient-pins`). There is no silent fallback to
  the system trust store.
- Any hash in the presented chain may match (not leaf-only), so a renewed
  certificate on the same key keeps working.
- A request for a host other than the configured host is refused
  (`host-mismatch`).
- Development mode may run without pins as an explicit reported bypass.
- `reportOnly` marks mismatches as violations but never relaxes the no-pin
  fail-closed rule in release mode.

### Rotation drill

`runPinRotationDrill` proves a rotation keeps clients connected: the current
set, the next set, and their overlap union are evaluated against the pre-rotation
chain, the rotated chain, an unknown chain, a no-pin policy and a single-pin
policy. The drill passes only when the overlap accepts both old and new chains,
the next set accepts the rotated chain, unknown chains are rejected, and both
no-pin and single-pin release policies fail closed.

Runbook:

1. Generate the new key and publish its SPKI hash as the **backup** pin.
2. Ship a client release containing `[current, backup]` and wait for adoption.
   (The next release set replaces the old pin with the new one:
   `[backup, next]`.)
3. Start serving certificates from the new key. During overlap the deployed
   union `[current, backup, next]` keeps both old and new clients connected.
4. Run `runPinRotationDrill` with the real pin sets before shipping; attach the
   report to the release evidence.
5. After the client fleet has adopted the new set, drop the retired pin.

Native transport wiring for the API host (`api.dirgha.ai` or the deployed API
origin) is still required before pinning is live on device; this module and
its drill are the policy and verification boundary.

## Privacy screen and screenshots

`PrivacyScreenController` blurs whenever lifecycle is `inactive` (app switcher,
permission sheets) or `background`, and clears on `active`. Screenshot
protection is toggled only while a sensitive screen (approval sheet, secret
display) is visible. Both behaviours sit behind injectable
`PrivacyScreenAdapter` / `ScreenshotProtectionAdapter` interfaces. If no
native adapter is installed or the adapter throws, state reports
`unavailable` with a reason instead of claiming protection. A real device
still needs the native privacy-screen adapter wired to these calls.

## Secure storage boundary

`createSecureStorage` accepts only platform-encrypted backends
(`ios-keychain`, `android-keystore`). Plaintext backends (`local-storage`,
`preferences`, `indexeddb`, `cookie`, `memory`) are rejected even when they
declare `secure: true`; unknown kinds count as insecure. With no backend the
boundary reports `available: false` and every operation rejects. Storage keys
are validated and `redactSecret` emits only `[redacted]`.

## MASVS-oriented checklist

`runMasvsChecks` runs automated checks where evidence is machine-readable and
marks the rest `manual` (never a silent pass). `gate` is `fail` if any
automated check fails, `manual-review` if manual items remain, otherwise
`pass`.

| ID | Category | Check | Mode |
|---|---|---|---|
| MASVS-STORAGE-1 | STORAGE | No secrets in `localStorage` (keys and values) | automated |
| MASVS-STORAGE-2 | STORAGE | Credentials use Keychain/Keystore backend | automated |
| MASVS-CRYPTO-1 | CRYPTO | Primary + backup pin policy valid | automated |
| MASVS-CRYPTO-2 | CRYPTO | Pin rotation drill passed | automated when report supplied, else manual |
| MASVS-NETWORK-1 | NETWORK | Cleartext and mixed content disabled | automated |
| MASVS-NETWORK-2 | NETWORK | WebView navigation allowlist valid (HTTPS, no wildcards) | automated |
| MASVS-PLATFORM-1 | PLATFORM | Bundled web build (no remote `server.url`) | manual while the shell loads `https://dirgha.ai/app` |
| MASVS-CODE-1 | CODE | WebView debugging disabled | automated |
| MASVS-PLATFORM-2 | PLATFORM | Privacy-screen adapter available | automated |
| MASVS-PRIVACY-1 | PRIVACY | No secrets in logs (redaction markers ignored) | automated |
| MASVS-AUTH-1 | AUTH | Passkey capability gate reports availability | automated when available, else manual |
| MASVS-AUTH-2 | AUTH | Approval actions require device unlock/biometric step-up | manual |
| MASVS-RESILIENCE-1 | RESILIENCE | Crash-free sessions >= 99.5% | automated when report supplied, else manual |

The shipped `capacitor.config.json` deliberately still points `server.url` at
the hosted PWA, so `MASVS-PLATFORM-1` stays `manual` and the report gate is
`manual-review` rather than a false `pass`. Bundling the web build into
`webDir` is the follow-up that closes it.

## iOS PWA / Web Push / passkey capability gate

`evaluateIosCapabilityGate` takes an injected environment snapshot and returns
honest capability status plus user-facing messaging and an inbox fallback:

- Web Push on iOS requires an installed Home Screen web app and iOS 16.4+.
  Without installation the status is `needs-install`; below 16.4 it is
  `unavailable`; denied permission is `unavailable` with an inbox fallback.
- Declarative Web Push requires iOS 18.4+ and Web Push availability first.
- Passkeys require WebAuthn plus a platform authenticator; an unprobed
  authenticator stays `unknown`, never a false pass.
- Install guidance: iOS shows Share > Add to Home Screen steps (no
  `beforeinstallprompt`); Android uses the install prompt when available and
  manual menu steps otherwise.
- When notifications cannot be delivered, the approval/message fallback route
  is always `inbox`.

Manual device gate (not verifiable in this offline test environment): install
the PWA to the Home Screen on a physical iPhone running iOS 16.4+ (and 18.4+
for Declarative Web Push), verify Web Push arrives with the app closed, verify
passkey sign-in with Face ID/Touch ID, and confirm the inbox fallback when
permission is denied.

## Crash-free metric plumbing

`evaluateCrashFreeGate` computes crash-free sessions from session records
(deduplicated by `sessionId`, last record wins; malformed rows dropped; a
positive `crashCount` counts as crashed even if `crashed` is false). The
threshold is 99.5% and is compared with integer arithmetic so exactly 199/200
sessions passes without floating-point drift. An empty fixture returns
`insufficient-data` (failing the gate), never a 100% claim. `99.5%` and
`99.0%` fixture sessions are covered in `crash-free.test.ts`.

`createCrashFreeMonitor` accepts an injectable `CrashReporterAdapter`; the
default unavailable reporter reports `available: false` and keeps nothing
while local gating still works on recorded sessions.

## Verification

```bash
cd mobile && vitest run --config vitest.config.ts
tsc -p mobile/tsconfig.json --noEmit
```

## Known limits

- Native transport pinning, native privacy-screen/screenshot plugins, secure
  storage plugins, push plugins, and a crash reporter SDK are not added as
  dependencies here; the adapters are the tested boundaries they plug into.
- No physical-device run was performed for this change; the iOS Web Push,
  Home Screen install, passkey and biometric approval checks remain manual.
- The shell still loads remote content via `server.url`; `MASVS-PLATFORM-1`
  stays `manual` until the web build is bundled into `webDir`.
