# DESK-03 — Settings search rendered evidence (lane B6 + lane L2)

Date: 2026-12-20 (captures); status reconciled 2026-12-21 (wave S3 lane B / F5).
Owned path: `desktop/evidence/settings-search/**`.

## Verdict (current)

| Item | Status |
|---|---|
| Settings search rendered at 320 / 768 / 1440 (light + dark) | **PASS** — 6 PNGs present, IHDR-verified |
| Historical fallback: Settings dialog on Notifications at 320 / 768 / 1440 (light + dark) | **PASS** — 6 PNGs, IHDR-verified |
| `settings-updates` scene capture | **RESOLVED in harness** — `General` click scoped to the `Settings sections` navigation landmark |

The earlier lane B6 blocker ("BLOCKED — no search scene in harness") is
superseded. The `settings-search` scene now exists in both scene lists and was
captured by the real harness (lane L2, 2026-12-20). The six
`settings-search-*.png` files in this directory are the real open
search-results captures; the six `settings-notifications-*.png` files remain as
historical fallback evidence and are **not** search captures. See `INDEX.md`
for the per-file table, command log reference, lane L2 status note and IHDR
verification.

## Files present in this directory

- `settings-search-{320,768,1440}-{light,dark}.png` — 6 real Settings search
  captures. Harness path: opens the Settings dialog, types `theme` into the
  `Search settings` combobox, waits for the `Settings search results` listbox,
  then captures. Recorded in `run-settings-search.log` (`wrote 6 screenshots`).
- `settings-notifications-{320,768,1440}-{light,dark}.png` — 6 earlier
  Notifications-section captures from lane B6 (`run-notifications.log`).
- `INDEX.md` — generated capture table plus lane L2 status/history and IHDR
  verification. `run-settings-updates-failure.log` — raw B6 failure output for
  the historical `settings-updates` selector collision.

## IHDR verification (re-read from bytes 0-23)

| PNG | Signature | Chunk | IHDR width x height | Bytes |
|---|---|---|---|---:|
| `settings-search-320-light.png` | `89504e470d0a1a0a` | IHDR | 320x800 | 74933 |
| `settings-search-320-dark.png` | `89504e470d0a1a0a` | IHDR | 320x800 | 71586 |
| `settings-search-768-light.png` | `89504e470d0a1a0a` | IHDR | 768x1024 | 151209 |
| `settings-search-768-dark.png` | `89504e470d0a1a0a` | IHDR | 768x1024 | 147620 |
| `settings-search-1440-light.png` | `89504e470d0a1a0a` | IHDR | 1440x900 | 213299 |
| `settings-search-1440-dark.png` | `89504e470d0a1a0a` | IHDR | 1440x900 | 210396 |

All six dimensions equal the requested viewport. The harness asserts the same
dimensions itself before writing each file.

## Harness state and reproduce command

- `desktop/scripts/desktop-screenshots.mjs` — `SCENES` includes
  `"settings-search"`; `prepareScene` has the `settings-search` branch
  (types `theme`, waits for the `Settings search results` listbox).
- `desktop/src/screenshot/sceneData.ts` — `SCREENSHOT_SCENES` includes
  `"settings-search"`.
- `desktop/scripts/desktop-screenshots.mjs` — the `settings-updates` branch now
  scopes the `General` click to `getByRole("navigation", { name: "Settings sections" })`,
  resolving the B6 strict-mode collision with the breadcrumb link.

```powershell
cd desktop
node scripts/desktop-screenshots.mjs --scenes=settings-search `
  --widths=320,768,1440 --themes=light,dark --flat `
  --label=settings-search --out=evidence/settings-search
```

## Honesty notes

- The captures are from the real desktop shell and styles mounted against
  deterministic fake backends (`src/screenshot/fixtures.ts`); they are not a
  live sidecar, network or database session.
- `run-settings-search.log` records the capture run in worktree
  `D:\Programs\Capy\workspace\worktrees\avatars-w3-integration` on 2026-12-20;
  the PNGs are the files present here and byte sizes match `INDEX.md`.
- The two 1440px PNGs exceed the harness's 200 KiB soft budget
  (213299 and 210396 bytes). This is a size-only warning: the PNG optimizer
  step needs Python/Pillow, which was unavailable on the capture host, so the
  lossless captures were kept.
- Residual drift outside this lane's write area: `desktop/README.md:42-43`
  still says responsive screenshots of Settings search "remain to be captured
  in the evidence pass"; this directory now holds those captures.
