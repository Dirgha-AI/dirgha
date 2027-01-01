/**
 * ANSI colour tokens. Scoped to what the TUI actually uses — no
 * overreach into a full style system. Callers wrap strings via style().
 */

import {
  MONO_DARK_ANSI,
  MONO_DARK_ARGS,
  MONO_LIGHT_ANSI,
  MONO_LIGHT_ARGS,
} from "./mono-theme.generated.js";

const RESET = '\x1b[0m';

export interface Theme {
  userPrompt: string;
  assistant: string;
  thinking: string;
  tool: string;
  toolError: string;
  systemNotice: string;
  muted: string;
  accent: string;
  warning: string;
  danger: string;
  success: string;
}

// Dark palette — tuned for dark terminal backgrounds.
export const darkTheme: Theme = {
  userPrompt: '\x1b[1;36m',   // bold cyan
  assistant: '\x1b[0m',       // plain
  thinking: '\x1b[2;37m',     // dim grey
  tool: '\x1b[35m',           // magenta
  toolError: '\x1b[31m',      // red
  systemNotice: '\x1b[33m',   // yellow
  muted: '\x1b[2m',
  accent: '\x1b[1;34m',
  warning: '\x1b[33m',
  danger: '\x1b[31m',
  success: '\x1b[32m',
};

// Light palette — swaps dim/bright so white terminals stay legible.
export const lightTheme: Theme = {
  userPrompt: '\x1b[1;34m',   // bold blue (cyan washes out on light)
  assistant: '\x1b[0m',
  thinking: '\x1b[2;30m',     // dim black (not grey)
  tool: '\x1b[35m',
  toolError: '\x1b[1;31m',    // bold red so it pops
  systemNotice: '\x1b[33m',
  muted: '\x1b[2;30m',
  accent: '\x1b[1;34m',
  warning: '\x1b[1;33m',
  danger: '\x1b[1;31m',
  success: '\x1b[1;32m',
};

// Backward-compat alias — existing call sites use `defaultTheme`.
export const defaultTheme: Theme = darkTheme;

export type ThemeName =
  | 'default' | 'readable' | 'dark' | 'light' | 'none'
  | 'high-contrast-light' | 'high-contrast-dark'
  | 'colorblind-safe' | 'monochrome'
  | 'midnight' | 'ocean' | 'solarized' | 'warm'
  | 'violet-storm' | 'cosmic' | 'nord' | 'ember'
  | 'sakura' | 'obsidian-gold' | 'crimson'
  // Ports from gemini-cli (Apache-2.0). Original colour palettes preserved;
  // only the token shape was adapted, with secondary text tuned for WCAG AA.
  | 'dracula' | 'github-dark' | 'tokyonight' | 'atom-one-dark' | 'ayu-dark'
  // Google Material 3 surfaces.
  | 'google-light' | 'google-dark'
  // Dirgha Warm Mono (generated from design/tokens.json).
  | 'mono-dark' | 'mono-light'
  // T-02 breadth additions (truecolor palettes).
  | 'catppuccin-mocha' | 'gruvbox-dark' | 'rose-pine' | 'everforest' | 'kanagawa'
  // Follow the terminal background (light/dark) at resolution time.
  | 'system';

/**
 * Hex-colour palette for Ink components and downstream renderers that
 * support truecolor output. The escape-code `Theme` above remains the
 * source of truth for plain terminal rendering; Ink components can
 * read the hex palette via `paletteFor(name)` when they want richer
 * differentiation than ANSI 16-colour allows.
 *
 * Ported from the v1 `src/tui/themes.ts` catalogue so users who set
 * `/theme cosmic` etc. don't lose their name back to "unknown theme".
 */
/**
 * Semantic colour tokens — gemini-cli style. Use these for new components.
 * Group meaning rather than role:
 *   text.*       — content; primary > secondary > accent
 *   status.*     — pass/warn/fail signalling
 *   ui.*         — chrome elements (active state, dim separators, comments)
 *   border.*     — frame chrome
 *   background.* — fill (rendered as colour-by-bg in supported terminals)
 * Each named theme provides a SemanticColors block; the legacy flat
 * `Palette` keys (brand/accent/textPrimary/...) are projected from these
 * so existing call sites keep working through the migration.
 */
