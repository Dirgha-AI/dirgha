# CLI accessibility & themes

<!-- evidence: src/tui/__tests__/a11y-themes.test.ts -->

The Dirgha CLI (`dirgha`) is usable without colour, without animation and
without a full-screen UI. This page covers the accessibility switches, the
named themes, and the guarantees each mode makes.

## Quick start

```bash
dirgha --plain                 # screen-reader / plain mode
NO_COLOR=1 dirgha              # no ANSI colour
TERM=dumb dirgha               # plain mode implied
dirgha --theme high-contrast-dark
```

## Colour suppression

Colour is emitted only when **all** of the following hold: stdout is a TTY,
`NO_COLOR` is unset, `TERM` is not `dumb`, and plain mode is off.

| Setting | Effect |
|---|---|
| `NO_COLOR` (any value, including empty) | Disables ANSI colour. Presence is what matters, per the [NO_COLOR convention](https://no-color.org/). |
| `TERM=dumb` | Disables colour **and** enables plain mode. |
| `DIRGHA_PLAIN=1` | Enables plain mode (and therefore disables colour). |
| `DIRGHA_SCREEN_READER=1` | Alias for `DIRGHA_PLAIN`. |
| `--plain` | Enables plain mode for this invocation. |
| `screenReaderMode: true` in config | Enables plain mode by default. |
| Non-TTY stdout (pipe, file, agent harness) | No ANSI escapes; output stays parseable plain text. |

When colour is suppressed the effective theme resolves to `none`, so no
theme token can leak an escape sequence.

## Named themes

`--theme <name>`, `DIRGHA_THEME=<name>`, the `theme` config key, or the
`/theme` slash command select a palette. Unknown names fail loudly for
`--theme` and fall back to `dark` elsewhere.

| Theme | Purpose |
|---|---|
| `default` | Neutral semantic alias for the standard dark palette. |
| `readable` / `dark` | Existing default dark palette. |
| `light` | Palette for light terminals. |
| `high-contrast-dark` | WCAG AAA (>= 7:1) foregrounds on a black background. |
| `high-contrast-light` | WCAG AAA (>= 7:1) foregrounds on a white background. |
| `colorblind-safe` | Blue / yellow / vermillion status colours (Okabe-Ito), distinguishable under common red-green colour-vision deficiencies. |
| `monochrome` | Achromatic: hierarchy comes from bold, dim, underline and reverse, never hue. |
| `none` | Empty tokens: no styling at all. |

The full catalogue (including `midnight`, `ocean`, `solarized`, `cosmic`,
`nord`, `sakura`, `mono-dark`, `mono-light`, ...) is listed by
`/theme` with no arguments.

Contrast targets are enforced by tests: high-contrast themes must reach
WCAG AAA (7:1), the remaining named accessibility themes must reach WCAG AA
(4.5:1) for every semantic token against their background.

## Plain / screen-reader mode

`--plain`, `screenReaderMode: true`, `DIRGHA_PLAIN=1`,
`DIRGHA_SCREEN_READER=1` or `TERM=dumb` switch the CLI to linear output:

- No ANSI escapes at all (no colour, cursor movement, or clearing).
- No spinner animation and no braille spinner frames.
- No alternate screen buffer; output stays in normal scrollback.
- No box-drawing characters; status is carried by literal labels such as
  `[tool]`, `[tool done]`, `[tool error]` and `[error]`.
- Canonical line input: raw mode and Escape-key interception are disabled
  so assistive technology receives ordinary lines.
- The Ink TUI is bypassed; the readline path is always used.

## Reduced motion

`reducedMotion: true` in config or `DIRGHA_REDUCED_MOTION=1` stops spinner
frame animation. The spinner is replaced by a static `...` marker while work
is active. Elapsed-time and token counters still update (they convey
information rather than decorate).

## Keyboard reference

| Key | Action |
|---|---|
| Enter | Send the current line |
| Esc | Cancel the active turn, or clear the input line (interactive mode) |
| Ctrl+C | Cancel the active turn; at the prompt, exit |
| `/help` | List slash commands |
| `/theme [name]` | Show or switch the theme |

## Config keys

```json
{
  "theme": "high-contrast-dark",
  "screenReaderMode": false,
  "reducedMotion": false
}
```

Environment overrides (`DIRGHA_THEME`, `DIRGHA_PLAIN`,
`DIRGHA_REDUCED_MOTION`) win over the config file.

## Verifying

```bash
npx vitest run src/tui/__tests__/a11y-themes.test.ts
```

The suite computes WCAG contrast ratios from the palettes, checks
`NO_COLOR` / `TERM=dumb` / plain suppression in `style()`, and asserts the
plain renderer emits no ANSI, spinner frames, box drawing or alternate
screen sequences.
