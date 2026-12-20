# Desktop responsive / overflow matrix

Full rendered matrix of the desktop shell: **9 scenes x 3 widths x 2 themes = 54 PNGs**,
captured by the real harness (`desktop/scripts/desktop-screenshots.mjs`, the real `<App>`
mounted against deterministic fake backends in headless Chromium). This is the evidence
behind DESK-32 / DESK-13 / DESK-11 beyond the single `chat-thread` scene.

Viewports are the harness's own: **320x800**, **768x1024**, **1440x900** (device scale 1,
`reducedMotion: reduce`). Theme is forced through the real appearance store
(`dirgha.desktop.settings.v1` -> `appearance.theme`), so each capture is what a user who
picked that theme sees.

## Reproduce

```bash
cd desktop
node scripts/desktop-screenshots.mjs --widths=320,768,1440 --themes=light,dark \
  --flat --out=evidence/responsive-matrix
node evidence/responsive-matrix/_probe-overflow.mjs   # overflow measurements
node evidence/responsive-matrix/_verify-matrix.mjs    # re-reads IHDR, rewrites this table
```

## Verification

Every one of the 54 PNGs was re-read here: signature, IHDR chunk, and the
width/height encoded in the IHDR were compared against the viewport that was requested.
The harness asserts the same thing as it writes, but this pass re-derives it from the
bytes on disk so a truncated or resized file cannot pass unnoticed.

- PNGs present: **54** of 54
- IHDR dimension mismatches: **0**
- Missing / non-PNG / no-IHDR: **0**
- Total PNG bytes: **6220786** (5.93 MiB)
- Overflow measured on: **54** of 54 combinations
- Horizontally overflowing combinations: **0**

## Matrix