export interface SemanticColors {
  text: {
    primary: string;
    secondary: string;
    accent: string;
    link: string;
    response: string;
  };
  status: {
    success: string;
    warning: string;
    error: string;
  };
  ui: {
    active: string;
    comment: string;
    symbol: string;
    focus: string;
    dark: string;
    /** Optional gradient pair for logo / banner art. */
    gradient?: [string, string];
  };
  border: {
    default: string;
  };
  background: {
    primary: string;
    diff: { added: string; removed: string };
  };
}

/** Legacy flat palette. New code should reach for SemanticColors via Palette.text/.status/.ui. */
export interface Palette extends SemanticColors {
  /** @deprecated use ui.focus or status.success */
  brand: string;
  /** @deprecated use text.accent */
  accent: string;
  /** @deprecated use status.error */
  error: string;
  /** @deprecated use text.primary */
  textPrimary: string;
  /** @deprecated use text.secondary */
  textMuted: string;
  /** @deprecated use ui.active */
  borderActive: string;
  /** @deprecated use border.default */
  borderIdle: string;
  logoA: string;
  logoB: string;
}

/**
 * Compact theme builder — one row per palette, semantic tokens explicit.
 * Args:
 *   t = [primary, secondary, accent] text colours
 *   s = [success, warning, error] status colours
 *   u = [active, comment, symbol, focus, dark] ui chrome
 *   b = border-default
 *   bg = [primary, diffAdded, diffRemoved] background colours
 *   logo = [logoA, logoB] gradient pair
 */
function buildPalette(
  t: [string, string, string],
  s: [string, string, string],
  u: [string, string, string, string, string],
  b: string,
  bg: [string, string, string],
  logo: [string, string],
  link?: string,
): Palette {
  const [primary, secondary, accent] = t;
  const [success, warning, error] = s;
  const [active, comment, symbol, focus, dark] = u;
  const [bgPrimary, diffAdded, diffRemoved] = bg;
  return {
    text: { primary, secondary, accent, link: link ?? active, response: primary },
    status: { success, warning, error },
    ui: { active, comment, symbol, focus, dark, gradient: logo },
    border: { default: b },
    background: { primary: bgPrimary, diff: { added: diffAdded, removed: diffRemoved } },
    // Legacy flat aliases:
    brand: focus,
    accent,
    error,
    textPrimary: primary,
    textMuted: secondary,
    borderActive: active,
    borderIdle: b,
    logoA: logo[0],
    logoB: logo[1],
  };
}

function ansiForeground(hex: string, bold = false): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return bold ? "\x1b[1m" : "";
  const n = Number.parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `\x1b[${bold ? "1;" : ""}38;2;${r};${g};${b}m`;
}

function ansiThemeFromPalette(palette: Palette): Theme {
  return {
    userPrompt: ansiForeground(palette.text.accent, true),
    assistant: ansiForeground(palette.text.primary),
    thinking: ansiForeground(palette.text.secondary),
    tool: ansiForeground(palette.ui.active),
    toolError: ansiForeground(palette.status.error),
    systemNotice: ansiForeground(palette.status.warning),
    muted: ansiForeground(palette.textMuted),
    accent: ansiForeground(palette.text.accent),
    warning: ansiForeground(palette.status.warning),
    danger: ansiForeground(palette.status.error),
    success: ansiForeground(palette.status.success),
  };
}

