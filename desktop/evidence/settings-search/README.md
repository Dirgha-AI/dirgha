# DESK-03 — Settings search rendered evidence (lane B6)

Date: 2026-12-20
Worktree: `D:\Programs\Capy\workspace\worktrees\avatars-w3-integration`
Owned path: `desktop/evidence/settings-search/**` (only files written by this
lane). No source file, script or `package.json` was edited. Only `git status`
was used; nothing was checked out, rebased, stashed, cleaned or committed.

## Verdict

| Item | Status |
|---|---|
| Settings search rendered at 320 / 768 / 1440 | **BLOCKED — no search scene in harness** |
| Nearest existing Settings-dialog scene captured at 320 / 768 / 1440 (light + dark) | **PASS** (6 PNGs, IHDR-verified) |
| `settings-updates` scene capture | **BLOCKED — harness selector regression** (see below) |

The README bullet “Responsive screenshots of Settings search at 320 / 768 / 1440
widths remain to be captured in the evidence pass”
(`desktop/README.md:42-43`) therefore **remains outstanding**. The six PNGs in
this directory are the Settings dialog on the **Notifications** section, not the
open search-results state; see `INDEX.md` for dimensions and byte sizes.

## What was captured instead

The screenshot harness supports only these flags
(`desktop/scripts/desktop-screenshots.mjs:55-105`):
`--widths=`, `--scenes=`, `--themes=`, `--flat`, `--label=`, `--out=`,
`--chromium=`. `--scenes=` is filtered against the `SCENES` allowlist
(lines 39-48), and `prepareScene` (lines 199-278) has no action that types into
the Settings search field. No combination of supported flags can produce the
open search-results state.

`settings-updates` is the closest Settings scene, but it currently fails before
any screenshot is taken:

```
locator.click: Error: strict mode violation:
getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'General', exact: true })
resolved to 2 elements:
  1) <button ... class="_railButton_...">…</button>  (Settings sections rail)
  2) <button ... class="_crumbLink_...">General</button>  (Breadcrumbs)
  at prepareScene (desktop/scripts/desktop-screenshots.mjs:252:72)
```

(`run-settings-updates-failure.log` holds the raw output.)

The `notifications` scene does run: it opens the real Settings dialog and
selects the Notifications section. It was captured at all three widths in light
and dark with:

```powershell
cd desktop
node scripts/desktop-screenshots.mjs --scenes=notifications `
  --widths=320,768,1440 --themes=light,dark --flat `
  --label=settings-notifications --out=evidence/settings-search
```

Output log: `run-notifications.log`.
The harness itself writes `INDEX.md` (dimensions, bytes, links); this lane
appended the blocker note and IHDR re-verification section to it.

## Missing scene: exact registration points

Settings search ships and is tested, so this is purely a harness gap:

- Search UI: `desktop/src/features/settings/SettingsDialog.tsx:374-421`
  (`<input role="combobox" aria-label="Search settings">` at lines 377-403;
  results list/empty state at lines 422+). It renders inside the normal
  Settings dialog and needs no new fixture.
- Harness scene allowlist (script):
  `desktop/scripts/desktop-screenshots.mjs:39-48` — `SCENES` array.
  `--scenes=` filters against this at lines 77-82.
- Harness scene allowlist (app): `desktop/src/screenshot/sceneData.ts:21-30` —
  `SCREENSHOT_SCENES` array (type guard `isScreenshotScene` at lines 33-37).
  `sceneData()` already falls through to the default fixture at lines 440-446,
  so no fixture data needs to change.
- Harness scene driver: `desktop/scripts/desktop-screenshots.mjs:199-278` —
  `prepareScene()`; the Settings branches are `notifications` (lines 242-249)
  and `settings-updates` (lines 250-261).

## Proposed minimal patch (not applied — this lane owns only evidence/)

1. `desktop/scripts/desktop-screenshots.mjs` — add `"settings-search"` to
   `SCENES` (after `"settings-updates"`, line 45):

```diff
   "notifications",
   "settings-updates",
+  "settings-search",
   "enterprise-control-plane",
```

2. `desktop/scripts/desktop-screenshots.mjs` — add a branch in `prepareScene`
   after the `settings-updates` block (after line 261):

```js
  if (scene === "settings-search") {
    const dialog = await openSettings(page, width);
    const search = dialog.getByRole("combobox", {
      name: "Search settings",
    });
    await search.click();
    await search.fill("theme");
    await dialog
      .getByRole("listbox", { name: "Settings search results" })
      .waitFor();
    return;
  }
```

3. `desktop/src/screenshot/sceneData.ts` — register the scene so
   `/screenshot.html?screen=settings-search` is accepted (line 27):

```diff
   "notifications",
   "settings-updates",
+  "settings-search",
   "enterprise-control-plane",
```

   (No change to `sceneData()`: the default branch already supplies project,
   thread, chat history, and settings needed by the Settings dialog.)

Optionally, fix the strict-mode collision in the existing `settings-updates`
branch at `desktop/scripts/desktop-screenshots.mjs:252` by scoping the click to
the section rail:

```diff
-    await dialog.getByRole("button", { name: "General", exact: true }).click();
+    await dialog
+      .getByLabel("Settings sections")
+      .getByRole("button", { name: "General", exact: true })
+      .click();
```

Once the patch lands, capture the search evidence into this directory with:

```powershell
cd desktop
node scripts/desktop-screenshots.mjs --scenes=settings-search `
  --widths=320,768,1440 --themes=light,dark --flat `
  --label=settings-search --out=evidence/settings-search
```

(Expected six files: `settings-search-{320,768,1440}-{light,dark}.png`.)

## IHDR verification

Every PNG's signature (`89504e470d0a1a0a`), chunk type (`IHDR`) and
width/height were read independently from bytes 0-23 and matched the requested
viewport:

| PNG | Theme | Requested viewport | IHDR width x height | Bytes |
|---|---|---:|---:|---:|
| `settings-notifications-320-light.png` | light | 320x800 | 320x800 | 56972 |
| `settings-notifications-320-dark.png` | dark | 320x800 | 320x800 | 56954 |
| `settings-notifications-768-light.png` | light | 768x1024 | 768x1024 | 111035 |
| `settings-notifications-768-dark.png` | dark | 768x1024 | 768x1024 | 110837 |
| `settings-notifications-1440-light.png` | light | 1440x900 | 1440x900 | 161023 |
| `settings-notifications-1440-dark.png` | dark | 1440x900 | 1440x900 | 162006 |

The harness also asserts these dimensions itself before writing each file
(`desktop/scripts/desktop-screenshots.mjs:424-437`), and all six passed.
