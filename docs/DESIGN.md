# Dirgha Design

One design-token source of truth for every Dirgha surface, with generated
artifacts and offline drift/contrast/conformance gates.

## Single source of truth

`design/tokens.json` (Dirgha Warm Mono) is canonical. It is backwards
compatible with the 1.0 CLI token file and now carries the shared semantic
set:

- **`semantic.color`** — palettes for `light` and `dark` (plus the desktop
  `paper`, `midnight`, `sand`, `sand-dark`, and `contrast` palettes). Each
  palette defines `surface.*`, `text.*`, `border.*`, `status.*` (signal,
  success, attention, danger and soft fills), `focus.ring`, and `elevation.*`
  (`soft`, `float`, `menu`).
- **`semantic.terminal`** — the constant dark terminal palette shared with the
  xterm canvas configuration.
- **`semantic.scrim`** — the modal backdrop tint.
- **`typography`** — UI, display and mono stacks; `fontSizeBase`; the `rem`
  type scale (`typeScale`); weights and tracking.
- **`spacing`** — 4px-based spacing scale (`--space-0` … `--space-16`).
- **`radius`**, **`motion`** — existing scales, unchanged.
- **`focus`** — ring width, offset and style (`--focus-ring*`).
- **`layout`** — hairline width and conversation width.
- **`color`**, **`cli`** — legacy 1.0 warm-mono roles and CLI
  `mono-dark` / `mono-light` palettes, preserved for compatibility.

Never edit a generated file. Change `design/tokens.json` and regenerate.

## Generator and drift gate

```sh
node scripts/build-design-tokens.mjs          # write generated outputs
node scripts/build-design-tokens.mjs --check  # fail if any output is stale
```

Outputs:

| Output | Consumer |
| --- | --- |
| `src/tui/mono-theme.generated.ts` | CLI `mono-dark` / `mono-light` theme args and ANSI tables (`src/tui/theme.ts`) |
| `desktop/src/styles/generated-tokens.css` | Desktop CSS custom properties: palettes, type, spacing, radius, motion, focus, elevation, terminal |

`desktop/src/styles/tokens.css` imports `generated-tokens.css` and keeps only
base element styles and focus/reduced-motion rules. Desktop appearance
preferences (`desktop/src/app/appearance.ts`) continue to write `data-theme`,
`--font-size-base`, `--font-ui-preferred`, `--font-mono-preferred`, and
`--conversation-width`; imported themes are normalized in
`desktop/src/app/importedTheme.ts` and pinned to the generated light/dark base
by `desktop/src/styles/tokens.test.ts`.

## Module consumption

- **CLI (now)** — `src/tui/theme.ts` reads the generated mono themes and keeps
  the legacy named palette catalogue as a documented exception. New CLI
  surfaces should consume `paletteFor(name)` / semantic palette roles instead
  of raw hex.
- **Desktop (now)** — all stylesheets consume CSS custom properties. Raw
  colours are disallowed outside the generated token layer; the xterm canvas
  configuration is the one documented source exception because the terminal
  paints its own canvas and cannot read CSS variables (its values are pinned
  to the `--*-terminal` tokens by test).
- **Web console (adapter, separate repository)** — sync
  `desktop/src/styles/generated-tokens.css` (or emit the same CSS from the
  shared token generator) as the console's token stylesheet and keep the same
  custom-property names (`--surface-*`, `--text-*`, `--border-*`, `--signal*`,
  `--success*`, `--attention*`, `--danger*`, `--focus-ring*`, `--shadow-*`,
  `--space-*`, `--radius-*`, `--motion-*`, `--ease-*`, `--text-*`). Do not
  fork palette values; run the generator `--check` and conformance gate in
  that repository against the same `design/tokens.json`.
- **Dirgha Mail (adapter)** — map the monochrome inbox roles to the shared
  semantic set: ground to `surface.shell` / `surface.raised`, ink ramp to
  `text.primary` / `text.secondary` / `text.tertiary`, rules to `border.*`,
  unread/action to `status.signal`, and focus to `focus.ring`. Consume the
  emitted custom properties; no mail-specific palette fork.
- **Dirgha Health / Sancho (adapter)** — map the offline-first clinical
  surface to the same custom-property contract (light/dark plus high-contrast
  via `data-theme="contrast"`), preserving its patient-safety status colours
  through `status.success` / `status.attention` / `status.danger` and using
  the same AA contrast and focus-ring gates. The adapter lands in the Sancho
  repository; this repository owns the canonical token values and gates.

## Conformance gate

```sh
node scripts/design-conformance.mjs --check
```

The gate is offline and dependency-free. It validates the semantic token
shape, verifies both generated outputs are current, checks contrast ratios for
key token pairs (WCAG AA: 4.5:1 for text and text on accent, 3:1 for focus
rings and status UI marks) across every semantic palette and both CLI mono
themes, and scans desktop CSS/TS(X) and CLI TUI sources for raw hex or
functional/named colour literals.

Documented exceptions live in `scripts/design-conformance.mjs`:
`TerminalPanel.tsx` (xterm canvas literals pinned to terminal tokens),
`src/tui/theme.ts` (legacy named theme catalogue), and the legacy CLI logo /
diff fallback components that predate the shared token set. Any new raw
colour needs a token first; add an exception only with a written reason.

## Changing a token

1. Edit `design/tokens.json` (bump `version` when the semantic set changes).
2. Run `node scripts/build-design-tokens.mjs`.
3. Run `node scripts/design-conformance.mjs --check`.
4. Run targeted tests:
   - `npx vitest run src/tui/__tests__/design-conformance.test.ts src/tui/__tests__/mono-theme.test.ts --config vitest.offline.config.ts`
   - desktop `tokens.test.ts` and `shell-states.test.ts`
5. Commit source tokens, generated files, and tests together.