export const PALETTES: Record<ThemeName, Palette> = {
  // Default. Tuned for legibility on common terminal backgrounds —
  // muted text stays above WCAG AA (~5.9:1 on #1F2937), border-idle
  // visible without dominating, accent + brand differentiate without
  // alarming. Replaces `dark` as the on-boot default.
  readable: buildPalette(
    ['#F3F4F6', '#9CA3AF', '#FCD34D'],
    ['#22C55E', '#FCD34D', '#F87171'],
    ['#5EEAD4', '#6B7280', '#9CA3AF', '#5EEAD4', '#1F2937'],
    '#374151',
    ['#0F172A', '#15803D', '#991B1B'],
    ['#5EEAD4', '#A78BFA'],
    '#60A5FA',
  ),
  // Default semantic alias — same palette as `readable`, exposed under
  // the neutral name users expect from `--theme default` / config.
  default: buildPalette(
    ['#F3F4F6', '#9CA3AF', '#FCD34D'],
    ['#22C55E', '#FCD34D', '#F87171'],
    ['#5EEAD4', '#6B7280', '#9CA3AF', '#5EEAD4', '#1F2937'],
    '#374151',
    ['#0F172A', '#15803D', '#991B1B'],
    ['#5EEAD4', '#A78BFA'],
    '#60A5FA',
  ),
  // WCAG AAA (>= 7:1) on a black terminal background.
  'high-contrast-dark': buildPalette(
    ['#FFFFFF', '#E6E6E6', '#FFFF00'],
    ['#00FF7F', '#FFFF00', '#FF7A7A'],
    ['#FFFF00', '#E6E6E6', '#FFFFFF', '#FFFF00', '#000000'],
    '#FFFFFF',
    ['#000000', '#003300', '#4D0000'],
    ['#FFFF00', '#FFFFFF'],
    '#00FFFF',
  ),
  // WCAG AAA (>= 7:1) on a white terminal background.
  'high-contrast-light': buildPalette(
    ['#000000', '#1A1A1A', '#0000CC'],
    ['#005A00', '#7A4F00', '#A40000'],
    ['#0000CC', '#1A1A1A', '#000000', '#0000CC', '#E6E6E6'],
    '#000000',
    ['#FFFFFF', '#CCFFCC', '#FFCCCC'],
    ['#0000CC', '#000000'],
    '#0000CC',
  ),
  // Okabe-Ito blue/orange/yellow palette — status colours stay
  // distinguishable under the common red/green colour-vision deficiencies.
  'colorblind-safe': buildPalette(
    ['#F2F4F7', '#C7CDD6', '#FFB000'],
    ['#56B4E9', '#F0E442', '#D55E00'],
    ['#56B4E9', '#C7CDD6', '#F2F4F7', '#FFB000', '#1A222B'],
    '#8A94A6',
    ['#0B0F14', '#0E3B52', '#4A2400'],
    ['#FFB000', '#56B4E9'],
    '#56B4E9',
  ),
  // Achromatic: hierarchy comes from weight/underline/reverse, never hue.
  monochrome: buildPalette(
    ['#FFFFFF', '#CCCCCC', '#FFFFFF'],
    ['#FFFFFF', '#FFFFFF', '#FFFFFF'],
    ['#FFFFFF', '#CCCCCC', '#FFFFFF', '#FFFFFF', '#333333'],
    '#CCCCCC',
    ['#000000', '#1A1A1A', '#1A1A1A'],
    ['#FFFFFF', '#CCCCCC'],
    '#FFFFFF',
  ),
  dark: buildPalette(
    ['#E5E7EB', '#9CA3AF', '#F59E0B'],
    ['#22C55E', '#F59E0B', '#EF4444'],
    ['#22C55E', '#6B7280', '#9CA3AF', '#22C55E', '#1F2937'],
    '#374151',
    ['#0F172A', '#15803D', '#991B1B'],
    ['#22C55E', '#60A5FA'],
  ),
  light: buildPalette(
    ['#111827', '#6B7280', '#D97706'],
    ['#16A34A', '#D97706', '#DC2626'],
    ['#16A34A', '#6B7280', '#374151', '#16A34A', '#9CA3AF'],
    '#E5E7EB',
    ['#FFFFFF', '#D1FAE5', '#FECACA'],
    ['#16A34A', '#2563EB'],
  ),
  none: buildPalette(
    ['#FFFFFF', '#FFFFFF', '#FFFFFF'],
    ['#FFFFFF', '#FFFFFF', '#FFFFFF'],
    ['#FFFFFF', '#FFFFFF', '#FFFFFF', '#FFFFFF', '#FFFFFF'],
    '#FFFFFF',
    ['#000000', '#FFFFFF', '#FFFFFF'],
    ['#FFFFFF', '#FFFFFF'],
  ),
  midnight: buildPalette(
    ['#E2E8F0', '#94A3B8', '#F59E0B'],
    ['#22C55E', '#F59E0B', '#EF4444'],
    ['#8B5CF6', '#475569', '#94A3B8', '#8B5CF6', '#1E293B'],
    '#1E293B',
    ['#020617', '#14532D', '#7F1D1D'],
    ['#8B5CF6', '#60A5FA'],
  ),
  ocean: buildPalette(
    ['#ECFEFF', '#22D3EE', '#F59E0B'],
    ['#22C55E', '#F59E0B', '#EF4444'],
    ['#06B6D4', '#0E7490', '#67E8F9', '#06B6D4', '#164E63'],
    '#164E63',
    ['#042F2E', '#14532D', '#7F1D1D'],
    ['#06B6D4', '#7DD3FC'],
  ),
  solarized: buildPalette(
    ['#EEE8D5', '#93A1A1', '#CB4B16'],
    ['#859900', '#B58900', '#DC322F'],
    ['#859900', '#586E75', '#93A1A1', '#268BD2', '#073642'],
    '#073642',
    ['#002B36', '#3F4D2E', '#5C2424'],
    ['#268BD2', '#859900'],
  ),
  warm: buildPalette(
    ['#FEF3C7', '#D97706', '#EF4444'],
    ['#84CC16', '#F59E0B', '#DC2626'],
    ['#F59E0B', '#92400E', '#FBBF24', '#F59E0B', '#1C0A00'],
    '#1C0A00',
    ['#1C0A00', '#3F2C00', '#3F0A0A'],
    ['#F59E0B', '#EF4444'],
  ),
  'violet-storm': buildPalette(
    ['#EDE9FE', '#A78BFA', '#A78BFA'],
    ['#22C55E', '#FBBF24', '#EF4444'],
    ['#8B5CF6', '#5B21B6', '#C4B5FD', '#8B5CF6', '#1E1B4B'],
    '#1E1B4B',
    ['#0F0A2A', '#14532D', '#7F1D1D'],
    ['#8B5CF6', '#A78BFA'],
  ),
  cosmic: buildPalette(
    ['#FFFFFF', '#FFBE0B', '#FB5607'],
    ['#3A86FF', '#FFBE0B', '#FF006E'],
    ['#FF006E', '#8338EC', '#FFBE0B', '#FF006E', '#1A1A1A'],
    '#1A1A1A',
    ['#000000', '#10B981', '#EF4444'],
    ['#FF006E', '#FB5607'],
  ),
  nord: buildPalette(
    ['#ECEFF4', '#D8DEE9', '#81A1C1'],
    ['#A3BE8C', '#EBCB8B', '#BF616A'],
    ['#88C0D0', '#4C566A', '#81A1C1', '#88C0D0', '#2E3440'],
    '#2E3440',
    ['#2E3440', '#3F4D2E', '#5C2424'],
    ['#88C0D0', '#81A1C1'],
  ),
  ember: buildPalette(
    ['#FFF176', '#FF8C00', '#FFD700'],
    ['#84CC16', '#FFD700', '#DC2626'],
    ['#FF4500', '#92400E', '#FBBF24', '#FF4500', '#1A0F00'],
    '#1A0F00',
    ['#1A0F00', '#3F2C00', '#3F0A0A'],
    ['#FF4500', '#FFD700'],
  ),
  sakura: buildPalette(
    ['#FFF0F3', '#FF5C8D', '#FF85A1'],
    ['#22C55E', '#FBBF24', '#EF4444'],
    ['#C4306A', '#831843', '#FBCFE8', '#C4306A', '#1F000A'],
    '#1F000A',
    ['#1F000A', '#14532D', '#7F1D1D'],
    ['#C4306A', '#FF85A1'],
  ),
  'obsidian-gold': buildPalette(
    ['#FFF8E7', '#E8A015', '#F5C518'],
    ['#84CC16', '#F5C518', '#EF4444'],
    ['#C47C0A', '#78350F', '#FBBF24', '#C47C0A', '#1A1100'],
    '#1A1100',
    ['#1A1100', '#3F2C00', '#3F0A0A'],
    ['#C47C0A', '#F5C518'],
  ),
  crimson: buildPalette(
    ['#FFB3C1', '#FF2952', '#FF2952'],
    ['#84CC16', '#FBBF24', '#DC143C'],
    ['#C10023', '#7F1D1D', '#FBA5B5', '#C10023', '#1A0005'],
    '#1A0005',
    ['#1A0005', '#14532D', '#7F1D1D'],
    ['#C10023', '#FF2952'],
  ),
  // ─────────────────────────────────────────────────────────────────
  // Ported palettes retain their visual identity; text.secondary is tuned
  // where required for WCAG AA on the declared primary terminal surface.
  // Sources: gemini-cli/packages/cli/src/ui/themes/builtin/dark/*.ts
  // ─────────────────────────────────────────────────────────────────
  dracula: buildPalette(
    ['#a3afb7', '#8c9cb8', '#ff79c6'],          // text: primary, secondary, accent
    ['#50fa7b', '#fff783', '#ff5555'],          // status: success, warning, error
    ['#8be9fd', '#6272a4', '#a3afb7', '#ff79c6', '#44475a'], // ui: active, comment, symbol, focus, dark
    '#44475a',                                  // border
    ['#282a36', '#11431d', '#6e1818'],          // background: primary, diffAdded, diffRemoved
    ['#ff79c6', '#8be9fd'],                     // logo gradient
    '#8be9fd',                                  // link
  ),
  'github-dark': buildPalette(
    ['#c0c4c8', '#8B949E', '#79B8FF'],
    ['#85E89D', '#FFAB70', '#F97583'],
    ['#79B8FF', '#6A737D', '#c0c4c8', '#B392F0', '#444c56'],
    '#444c56',
    ['#24292e', '#3C4636', '#502125'],
    ['#79B8FF', '#85E89D'],
    '#79B8FF',
  ),
  tokyonight: buildPalette(
    ['#c0caf5', '#a9b1d6', '#bb9af7'],
    ['#9ece6a', '#e0af68', '#f7768e'],
    ['#7aa2f7', '#565f89', '#a9b1d6', '#bb9af7', '#3b4261'],
    '#3b4261',
    ['#1a1b26', '#1c3328', '#3c1e2a'],
    ['#bb9af7', '#7aa2f7'],
    '#7aa2f7',
  ),
  'atom-one-dark': buildPalette(
    ['#abb2bf', '#8f9aa8', '#c678dd'],
    ['#98c379', '#e6c07b', '#e06c75'],
    ['#61aeee', '#5c6370', '#abb2bf', '#c678dd', '#3e4451'],
    '#3e4451',
    ['#282c34', '#1c3328', '#3c1e2a'],
    ['#c678dd', '#61aeee'],
    '#61aeee',
  ),
  'ayu-dark': buildPalette(
    ['#aeaca6', '#8A9199', '#D2A6FF'],
    ['#AAD94C', '#FFB454', '#F26D78'],
    ['#39BAE6', '#646A71', '#aeaca6', '#D2A6FF', '#3D4149'],
    '#3D4149',
    ['#0b0e14', '#1c3328', '#3c1e2a'],
    ['#D2A6FF', '#39BAE6'],
    '#39BAE6',
  ),
  // ─────────────────────────────────────────────────────────────────
  // Google Material 3 palettes.
  // ─────────────────────────────────────────────────────────────────
  'google-light': buildPalette(
    ['#1f1f1f', '#444746', '#0b57d0'],          // text: primary, secondary, accent
    ['#137333', '#8f4c00', '#b3261e'],          // status: success, warning, error
    ['#0b57d0', '#5f6368', '#444746', '#0b57d0', '#e9eef6'], // ui: active, comment, symbol, focus, dark
    '#c4c7c5',                                  // border
    ['#ffffff', '#e6f4ea', '#fce8e6'],          // background: primary, diffAdded, diffRemoved
    ['#0b57d0', '#137333'],                     // logo gradient
    '#0b57d0',                                  // link
  ),
  'google-dark': buildPalette(
    ['#e3e3e3', '#c4c7c5', '#a8c7fa'],
    ['#6dd58c', '#fdd663', '#f2b8b5'],
    ['#a8c7fa', '#9ea4aa', '#c4c7c5', '#a8c7fa', '#282a2c'],
    '#444746',
    ['#131314', '#0f2a1a', '#3a1a18'],
    ['#a8c7fa', '#6dd58c'],
    '#a8c7fa',
  ),
  // Dirgha Warm Mono - generated from design/tokens.json.
  'mono-dark': buildPalette(
    MONO_DARK_ARGS.text,
    MONO_DARK_ARGS.status,
    MONO_DARK_ARGS.ui,
    MONO_DARK_ARGS.border,
    MONO_DARK_ARGS.background,
    MONO_DARK_ARGS.logo,
    MONO_DARK_ARGS.link,
  ),
  'mono-light': buildPalette(
    MONO_LIGHT_ARGS.text,
    MONO_LIGHT_ARGS.status,
    MONO_LIGHT_ARGS.ui,
    MONO_LIGHT_ARGS.border,
    MONO_LIGHT_ARGS.background,
    MONO_LIGHT_ARGS.logo,
    MONO_LIGHT_ARGS.link,
  ),
  // T-02 breadth additions.
  'catppuccin-mocha': buildPalette(
    ['#CDD6F4', '#A6ADC8', '#F5C2E7'],
    ['#A6E3A1', '#F9E2AF', '#F38BA8'],
    ['#89B4FA', '#6C7086', '#A6ADC8', '#89B4FA', '#181825'],
    '#313244',
    ['#1E1E2E', '#24312B', '#3A1F2B'],
    ['#89B4FA', '#CBA6F7'],
    '#89B4FA',
  ),
  'gruvbox-dark': buildPalette(
    ['#EBDBB2', '#D5C4A1', '#FABD2F'],
    ['#B8BB26', '#FABD2F', '#FB4934'],
    ['#83A598', '#928374', '#D5C4A1', '#83A598', '#1D2021'],
    '#3C3836',
    ['#282828', '#2C3A2E', '#3C2020'],
    ['#83A598', '#FABD2F'],
    '#83A598',
  ),
  'rose-pine': buildPalette(
    ['#E0DEF4', '#908CAA', '#EBBCBA'],
    ['#9CCFD8', '#F6C177', '#EB6F92'],
    ['#C4A7E7', '#6E6A86', '#908CAA', '#C4A7E7', '#1F1D2E'],
    '#26233A',
    ['#191724', '#1E2B28', '#331C24'],
    ['#C4A7E7', '#EBBCBA'],
    '#9CCFD8',
  ),
  everforest: buildPalette(
    ['#D3C6AA', '#9DA9A0', '#A7C080'],
    ['#A7C080', '#DBBC7F', '#E67E80'],
    ['#7FBBA3', '#859289', '#9DA9A0', '#A7C080', '#272E33'],
    '#414B50',
    ['#2F383E', '#293B2C', '#3F2A2A'],
    ['#A7C080', '#7FBBA3'],
    '#7FBBA3',
  ),
  kanagawa: buildPalette(
    ['#DCD7BA', '#C8C093', '#E6C384'],
    ['#98BB6C', '#E6C384', '#E46876'],
    ['#7E9CD8', '#727169', '#C8C093', '#7E9CD8', '#16161D'],
    '#54546D',
    ['#1F1F28', '#29352A', '#3A2224'],
    ['#7E9CD8', '#E6C384'],
    '#7E9CD8',
  ),
  // Static placeholder for the inspectable palette table; paletteFor('system')
  // resolves the current terminal background instead of reading this entry.
  system: buildPalette(
    ['#E5E7EB', '#9CA3AF', '#F59E0B'],
    ['#22C55E', '#F59E0B', '#EF4444'],
    ['#22C55E', '#6B7280', '#9CA3AF', '#22C55E', '#1F2937'],
    '#374151',
    ['#0F172A', '#15803D', '#991B1B'],
    ['#22C55E', '#60A5FA'],
  ),
};

