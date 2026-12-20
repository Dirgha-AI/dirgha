# Dirgha Mobile (Capacitor 7)

A native shell around a **locally bundled** Dirgha Console PWA. The WebView
loads `www/index.html` from the app package; remote `server.url` is forbidden
so remote content can never load at the app origin.

The shell carries only native identity and chrome:

- App id `ai.dirgha.console`, display name **Dirgha**
- Splash and status bar in the locked warm-parchment `#F5F2EB`
- Dark status-bar icons (`style: "LIGHT"`) so they read on that light ground
- `allowNavigation: []`, `androidScheme: "https"`, no cleartext

`www/index.html` in the repository is a connectivity fallback. A real build
replaces `www/` with the built web console (`dirgha-web` tag `v0.1.24` or
later).

## Approval round-trip

`src/approvals/` implements the deep link → approval sheet → biometric step-up
→ idempotent decide → SSE ack flow, with an offline outbox and honest
unavailable states. It is platform-free: Capacitor capabilities are injected
adapters. See `docs/mobile-approvals.md`; run `npm test` and
`npm run typecheck`.

## Build the local web bundle first

```bash
# 1. Build the console from a dirgha-web checkout
cd ../dirgha-web && npm ci && npm run build

# 2. Bundle it into mobile/www (generated files are git-ignored)
cd ../dirgha/mobile && npm run sync:web
# or: DIRGHA_WEB_DIST=/path/to/dirgha-web/dist npm run sync:web

# 3. Scaffold/sync the native project
npm install && npm run android   # or: npm run ios
```

`npm run android` / `npm run ios` add the native platform if missing and sync
the web assets and plugins. Re-run `npm run sync:web && npm run sync` after a
web console change. Never hand-edit `android/` or `ios/` config that
`cap sync` owns.

## Security contract

Capacitor packages are pinned at or above the patched `7.6.9` release
(GHSA-rvm3-566m-v7fv / CVE-2026-103922 covers `7.0.0`–`7.6.8`). Run the config
guard in CI and before a release:

```bash
npm run verify:config
```

It fails if a remote `server.url` returns, `allowNavigation` is non-empty,
cleartext is enabled, or a Capacitor core package drops below `7.6.9`.

## Build the distributables

Android (`.aab` for Google Play, `.apk` for sideload/Test):

```bash
npm run open:android
# Android Studio ▸ Build ▸ Generate Signed Bundle / APK
# or: cd android && ./gradlew bundleRelease   (AAB)
#     cd android && ./gradlew assembleRelease (APK)
```

iOS (TestFlight):

```bash
npm run open:ios
# Xcode ▸ select the App scheme ▸ Product ▸ Archive
# ▸ Distribute App ▸ App Store Connect ▸ upload to TestFlight
```

Signing material stays in Android Studio / Xcode (or your CI secrets); nothing
is committed here.

## Observability, GA gates and tests

`src/observability/` holds the release instrumentation, dependency-free and
transport-agnostic:

- `crash-reporter.ts` — injectable crash/error adapter with consent, PII
  redaction, bounded breadcrumbs and an event budget. The default sink is
  honestly unavailable; nothing is sent unless the app injects a sink and the
  person granted consent.
- `funnel.ts` — activation funnel counters keyed by opaque session ids (no PII
  in snapshots).
- `reliability.ts` / `push-slo.ts` / `rollout.ts` — crash-free (>= 99.5%) and
  ANR (< 0.5%) gates, push delivery -> ack p95, and staged-rollout decisions
  that halt on a crash-gate breach.

`src/a11y/` models the accessible label/role tree so TalkBack and Switch
Access expectations are unit-tested without a device.

```bash
npm test          # node --test (no extra dependencies)
npm run typecheck # tsc -p tsconfig.json --noEmit
```

The full release checklist (Play staging, data safety, privacy, device pass)
is `docs/GA-CHECKLIST.md` at the repository root.

## Voice, share and files

`src/` holds the mobile capability layer as framework-free TypeScript with
injectable native adapters (no runtime dependency is added by this code):

- `voice/` — hold-to-talk dictation over a speech adapter (native plugin, Web
  Speech, or honest unavailable), with permission/denied/offline states,
  one-shot transcript delivery, cancel, composer insertion and an accessible
  mic control. The keyboard microphone stays the zero-permission baseline.
- `share/` — share-out validation (text, http(s) URL, files up to 20 MiB) with
  Web Share / Capacitor adapters, plus the inbound Android share-intent
  boundary that validates text/url/file payloads before they reach the
  composer.
- `files/` — attachment validation (20 MiB, accepted types) and an injectable
  picker/read flow with progress and abort, backed by `<input type="file">`
  or a native picker plugin.

Native plugins are passed in at the edge when they are added to
`package.json`; nothing is imported at module load. See
`../docs/mobile/voice-share-files.md` for the contracts and privacy notes.

Run the mobile checks from the repository root:

```bash
npx vitest run --config mobile/vitest.config.ts
npx tsc -p mobile/tsconfig.json --noEmit
```
## Notes

- Security hardening: see `docs/SECURITY-HARDENING.md` (cert pinning and
  rotation drill, privacy screen, secure storage, WebView allowlist, MASVS
  checklist, iOS PWA capability gate, crash-free gate). Unit tests live in
  `mobile/src/__tests__/` and run with
  `cd mobile && vitest run --config vitest.config.ts`; typecheck with
  `tsc -p mobile/tsconfig.json --noEmit`.
- The WebView needs no network at launch for its shell; the console talks to
  the control plane it is configured with.
- The palette here mirrors `desktop/src/styles/tokens.css` and the desktop
  Tauri config so the native shells and the PWA read as one product.

## iOS native track (gated, optional)

iOS runs the same web bundle as Android. Native capabilities (APNs push,
Face ID / Touch ID step-up, QR scanner) are optional, injectable adapters in
`src/ios/`, and the track only proceeds when the capability gate is open. Gate
logic, the VoiceOver pass and the TestFlight/store smoke checklist are in
[IOS-BUILD.md](IOS-BUILD.md).
