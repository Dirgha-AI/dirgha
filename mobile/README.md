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

## Notes

- Security hardening: see `docs/SECURITY-HARDENING.md` (cert pinning and
  rotation drill, privacy screen, secure storage, WebView allowlist, MASVS
  checklist, iOS PWA capability gate, crash-free gate). Unit tests live in
  `mobile/src/__tests__/` and run with
  `cd mobile && vitest run --config vitest.config.ts`; typecheck with
  `tsc -p mobile/tsconfig.json --noEmit`.
- The WebView needs network access at launch because it loads the hosted PWA.
  Point `server.url` at a local dev server if you need an offline build.
- The palette here mirrors `desktop/src/styles/tokens.css` and the desktop
  Tauri config so the native shells and the PWA read as one product.