export function paletteFor(name: string | undefined): Palette {
  if (name === 'system') return PALETTES[terminalBackground(process.env) === 'light' ? 'light' : 'dark'];
  if (name && Object.hasOwn(PALETTES, name)) return PALETTES[name as ThemeName];
  return PALETTES.dark;
}

/**
 * The 16-ANSI Theme each named theme maps to. `dark`/`light`/`none`
 * use their dedicated escape-code tables; the accessibility themes
 * define their own attribute/colour tables below. Every theme also has
 * a hex Palette consumed by Ink components that opt into `paletteFor()`.
 */
const monoTheme: Theme = {
  userPrompt: '\x1b[1m',      // bold
  assistant: '',
  thinking: '\x1b[2m',        // dim
  tool: '\x1b[4m',            // underline
  toolError: '\x1b[1;4m',     // bold + underline (no colour)
  systemNotice: '\x1b[1m',
  muted: '\x1b[2m',
  accent: '\x1b[1m',
  warning: '\x1b[1;4m',
  danger: '\x1b[1;4m',
  success: '\x1b[1m',
};

const highContrastDarkTheme: Theme = {
  userPrompt: '\x1b[1;93m',   // bold bright yellow
  assistant: '\x1b[0m',
  thinking: '\x1b[2;97m',
  tool: '\x1b[96m',           // bright cyan
  toolError: '\x1b[1;91m',
  systemNotice: '\x1b[93m',
  muted: '\x1b[2;97m',
  accent: '\x1b[1;93m',
  warning: '\x1b[93m',
  danger: '\x1b[1;91m',
  success: '\x1b[92m',
};

