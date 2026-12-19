# Dirgha Design cross-surface drift report (UN8)

Date: 2026-12-19. Canonical source: `design/tokens.json` (Dirgha Warm Mono
v1.1.0). Surfaces compared: this repo's desktop stylesheet, the web console
checkout, Sancho's web theme, and the mobile shell (absent). Nothing outside
this repo was modified.

## How to reproduce

```sh
# In-repo gate (strict, green):
npm run design:drift

# Cross-surface report (read-only paths; a missing path is skipped):
node scripts/design-drift.mjs \
  --surface desktop=desktop/src/styles/tokens.css \
  --manifest desktop=design/surfaces/desktop.json \
  --surface dirgha-web=../dirgha-web/src/styles/tokens.css \
  --manifest dirgha-web=design/surfaces/dirgha-web.json \
  --surface sancho=/root/sancho-final/apps/web/src/ui/theme.css \
  --manifest sancho=design/surfaces/sancho.json \
  --surface mobile=mobile/www/design-tokens.css
```

The checker flattens JSON token trees (resolving `{path}` aliases) and CSS
custom properties (first declaration = default scheme), normalises names
(`fontSizeBase` = `font-size-base` = `font.size.base`) and values (hex case,
`rgb()` → hex, whitespace), and matches exact paths, then unique dotted
suffixes, then manifest aliases. A manifest can alias local names, ignore
canonical tokens with a reason, and allowlist local-only tokens with a reason.

## Results

| surface | tokens | mapped | missing | divergent | extra | documented-ignore |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| desktop (in repo) | 78 | 53 | 0 | 0 | 0 | 3 |
| dirgha-web | 34 | 26 | 7 | 3 | 0 | 23 |
| sancho | 44 | 3 | 0 | 2 | 0 | 53 |
| mobile | — | — | — | — | — | skipped: no token sheet in `mobile/www` |

### desktop (this repo) — green

Strict run exits 0. The three documented ignores are canonical roles with no
default-block desktop counterpart yet: `color.dark` (dark ground), `color.darkMuted`
(dark muted text) and `color.accentBright` (bright ochre; CLI-only today).
The desktop contrast suite covers the dark scheme those roles live in.

### dirgha-web

Missing: `color.shell`, `color.raised`, `radius.2xs`, `radius.md`, `radius.lg`,
`radius.xl`, `radius.pill`.
Divergent: `radius.sm` (web `--radius-sm` is 4px, canonical is 8px),
`typography.fontUi` (web product stack drops the `Google Sans`/`Roboto`
fallbacks), `typography.fontMono` (web uses IBM Plex Mono before the mono
generics).

Recommendations:
1. Rename the web 4px radius: it collides with the canonical `radius.sm`
   (8px). Adopt the canonical radius scale, or keep 4px as `radius.2xs`.
2. Add `--shell`/`--raised` aliases for the two missing surfaces so the web
   console and desktop name the same grounds the same way.
3. Point the product font stacks at the canonical UI/mono families and append
   the editorial faces after them.
4. Adopt the canonical type scale and elevation tokens (currently ignored).

### sancho

Divergent: `color.ink` (#111918 vs #191612), `color.inkMuted` (#526360 vs
#665c4f). Sancho is a clinical vertical with its own teal action palette, so
the rest of its palette is intentionally local.

Recommendations:
1. Keep the clinical palette, but derive ink and muted ink from the canonical
   values (or document the cooler ink as a deliberate vertical override).
2. Keep the editorial terracotta (#963d2b) as the one shared accent; it
   already matches exactly.
3. If Sancho ever shares components with the console, adopt the canonical
   radius/motion scale first.

### mobile

`mobile/www` is a Capacitor shell with no token sheet of its own, so there is
nothing to compare. Recommendation: when the mobile UI grows its own styles,
add `mobile/www/tokens.css` and pass it as a surface; the checker skips it
cleanly until then.

## Contrast

`desktop/src/styles/contrast.test.ts` builds a 457-pair matrix from the
stylesheet: 7 themes × (7 text tokens × 8 surfaces + 8 focus-ring pairs +
1 on-accent pair) + 2 terminal pairs. All pairs pass (4.5:1 text, 3:1 focus).
The canonical palette is checked separately in
`src/tui/__tests__/mono-theme.test.ts` (light ink on light surfaces, dark text
on the dark ground).

Finding outside the gate: `--border-strong` measures 1.3–1.8:1 and
`--border-emphasis` 2.0–4.6:1 against the default surface. WCAG 1.4.11 only
requires 3:1 where a border is the sole way to identify a control. Recommendation:
keep hairlines decorative, and make sure every control that relies on its
border for affordance uses `--signal` (≥5.1:1 in every theme) or a filled
surface, not `--border-strong` alone.

## Keyboard

`desktop/src/styles/keyboard-contract.test.ts` enforces: no positive
`tabindex`; every `tabIndex={0}` target has a role or name; the global
`:focus-visible` ring is token-driven and reduced motion is honoured; and two
ratchets that cannot grow silently:

- 11 CSS modules zero the outline without a local `:focus-visible` rule
  (`KNOWN_FOCUS_GAPS`).
- 2 pointer-only click targets: the file minimap `<svg>` and the conversation
  click-delegation `<div>` (`KNOWN_KEY_TARGET_GAPS`). Both sit on top of a
  keyboard-accessible surface; neither is the only way to act.

Recommendation: work the 11 focus-gap files one at a time, replacing
`outline: 0` with a local `:focus-visible` treatment, and remove each entry
from the ratchet as it lands.

## Honest states

`desktop/src/components/HonestState.tsx` is the shared worded state block:
loading, empty, error, offline, unavailable. Each state renders a sentence
(never colour alone), error is `role="alert"`, the others are `role="status"`,
and a retry is only offered when the caller can actually retry.
`HonestState.test.tsx` covers all five states, the live-region roles, the retry
rules and tab reachability.

`desktop/src/features/honest-states.test.ts` audits the 26 async desktop
surfaces. Every surface is classified (`data`, `action`, `render`) and every
required state is either worded in the component or registered as a gap with a
reason; a new unclassified surface or an undocumented gap fails, and a fixed
gap fails until its register entry is removed. Current result: 23 surfaces
carry registered gaps (63 state gaps in total), 2 render-only surfaces need
none, and only `AvatarsPage` covers all five states. The gaps are real work
(offline/unavailable branches are the most common), not waivers.

Recommendation: start with `SidePane`, `Inspector` and `UsageSection`, which
have the largest data-surface gaps, and reuse `HonestState` for the copy.

## Screenshots (320/768/1440)

Not produced. This checkout has the desktop Playwright dependency but no
running app server and no installed browser harness; faking screenshots would
be worse than the gap. The CSS is responsive (`min-width: 320px` on the shell),
and the Playwright config exists in `desktop/`, so the 320/768/1440 captures
belong to the next wave that can boot the app.
