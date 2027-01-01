/**
 * Configurable input keymap.
 *
 * The model is pure so it can be tested without mounting Ink:
 *
 *   - A key spec is a modifier-prefixed key (`ctrl+e`, `alt+up`, `?`) or a
 *     two-step leader chord (`leader n`, `leader+ctrl+u`). The `leader`
 *     token resolves to the configured leader key.
 *   - `mode` scopes a binding: `global` (always), `insert` (typing while no
 *     turn is streaming) or `busy` (a turn is streaming). A mode-specific
 *     binding wins over a `global` one for the same key.
 *   - A config entry with `key` replaces the command's built-in binding(s);
 *     adding `mode` scopes the replacement to that one mode. An entry with
 *     `disabled: true` removes them instead.
 *
 * Configuration lives under the top-level `keymap` field in config.json:
 *
 *   {
 *     "keymap": {
 *       "leader": "ctrl+x",
 *       "bindings": [
 *         { "command": "prompt.yolo", "key": "ctrl+j" },
 *         { "command": "prompt.upgrade", "disabled": true }
 *       ]
 *     }
 *   }
 *
 * InputBox owns the fixed keys Ink and the terminal need verbatim: Ctrl+C
 * (two-press exit), Enter/Esc inside the vim editor, and `?` on an empty
 * buffer. Everything else routes through this module.
 */

export const INPUT_MODES = ["global", "insert", "busy"] as const;
export type InputMode = (typeof INPUT_MODES)[number];