const highContrastLightTheme: Theme = {
  userPrompt: '\x1b[1;34m',
  assistant: '\x1b[0m',
  thinking: '\x1b[2;30m',
  tool: '\x1b[4;30m',
  toolError: '\x1b[1;31m',
  systemNotice: '\x1b[1;33m',
  muted: '\x1b[2;30m',
  accent: '\x1b[1;34m',
  warning: '\x1b[1;33m',
  danger: '\x1b[1;31m',
  success: '\x1b[1;32m',
};

const colorblindSafeTheme: Theme = {
  userPrompt: '\x1b[1;33m',
  assistant: '\x1b[0m',
  thinking: '\x1b[2;37m',
  tool: '\x1b[36m',
  toolError: '\x1b[38;5;208m', // orange, not red/green
  systemNotice: '\x1b[33m',
  muted: '\x1b[2m',
  accent: '\x1b[1;33m',
  warning: '\x1b[33m',
  danger: '\x1b[38;5;208m',
  success: '\x1b[36m',         // sky blue
};

export const themes: Record<ThemeName, Theme> = {
  default: darkTheme,
  readable: darkTheme,
  dark: darkTheme,
  light: lightTheme,
  'high-contrast-light': highContrastLightTheme,
  'high-contrast-dark': highContrastDarkTheme,
  'colorblind-safe': colorblindSafeTheme,
  monochrome: monoTheme,
  none: Object.fromEntries(
    Object.keys(darkTheme).map(k => [k, '']),
  ) as unknown as Theme,
  midnight: darkTheme,
  ocean: darkTheme,
  solarized: darkTheme,
  warm: darkTheme,
  'violet-storm': darkTheme,
  cosmic: darkTheme,
  nord: darkTheme,
  ember: darkTheme,
  sakura: darkTheme,
  'obsidian-gold': darkTheme,
  crimson: darkTheme,
  dracula: darkTheme,
  'github-dark': darkTheme,
  tokyonight: darkTheme,
  'atom-one-dark': darkTheme,
  'ayu-dark': darkTheme,
  'google-light': lightTheme,
  'google-dark': darkTheme,
  'mono-dark': MONO_DARK_ANSI,
  'mono-light': MONO_LIGHT_ANSI,
  'catppuccin-mocha': ansiThemeFromPalette(PALETTES['catppuccin-mocha']),
  'gruvbox-dark': ansiThemeFromPalette(PALETTES['gruvbox-dark']),
  'rose-pine': ansiThemeFromPalette(PALETTES['rose-pine']),
  everforest: ansiThemeFromPalette(PALETTES.everforest),
  kanagawa: ansiThemeFromPalette(PALETTES.kanagawa),
  system: darkTheme,
};