| Scene | Width | Theme | Viewport | IHDR | Bytes | sha256[:16] | Horizontal overflow | PNG |
|---|---:|---|---|---|---:|---|---|---|
| onboarding | 320 | light | 320x800 | 320x800 | 43970 | `b1ea2a84f0f21f1a` | none | [onboarding-320-light.png](onboarding-320-light.png) |
| chat-thread | 320 | light | 320x800 | 320x800 | 61128 | `f8e20b9e9f270c46` | none | [chat-thread-320-light.png](chat-thread-320-light.png) |
| plan-review | 320 | light | 320x800 | 320x800 | 60467 | `6c34136ae8cd6881` | none | [plan-review-320-light.png](plan-review-320-light.png) |
| artifacts | 320 | light | 320x800 | 320x800 | 58109 | `2fcb562b448f0b03` | none | [artifacts-320-light.png](artifacts-320-light.png) |
| notifications | 320 | light | 320x800 | 320x800 | 56953 | `75fccdf95db406f8` | none | [notifications-320-light.png](notifications-320-light.png) |
| settings-updates | 320 | light | 320x800 | 320x800 | 65936 | `cfab6f7f258e58cf` | none | [settings-updates-320-light.png](settings-updates-320-light.png) |
| settings-search | 320 | light | 320x800 | 320x800 | 74933 | `8b760d7dab673a57` | none | [settings-search-320-light.png](settings-search-320-light.png) |
| enterprise-control-plane | 320 | light | 320x800 | 320x800 | 54638 | `24bfc504a10cc4c2` | none | [enterprise-control-plane-320-light.png](enterprise-control-plane-320-light.png) |
| enterprise-evidence | 320 | light | 320x800 | 320x800 | 44880 | `4544a983947e3bdc` | none | [enterprise-evidence-320-light.png](enterprise-evidence-320-light.png) |
| onboarding | 320 | dark | 320x800 | 320x800 | 46692 | `c9dad9bdb8d4910b` | none | [onboarding-320-dark.png](onboarding-320-dark.png) |
| chat-thread | 320 | dark | 320x800 | 320x800 | 62565 | `900ed43d677a5943` | none | [chat-thread-320-dark.png](chat-thread-320-dark.png) |
| plan-review | 320 | dark | 320x800 | 320x800 | 61608 | `71e6416dfb2ff859` | none | [plan-review-320-dark.png](plan-review-320-dark.png) |
| artifacts | 320 | dark | 320x800 | 320x800 | 57174 | `34a9864e23901711` | none | [artifacts-320-dark.png](artifacts-320-dark.png) |
| notifications | 320 | dark | 320x800 | 320x800 | 57012 | `26d52d9547591a04` | none | [notifications-320-dark.png](notifications-320-dark.png) |
| settings-updates | 320 | dark | 320x800 | 320x800 | 65787 | `f4a779dedcec2440` | none | [settings-updates-320-dark.png](settings-updates-320-dark.png) |
| settings-search | 320 | dark | 320x800 | 320x800 | 71586 | `100608d001b3e7c5` | none | [settings-search-320-dark.png](settings-search-320-dark.png) |
| enterprise-control-plane | 320 | dark | 320x800 | 320x800 | 55896 | `9a4a7eaf181de22b` | none | [enterprise-control-plane-320-dark.png](enterprise-control-plane-320-dark.png) |
| enterprise-evidence | 320 | dark | 320x800 | 320x800 | 46504 | `4222214ef714a67b` | none | [enterprise-evidence-320-dark.png](enterprise-evidence-320-dark.png) |
| onboarding | 768 | light | 768x1024 | 768x1024 | 135604 | `c163cea1f6e316f6` | none | [onboarding-768-light.png](onboarding-768-light.png) |
| chat-thread | 768 | light | 768x1024 | 768x1024 | 135895 | `57eb8deb49de4435` | none | [chat-thread-768-light.png](chat-thread-768-light.png) |
| plan-review | 768 | light | 768x1024 | 768x1024 | 141298 | `1e1a45477eb8d171` | none | [plan-review-768-light.png](plan-review-768-light.png) |
| artifacts | 768 | light | 768x1024 | 768x1024 | 127652 | `cc3cdee16afbd4a4` | none | [artifacts-768-light.png](artifacts-768-light.png) |
| notifications | 768 | light | 768x1024 | 768x1024 | 111027 | `abed625f8ad73a4f` | none | [notifications-768-light.png](notifications-768-light.png) |
| settings-updates | 768 | light | 768x1024 | 768x1024 | 162947 | `acfbd1c6e828e785` | none | [settings-updates-768-light.png](settings-updates-768-light.png) |
| settings-search | 768 | light | 768x1024 | 768x1024 | 151208 | `55b24f1d8a85fbd8` | none | [settings-search-768-light.png](settings-search-768-light.png) |
| enterprise-control-plane | 768 | light | 768x1024 | 768x1024 | 120397 | `6a07d8b74bac776e` | none | [enterprise-control-plane-768-light.png](enterprise-control-plane-768-light.png) |
| enterprise-evidence | 768 | light | 768x1024 | 768x1024 | 93886 | `89a0fe3ad0a6f613` | none | [enterprise-evidence-768-light.png](enterprise-evidence-768-light.png) |
| onboarding | 768 | dark | 768x1024 | 768x1024 | 141169 | `5020e115ebf537d3` | none | [onboarding-768-dark.png](onboarding-768-dark.png) |
| chat-thread | 768 | dark | 768x1024 | 768x1024 | 139780 | `bd7676bc44aa50d6` | none | [chat-thread-768-dark.png](chat-thread-768-dark.png) |
| plan-review | 768 | dark | 768x1024 | 768x1024 | 145282 | `f02d3c394cfff9aa` | none | [plan-review-768-dark.png](plan-review-768-dark.png) |
| artifacts | 768 | dark | 768x1024 | 768x1024 | 128325 | `f3cb0b6b65c43971` | none | [artifacts-768-dark.png](artifacts-768-dark.png) |
| notifications | 768 | dark | 768x1024 | 768x1024 | 110837 | `29009c03587369ad` | none | [notifications-768-dark.png](notifications-768-dark.png) |
| settings-updates | 768 | dark | 768x1024 | 768x1024 | 162303 | `3ccc49d151b97893` | none | [settings-updates-768-dark.png](settings-updates-768-dark.png) |
| settings-search | 768 | dark | 768x1024 | 768x1024 | 147606 | `58255b7b27eee256` | none | [settings-search-768-dark.png](settings-search-768-dark.png) |
| enterprise-control-plane | 768 | dark | 768x1024 | 768x1024 | 124163 | `9ee1526fa8b1ba32` | none | [enterprise-control-plane-768-dark.png](enterprise-control-plane-768-dark.png) |
| enterprise-evidence | 768 | dark | 768x1024 | 768x1024 | 97405 | `e587e71043a95296` | none | [enterprise-evidence-768-dark.png](enterprise-evidence-768-dark.png) |
| onboarding | 1440 | light | 1440x900 | 1440x900 | 122127 | `4289f5b7b1f88b77` | none | [onboarding-1440-light.png](onboarding-1440-light.png) |
| chat-thread | 1440 | light | 1440x900 | 1440x900 | 136608 | `56d3fe80063c324e` | none | [chat-thread-1440-light.png](chat-thread-1440-light.png) |
| plan-review | 1440 | light | 1440x900 | 1440x900 | 140167 | `1ad4bb01b2bb3c67` | none | [plan-review-1440-light.png](plan-review-1440-light.png) |
| artifacts | 1440 | light | 1440x900 | 1440x900 | 182811 | `434ebe1248fd99ef` | none | [artifacts-1440-light.png](artifacts-1440-light.png) |
| notifications | 1440 | light | 1440x900 | 1440x900 | 161031 | `5574c58e49e3364c` | none | [notifications-1440-light.png](notifications-1440-light.png) |
| settings-updates | 1440 | light | 1440x900 | 1440x900 | 212324 | `63d5c96777959921` | none | [settings-updates-1440-light.png](settings-updates-1440-light.png) |
| settings-search | 1440 | light | 1440x900 | 1440x900 | 213300 | `52bc2e575a4a0d2c` | none | [settings-search-1440-light.png](settings-search-1440-light.png) |
| enterprise-control-plane | 1440 | light | 1440x900 | 1440x900 | 122475 | `05a0120bdbb0c0ed` | none | [enterprise-control-plane-1440-light.png](enterprise-control-plane-1440-light.png) |
| enterprise-evidence | 1440 | light | 1440x900 | 1440x900 | 95620 | `16455f441ebfd606` | none | [enterprise-evidence-1440-light.png](enterprise-evidence-1440-light.png) |
| onboarding | 1440 | dark | 1440x900 | 1440x900 | 127177 | `181adb049cd12dd7` | none | [onboarding-1440-dark.png](onboarding-1440-dark.png) |
| chat-thread | 1440 | dark | 1440x900 | 1440x900 | 140327 | `44a6f57b4bfd9300` | none | [chat-thread-1440-dark.png](chat-thread-1440-dark.png) |
| plan-review | 1440 | dark | 1440x900 | 1440x900 | 143513 | `fadce1fc35e20c64` | none | [plan-review-1440-dark.png](plan-review-1440-dark.png) |
| artifacts | 1440 | dark | 1440x900 | 1440x900 | 187900 | `d450374816cbbe75` | none | [artifacts-1440-dark.png](artifacts-1440-dark.png) |
| notifications | 1440 | dark | 1440x900 | 1440x900 | 162016 | `d49c381bab7f91e1` | none | [notifications-1440-dark.png](notifications-1440-dark.png) |
| settings-updates | 1440 | dark | 1440x900 | 1440x900 | 214078 | `8a0b739962416c17` | none | [settings-updates-1440-dark.png](settings-updates-1440-dark.png) |
| settings-search | 1440 | dark | 1440x900 | 1440x900 | 210401 | `11cd96ef8c3c842a` | none | [settings-search-1440-dark.png](settings-search-1440-dark.png) |
| enterprise-control-plane | 1440 | dark | 1440x900 | 1440x900 | 126944 | `eec425941e119260` | none | [enterprise-control-plane-1440-dark.png](enterprise-control-plane-1440-dark.png) |
| enterprise-evidence | 1440 | dark | 1440x900 | 1440x900 | 99345 | `976baeb189f0cae1` | none | [enterprise-evidence-1440-dark.png](enterprise-evidence-1440-dark.png) |