export interface KeyMods {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface Chord {
  mods: KeyMods;
  /** Named key (`enter`, `up`, `backspace`, …) or a single character. */
  key: string;
}

export interface ParsedSpec {
  /** One chord, or leader chord + second chord. */
  steps: Chord[];
}

export interface KeymapCommandInfo {
  command: string;
  description: string;
  defaults: readonly { spec: string; mode: InputMode }[];
}

/** Leader token used inside a spec to reference `keymap.leader`. */
const LEADER_TOKEN = "leader";

export const KEYMAP_COMMANDS: readonly KeymapCommandInfo[] = [
  {
    command: "prompt.yolo",
    description: "Toggle YOLO (auto-approve) mode",
    defaults: [{ spec: "ctrl+y", mode: "global" }],
  },
  {
    command: "prompt.steer",
    description: "Toggle steer mode for the next submission",
    defaults: [{ spec: "ctrl+t", mode: "global" }],
  },
  {
    command: "prompt.upgrade",
    description: "Self-upgrade the CLI",
    defaults: [{ spec: "ctrl+u", mode: "insert" }],
  },
  {
    command: "overlay.models",
    description: "Open the model picker",
    defaults: [{ spec: "ctrl+m", mode: "insert" }],
  },
  {
    command: "overlay.help",
    description: "Open the help overlay",
    defaults: [{ spec: "ctrl+h", mode: "insert" }],
  },
  {
    command: "agent.picker",
    description: "Open the agent picker (leader a)",
    defaults: [{ spec: "leader a", mode: "insert" }],
  },
  {
    command: "paste.toggle",
    description: "Expand or collapse a pasted block",
    defaults: [{ spec: "ctrl+e", mode: "insert" }],
  },
  {
    command: "queue.editLast",
    description: "Pull the last queued message back into the input",
    defaults: [{ spec: "up", mode: "busy" }],
  },
  {
    command: "queue.reorderUp",
    description: "Move the last queued message one slot earlier",
    defaults: [{ spec: "alt+up", mode: "busy" }],
  },
  {
    command: "queue.reorderDown",
    description: "Move the last queued message one slot later",
    defaults: [{ spec: "alt+down", mode: "busy" }],
  },
  {
    command: "history.prev",
    description: "Recall the previous submitted prompt",
    defaults: [{ spec: "up", mode: "insert" }],
  },
  {
    command: "history.next",
    description: "Walk forward through prompt history",
    defaults: [{ spec: "down", mode: "insert" }],
  },
];

const COMMANDS = new Map(KEYMAP_COMMANDS.map((c) => [c.command, c]));

/** Ink / terminal key names accepted in a spec, mapped to their canonical form. */
const NAMED_KEYS = new Map<string, string>([
  ["enter", "enter"],
  ["return", "enter"],
  ["escape", "escape"],
  ["esc", "escape"],
  ["tab", "tab"],
  ["space", "space"],
  ["backspace", "backspace"],
  ["delete", "delete"],
  ["del", "delete"],
  ["up", "up"],
  ["down", "down"],
  ["left", "left"],
  ["right", "right"],
  ["home", "home"],
  ["end", "end"],
  ["pageup", "pageup"],
  ["pgup", "pageup"],
  ["pagedown", "pagedown"],
  ["pgdn", "pagedown"],
]);

const MODIFIERS = new Map<string, keyof KeyMods>([
  ["ctrl", "ctrl"],
  ["control", "ctrl"],
  ["alt", "alt"],
  ["meta", "alt"],
  ["opt", "alt"],
  ["option", "alt"],
  ["shift", "shift"],
]);

export type ParseResult =
  | { ok: true; spec: ParsedSpec }
  | { ok: false; error: string };

function noMods(): KeyMods {
  return { ctrl: false, alt: false, shift: false };
}

function isLeaderStep(token: string): boolean {
  return token.toLowerCase() === LEADER_TOKEN;
}

function parseChordToken(
  token: string,
): { ok: true; chord: Chord } | { ok: false; error: string } {
  const segments = token.split("+");
  const keySegment = segments.pop() ?? "";
  const mods = noMods();
  for (const raw of segments) {
    const mod = MODIFIERS.get(raw.trim().toLowerCase());
    if (!mod) {
      return { ok: false, error: `unknown modifier "${raw}" in "${token}"` };
    }
    mods[mod] = true;
  }
  if (keySegment === "") {
    return { ok: false, error: `missing key after "+" in "${token}"` };
  }
  const lower = keySegment.toLowerCase();
  if (lower === LEADER_TOKEN) {
    return { ok: false, error: `"${LEADER_TOKEN}" must be the first step of a chord` };
  }
  const named = NAMED_KEYS.get(lower);
  if (named !== undefined) {
    if (named === "space" && mods.shift) {
      return { ok: false, error: `"space" does not take shift in "${token}"` };
    }
    return { ok: true, chord: { mods, key: named } };
  }
  if ([...keySegment].length === 1) {
    const ch = keySegment === " " ? "space" : keySegment.toLowerCase();
    return { ok: true, chord: { mods, key: ch } };
  }
  return { ok: false, error: `unknown key "${keySegment}" in "${token}"` };
}

/**
 * Parse a key spec. Returns a reason instead of throwing so a hand-edited
 * config produces a warning naming the offending entry.
 */
export function parseKeySpec(raw: unknown): ParseResult {
  if (typeof raw !== "string") {
    return { ok: false, error: "key must be a string" };
  }
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false, error: "key is empty" };

  let steps = trimmed.split(/\s+/);
  if (steps.length === 1) {
    const leaderPrefixed = trimmed.split("+");
    if (leaderPrefixed.length > 1 && isLeaderStep(leaderPrefixed[0] ?? "")) {
      steps = [leaderPrefixed[0] ?? LEADER_TOKEN, leaderPrefixed.slice(1).join("+")];
    }
  }
  if (steps.length > 2) {
    return { ok: false, error: `"${trimmed}" has more than two steps` };
  }
  if (steps.length === 1) {
    if (isLeaderStep(trimmed)) {
      return { ok: false, error: `"${trimmed}" needs a second key` };
    }
    const single = parseChordToken(trimmed);
    if (!single.ok) return single;
    return { ok: true, spec: { steps: [single.chord] } };
  }

  const [first, second] = steps as [string, string];
  if (!isLeaderStep(first)) {
    return { ok: false, error: `"${trimmed}" must start with "${LEADER_TOKEN}"` };
  }
  const tail = parseChordToken(second);
  if (!tail.ok) return tail;
  return {
    ok: true,
    spec: {
      steps: [{ mods: noMods(), key: LEADER_TOKEN }, tail.chord],
    },
  };
}

export function formatMods(mods: KeyMods): string[] {
  const out: string[] = [];
  if (mods.ctrl) out.push("ctrl");
  if (mods.alt) out.push("alt");
  if (mods.shift) out.push("shift");
  return out;
}