/** Look up a theme by name; unknown names fall back to dark. */
export function getTheme(name: string | undefined): Theme {
  if (name === 'system') {
    return themes[terminalBackground(process.env) === 'light' ? 'light' : 'dark'];
  }
  if (name && name !== 'system' && Object.hasOwn(themes, name)) return themes[name as ThemeName];
  return darkTheme;
}

export function listThemes(): ThemeName[] {
  return Object.keys(themes) as ThemeName[];
}

export interface ColorEnv {
  NO_COLOR?: string;
  TERM?: string;
  DIRGHA_PLAIN?: string;
  DIRGHA_SCREEN_READER?: string;
  COLORFGBG?: string;
  TERM_BACKGROUND?: string;
}

/**
 * Terminal background from the environment only (no terminal I/O):
 * explicit TERM_BACKGROUND first, then the last COLORFGBG field
 * (7 and 9-15 are light backgrounds). Defaults to dark.
 */
export function terminalBackground(
  env: ColorEnv | undefined = typeof process !== 'undefined' ? process.env : undefined,
): 'dark' | 'light' {
  if (!env) return 'dark';
  const declared = (env.TERM_BACKGROUND ?? '').toLowerCase();
  if (declared === 'light' || declared === 'dark') return declared;
  if (env.COLORFGBG) {
    const fields = env.COLORFGBG.split(';');
    const bg = Number.parseInt(fields[fields.length - 1] ?? '', 10);
    if (Number.isFinite(bg) && (bg === 7 || (bg >= 9 && bg <= 15))) return 'light';
  }
  return 'dark';
}

function envTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * Colour is enabled only on a TTY and when the environment has not opted
 * out. NO_COLOR (any presence), TERM=dumb, and plain/screen-reader mode
 * all disable ANSI output.
 */
export function isColorEnabled(
  env: ColorEnv | undefined = typeof process !== 'undefined' ? process.env : undefined,
  isTTY: boolean | undefined = typeof process !== 'undefined' ? Boolean(process.stdout?.isTTY) : false,
): boolean {
  if (!env || !isTTY) return false;
  if (env.NO_COLOR !== undefined) return false;
  if (env.TERM === 'dumb') return false;
  if (envTruthy(env.DIRGHA_PLAIN) || envTruthy(env.DIRGHA_SCREEN_READER)) return false;
  return true;
}

/** True when the terminal/environment asks for linear, plain output. */
export function isPlainEnv(
  env: ColorEnv | undefined = typeof process !== 'undefined' ? process.env : undefined,
): boolean {
  if (!env) return false;
  if (env.TERM === 'dumb') return true;
  return envTruthy(env.DIRGHA_PLAIN) || envTruthy(env.DIRGHA_SCREEN_READER);
}

/**
 * Resolve the theme name actually used for terminal output. Unknown names
 * keep the historical `dark` fallback; colour suppression always resolves
 * to `none` so no ANSI token can leak into plain output.
 */
export function effectiveThemeName(
  name: string | undefined,
  env: ColorEnv | undefined = typeof process !== 'undefined' ? process.env : undefined,
  isTTY: boolean | undefined = typeof process !== 'undefined' ? Boolean(process.stdout?.isTTY) : false,
): ThemeName {
  if (!isColorEnabled(env, isTTY)) return 'none';
  if (name === 'system') return terminalBackground(env) === 'light' ? 'light' : 'dark';
  if (name && Object.hasOwn(themes, name)) return name as ThemeName;
  return 'dark';
}

export function style(token: string, text: string): string {
  // No ANSI off-TTY (pipes, files, agent harnesses), under NO_COLOR,
  // TERM=dumb, or plain/screen-reader mode: captured human output must
  // stay parseable plain text (audit F11).
  if (typeof process === "undefined" || !isColorEnabled(process.env, Boolean(process.stdout?.isTTY))) {
    return text;
  }
  return `${token}${text}${RESET}`;
}

export function styleDim(text: string): string {
  return style(defaultTheme.muted, text);
}

export function noColour(): Theme {
  return themes.none;
}
