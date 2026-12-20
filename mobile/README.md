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

`www/` now also carries a local offline-capable shell (`www/index.html`,
`www/styles.css`, `www/app.js`) with an offline read cache for runs/approvals,
`en`/`es` i18n catalog, warm-mono themes and safe-area padding. It is served
when a local web bundle is synced or loaded; the remote `server.url` config in
this branch still loads the hosted PWA, so native shell usage of the local
offline surface awaits the local-bundle hardening change. See
`docs/mobile/offline-cache-i18n.md`.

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

## Tests

```bash
cd mobile
npm test          # vitest jsdom: cache, offline banner, i18n, theme/safe areas, 320px DOM
npm run typecheck # tsc --noEmit (checkJs over www/, strict over test/)
```

## Notes

- The WebView needs network access at launch while `server.url` points at the
  hosted PWA. The local shell in `www/` provides offline read fallback once the
  bundle is loaded locally; there is no offline write queue in this change.
- The palette here mirrors `design/tokens.json` and
  `desktop/src/styles/tokens.css` so the native shells and the PWA read as one
  product.