export function formatChord(chord: Chord): string {
  return [...formatMods(chord.mods), chord.key].join("+");
}

export function formatSpec(steps: readonly Chord[]): string {
  return steps.map(formatChord).join(" ");
}

export function sameChord(a: Chord, b: Chord): boolean {
  return (
    a.key === b.key &&
    a.mods.ctrl === b.mods.ctrl &&
    a.mods.alt === b.mods.alt &&
    a.mods.shift === b.mods.shift
  );
}

function sameSteps(a: readonly Chord[], b: readonly Chord[]): boolean {
  return a.length === b.length && a.every((chord, i) => sameChord(chord, b[i]!));
}

/** A config entry from `keymap.bindings`. */
export interface KeymapBindingConfig {
  command: string;
  key?: string;
  mode?: string;
  disabled?: boolean;
}

export interface KeymapConfig {
  /** Leader key for chord bindings, e.g. "ctrl+x". */
  leader?: string;
  bindings?: readonly KeymapBindingConfig[];
}

export interface ResolvedBinding {
  command: string;
  mode: InputMode;
  steps: Chord[];
  source: "default" | "config";
}

export interface ResolvedDisabled {
  command: string;
  /** Absent when every mode of the command was disabled. */
  mode?: InputMode;
}

export interface ResolvedKeymap {
  leader: Chord | null;
  bindings: ResolvedBinding[];
  /** Commands the config switched off, kept so a round-trip can replay them. */
  disabled: ResolvedDisabled[];
  /** Entries rejected while resolving, one message per problem. */
  errors: string[];
  /** Entries accepted but superseded, e.g. a key stolen from a default. */
  warnings: string[];
}

export const DEFAULT_KEYMAP: ResolvedKeymap = {
  leader: null,
  bindings: KEYMAP_COMMANDS.flatMap((info) =>
    info.defaults.map((d) => {
      const parsed = parseKeySpec(d.spec);
      return {
        command: info.command,
        mode: d.mode,
        steps: parsed.ok ? parsed.spec.steps : [],
        source: "default" as const,
      };
    }),
  ).filter((b) => b.steps.length > 0),
  disabled: [],
  errors: [],
  warnings: [],
};

function isInputMode(value: unknown): value is InputMode {
  return typeof value === "string" && (INPUT_MODES as readonly string[]).includes(value);
}

function substituteLeader(steps: readonly Chord[], leader: Chord | null): Chord[] | null {
  const first = steps[0]!;
  if (first.key !== LEADER_TOKEN) return [...steps];
  if (leader === null) return null;
  return [leader, ...steps.slice(1)];
}

/**
 * Resolve defaults plus config overrides into the binding table InputBox
 * matches key events against.
 */