## Overflow findings

No horizontal overflow: `document.documentElement.scrollWidth === innerWidth` at every one of the 54 measured combinations.

## Element-level scan: what sits outside the viewport box, and why

Page-level scrollWidth is the headline number, but it is clamped by any ancestor with
`overflow-x: hidden`. So the probe also recorded every element whose box leaves the
viewport at each of the 54 combinations. This is the honest part of the result:

- **22** of 54 combinations contain at least one element outside the viewport box,
  while page scrollWidth stays equal to innerWidth in all 54.

Two shapes appear, and neither is a page-level overflow:

1. **Off-canvas navigation drawer** (`overflowLeft`, e.g. `aside#app-navigation` at
   `left: -280`, `right: -8`). This is the parked mobile drawer, moved out of frame by the
   Compact layout and clipped by the shell. Intentional; it is measured as negative
   `overflowLeft`, never as page overflow. It appears in the 320px column of every scene
   (both themes) and in `artifacts` at all three widths.
2. **The `artifacts` tab strip** (`overflowRight`): the last tabs — `tests`, `checkpoints`,
   `terminal`, `details`, `git` — end beyond the right edge at **every** width
   (`git` ends at +441px at 320, +264px at 768, +282px at 1440). They are inside
   `div[role="tablist"]` with a scrolling overflow, so the strip scrolls rather than the
   page. `_probe-tabstrip.mjs` walks that ancestor chain and then scrolls the strip fully
   right and re-measures:

