# Dirgha Mobile (Capacitor 7)

A thin native shell around the **same live Dirgha Mobile PWA** at
`https://dirgha.ai/app`. There is no separate mobile codebase: the WebView loads
the hosted app from `server.url` in `capacitor.config.json`, and `cap sync`
regenerates the native projects from that one config. An update to the PWA is
live in the installed app on next launch — no app resubmission needed.

The shell carries only native identity and chrome:

- App id `ai.dirgha.console`, display name **Dirgha**
- Splash and status bar in the locked warm-parchment `#F5F2EB`
- Dark status-bar icons (`style: "LIGHT"`) so they read on that light ground

`www/index.html` is a connectivity fallback; it is not the app.

## Two commands to scaffold

```bash
cd mobile
npm install && npm run android   # or: npm run ios
```

`npm run android` / `npm run ios` add the native platform if missing and sync
the web assets and plugins. Re-run `npm run sync` after changing
`capacitor.config.json` or updating Capacitor; never hand-edit `android/` or
`ios/` config that `cap sync` owns.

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

## Notes

- The WebView needs network access at launch because it loads the hosted PWA.
  Point `server.url` at a local dev server if you need an offline build.
- The palette here mirrors `desktop/src/styles/tokens.css` and the desktop
  Tauri config so the native shells and the PWA read as one product.