export function resolveKeymap(config?: KeymapConfig | null): ResolvedKeymap {
  const errors: string[] = [];
  const warnings: string[] = [];
  const disabled: ResolvedDisabled[] = [];
  let leader: Chord | null = null;

  if (config !== undefined && config !== null) {
    if (typeof config !== "object" || Array.isArray(config)) {
      errors.push("keymap must be an object");
    } else if (config.leader !== undefined) {
      const parsed = parseKeySpec(config.leader);
      if (!parsed.ok) {
        errors.push(`leader: ${parsed.error}`);
      } else if (parsed.spec.steps.length !== 1 || parsed.spec.steps[0]!.key === LEADER_TOKEN) {
        errors.push("leader must be a single key, not a chord");
      } else {
        leader = parsed.spec.steps[0]!;
      }
    }
  }

  const bindings: ResolvedBinding[] = [];
  for (const info of KEYMAP_COMMANDS) {
    for (const d of info.defaults) {
      const parsed = parseKeySpec(d.spec);
      if (!parsed.ok) continue;
      bindings.push({
        command: info.command,
        mode: d.mode,
        steps: parsed.spec.steps,
        source: "default",
      });
    }
  }

  const entries = Array.isArray(config?.bindings) ? config.bindings : [];
  if (config?.bindings !== undefined && !Array.isArray(config.bindings)) {
    errors.push("bindings must be an array");
  }

  entries.forEach((entry, index) => {
    const label = `bindings[${index}]`;
    if (entry === null || typeof entry !== "object") {
      errors.push(`${label}: must be an object`);
      return;
    }
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    const info = COMMANDS.get(command);
    if (info === undefined) {
      errors.push(`${label}: unknown command "${String(entry.command)}"`);
      return;
    }
    if (entry.mode !== undefined && !isInputMode(entry.mode)) {
      errors.push(
        `${label} (${command}): unknown mode "${String(entry.mode)}" (use ${INPUT_MODES.join(", ")})`,
      );
      return;
    }
    const mode = entry.mode as InputMode | undefined;

    if (entry.disabled === true) {
      for (let i = bindings.length - 1; i >= 0; i -= 1) {
        const b = bindings[i]!;
        if (b.command === command && (mode === undefined || b.mode === mode)) {
          bindings.splice(i, 1);
        }
      }
      disabled.push(mode === undefined ? { command } : { command, mode });
      return;
    }
    if (entry.disabled !== undefined && entry.disabled !== false) {
      errors.push(`${label} (${command}): disabled must be true or false`);
      return;
    }
    if (entry.key === undefined) {
      errors.push(`${label} (${command}): needs "key" or "disabled": true`);
      return;
    }
    const parsed = parseKeySpec(entry.key);
    if (!parsed.ok) {
      errors.push(`${label} (${command}): ${parsed.error}`);
      return;
    }
    const steps = substituteLeader(parsed.spec.steps, leader);
    if (steps === null) {
      errors.push(
        `${label} (${command}): "${formatSpec(parsed.spec.steps)}" needs keymap.leader`,
      );
      return;
    }

    // A replacement removes the command's built-in or earlier bindings for
    // the affected mode, so the same command never answers two keys.
    const modes: InputMode[] = mode === undefined ? [...INPUT_MODES] : [mode];
    for (let i = bindings.length - 1; i >= 0; i -= 1) {
      const b = bindings[i]!;
      if (b.command === command && modes.includes(b.mode)) bindings.splice(i, 1);
    }
    // A global binding answers in every mode, so it takes the key from a
    // mode-specific binding too; otherwise the more specific one would keep
    // winning and the new binding would never fire.
    const steals = mode === undefined || mode === "global";
    for (let i = bindings.length - 1; i >= 0; i -= 1) {
      const b = bindings[i]!;
      if (!sameSteps(b.steps, steps)) continue;
      if (b.mode !== (mode ?? "global") && !steals && b.mode !== "global") continue;
      warnings.push(
        `${label}: ${formatSpec(steps)} was bound to ${b.command} in ${b.mode}; now ${command}`,
      );
      bindings.splice(i, 1);
    }
    bindings.push({ command, mode: mode ?? "global", steps, source: "config" });
  });

  // A single-key binding hides any chord that starts with it.
  for (const short of bindings) {
    if (short.steps.length !== 1) continue;
    for (const long of bindings) {
      if (long.steps.length !== 2 || !sameChord(short.steps[0]!, long.steps[0]!)) continue;
      if (short.mode !== long.mode && short.mode !== "global") continue;
      warnings.push(
        `${formatChord(short.steps[0]!)} is bound to ${short.command} and also starts the chord for ${long.command} (${long.mode}); the single key wins`,
      );
    }
  }

  return { leader, bindings, disabled, errors, warnings };
}

/**
 * Canonical config for a resolved keymap: config overrides only, in the
 * order they were resolved, so `resolveKeymap(exportKeymap(x))` reproduces
 * `x`. Defaults are omitted because they are implied.
 */
export function exportKeymap(keymap: ResolvedKeymap): KeymapConfig {
  const out: KeymapConfig = {};
  if (keymap.leader !== null) out.leader = formatChord(keymap.leader);
  // Disables first: they clear a command's built-ins before the key entries
  // below add the replacement keys back.
  const disabled: KeymapBindingConfig[] = keymap.disabled.map((d) =>
    d.mode === undefined
      ? { command: d.command, disabled: true }
      : { command: d.command, mode: d.mode, disabled: true },
  );
  const keys: KeymapBindingConfig[] = keymap.bindings
    .filter((b) => b.source === "config")
    .map((b) => ({
      command: b.command,
      key: formatSpec(b.steps),
      mode: b.mode,
    }));
  out.bindings = [...disabled, ...keys];
  return out;
}