| Width | git tab beyond viewport | Scrollable ancestor | After scrolling strip fully right |
|---:|---:|---|---|
| 320 | +0px | `div._tabs_18gql_12[role=tablist]` | reachable by scrolling the strip |
| 768 | +0px | `div._tabs_18gql_12[role=tablist]` | reachable by scrolling the strip |
| 1440 | +0px | `div._tabs_18gql_12[role=tablist]` | reachable by scrolling the strip |

   So the tab strip is a **horizontally scrollable region, not clipped content**: every
   tab is reachable at all three widths. It is recorded here because a screenshot alone
   cannot show it, and because the last tab is off-screen in the default scroll position.
   Whether that is the right UX for five tabs at 1440px is a design question, not an
   overflow defect, and this matrix does not answer it.

No combination in this matrix shows content clipped by an ancestor with no way to reach it.

## Notes and limits

- **Designed breakpoints, not device profiles.** The three widths are the shell's own
  Compact / Medium / Expanded targets; they are viewport widths, not named devices.
- **Fixture data.** The harness mounts the real shell and real styles against fake
  backends; the layout evidence is genuine, the content is deterministic fixture data.
- **`fullPage: false`.** Each PNG is exactly the viewport, which is what makes the IHDR
  check meaningful. Content below the fold is not in the image; scroll-boundary behaviour
  is not claimed by this matrix.
- **Overflow probe is a copy, not the harness.** `scripts/desktop-screenshots.mjs` keeps
  its Vite server and page inside `main()`, so the probe script duplicates its plumbing
  (scene registry, `prepareScene`, theme seeding) verbatim and adds the measurement.
  No harness or source file was modified to produce this evidence.
- **Capture session race.** The first full pass aborted at `artifacts@1440/light` on a
  page error from `src/app/i18n.ts` (`ReferenceError: ZH_CN is not defined`) — a
  concurrent edit in this shared worktree landing as a broken intermediate state. The
  1440px group was re-run after that file settled; the 39 earlier captures were taken
  before the breakage and the harness throws on any page error, so no capture here comes
  from a page that errored.
- **PNG size optimizer skipped.** `python`/`PIL` is not on this host's PATH, so a few
  1440px captures exceed the harness's 200 KiB soft target and were written unoptimized.
  Bytes are recorded as measured.
