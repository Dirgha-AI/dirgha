# Native Deep Links (`dirgha://`)

The web shell reads cold-start and warm-resume links through the Capacitor App
plugin adapter (`mobile/www/adapters.ts`) with a browser fallback. On device
the plugin must be installed and the `dirgha` URL scheme must be registered by
the native host:

- `@capacitor/app` is declared in `mobile/package.json` at `^7.1.2` (MIT),
  which matches the pinned Capacitor 7 core line. Install it with the rest of
  the mobile dependencies before building a native project.
- `mobile/capacitor.config.json` stays unchanged: `server.url` stays unset,
  `server.androidScheme` stays `https`, `server.allowNavigation` stays `[]`
  and cleartext is not enabled. Registering a custom scheme does not permit
  remote navigation in the WebView.

The repository does **not** commit generated `mobile/android/` or `mobile/ios/`
projects; `npm run android` / `npm run ios` create them locally from
`capacitor.config.json`. Add the snippets below to those generated projects.
Re-apply them after regenerating a native project.

## Android (`android/app/src/main/AndroidManifest.xml`)

Add the `VIEW` intent filter inside the existing `.MainActivity` `<activity>`
element. Keep `android:launchMode="singleTask"` (Capacitor's default) so a warm
link is delivered to the running app instead of starting a second activity.
Do not add `android:host`, `android:pathPrefix` or a remote auto-verify host:
only the custom scheme is registered here.

```xml
<activity
    android:name=".MainActivity"
    android:label="@string/app_name"
    android:theme="@style/AppTheme.NoActionBarLaunch"
    android:launchMode="singleTask"
    android:exported="true">
    <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
    </intent-filter>
    <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="dirgha" />
    </intent-filter>
</activity>
```

If `.MainActivity` already exists, insert only the second `<intent-filter>`
block (the one with `VIEW` and `dirgha`). Do not add `android:usesCleartextTraffic`.

## iOS (`ios/App/App/Info.plist`)

Add `CFBundleURLTypes` at the top level of the `<dict>` in `Info.plist`:

```xml
<key>CFBundleURLTypes</key>
<array>
    <dict>
        <key>CFBundleURLName</key>
        <string>ai.dirgha.console</string>
        <key>CFBundleURLSchemes</key>
        <array>
            <string>dirgha</string>
        </array>
    </dict>
</array>
```

## Verification and boundary

- `npm run verify:config` checks that `capacitor.config.json` keeps the secure
  server settings and that these snippets document both platforms.
- `adapters.ts` prefers `Capacitor.Plugins.App` when it exposes
  `getLaunchUrl`/`addListener`, otherwise it falls back to `window.location`
  and the `dirgha:appUrlOpen` event without throwing.
- `mobile/www/deep-links.ts` validates every incoming link and fails closed on
  unknown schemes, traversal or malformed payloads. The custom scheme alone is
  not an authentication boundary; the shell must still validate the payload
  and must not trust the URL as a credential.
- Not verified in this repository: native builds, Android manifest merger,
  iOS URL-scheme delivery, cold-start vs warm-resume behavior on a device, or
  Play/App Store review of the custom scheme. Those require generated native
  projects and device/emulator runs.