export interface KeyEventLike {
  input?: string;
  key?:
    | {
        ctrl?: boolean;
        meta?: boolean;
        shift?: boolean;
        return?: boolean;
        escape?: boolean;
        tab?: boolean;
        backspace?: boolean;
        delete?: boolean;
        upArrow?: boolean;
        downArrow?: boolean;
        leftArrow?: boolean;
        rightArrow?: boolean;
        pageUp?: boolean;
        pageDown?: boolean;
        home?: boolean;
        end?: boolean;
      }
    | undefined;
}

const EVENT_KEYS: ReadonlyArray<[keyof NonNullable<KeyEventLike["key"]>, string]> = [
  ["return", "enter"],
  ["escape", "escape"],
  ["tab", "tab"],
  ["backspace", "backspace"],
  ["delete", "delete"],
  ["upArrow", "up"],
  ["downArrow", "down"],
  ["leftArrow", "left"],
  ["rightArrow", "right"],
  ["home", "home"],
  ["end", "end"],
  ["pageUp", "pageup"],
  ["pageDown", "pagedown"],
];

/**
 * Canonical chord for an Ink key event, or null for a multi-character burst
 * (a paste, which never triggers a binding).
 */
export function chordFromEvent(event: KeyEventLike): Chord | null {
  const key = event.key ?? {};
  const mods: KeyMods = {
    ctrl: key.ctrl === true,
    alt: key.meta === true,
    shift: key.shift === true,
  };
  for (const [flag, name] of EVENT_KEYS) {
    if (key[flag] === true) return { mods, key: name };
  }
  const input = event.input ?? "";
  if ([...input].length !== 1) return null;
  return { mods, key: input === " " ? "space" : input.toLowerCase() };
}

export interface DispatchResult {
  /** Command to run, or null when nothing was bound. */
  command: string | null;
  /** True when the key was bound (or starts a chord): do not treat it as text. */
  consumed: boolean;
  /** True when a leader chord is half-entered. */
  pending: boolean;
}

/**
 * Matches key events against a resolved keymap, holding the leader chord
 * state between events.
 */
export class KeymapEngine {
  private pendingSteps: Chord[] | null = null;

  constructor(private keymap: ResolvedKeymap = DEFAULT_KEYMAP) {}

  setKeymap(keymap: ResolvedKeymap): void {
    this.keymap = keymap;
    this.pendingSteps = null;
  }

  get pending(): readonly Chord[] | null {
    return this.pendingSteps;
  }

  reset(): void {
    this.pendingSteps = null;
  }

  private find(
    steps: readonly Chord[],
    modes: readonly InputMode[],
  ): ResolvedBinding | null {
    for (const mode of modes) {
      const hit = this.keymap.bindings.find(
        (b) => b.mode === mode && sameSteps(b.steps, steps),
      );
      if (hit !== undefined) return hit;
    }
    return null;
  }

  private startsChord(chord: Chord, modes: readonly InputMode[]): boolean {
    return this.keymap.bindings.some(
      (b) =>
        b.steps.length === 2 &&
        sameChord(b.steps[0]!, chord) &&
        modes.includes(b.mode),
    );
  }

  /**
   * `modes` is ordered most specific first — InputBox passes `busy` before
   * `insert` while a turn streams, so Up edits the queue and still reaches
   * the model picker on Ctrl+M.
   */
  press(event: KeyEventLike, modes: InputMode | readonly InputMode[]): DispatchResult {
    const order = typeof modes === "string" ? [modes] : modes;
    const chord = chordFromEvent(event);
    if (chord === null) {
      this.pendingSteps = null;
      return { command: null, consumed: false, pending: false };
    }
    if (this.pendingSteps !== null) {
      const steps = [...this.pendingSteps, chord];
      this.pendingSteps = null;
      const hit = this.find(steps, order);
      if (hit !== null) return { command: hit.command, consumed: true, pending: false };
    }
    const single = this.find([chord], order);
    if (single !== null) return { command: single.command, consumed: true, pending: false };
    if (this.startsChord(chord, order)) {
      this.pendingSteps = [chord];
      return { command: null, consumed: true, pending: true };
    }
    return { command: null, consumed: false, pending: false };
  }
}
