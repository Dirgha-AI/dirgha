/**
 * Configurable TUI keymap with leader-key chords.
 *
 * The binding model is intentionally small and pure so it can be tested
 * without mounting Ink:
 *
 *   - `key` is either a single key ("ctrl+e", "enter", "up") or a
 *     space-separated chord ("leader n", "leader+u"). The `leader` token
 *     resolves to the configured leader key.
 *   - `mode` scopes a binding to a prompt mode ("insert", "normal",
 *     "busy", "overlay") or "global" (default). Mode-specific bindings
 *     take precedence over global ones for the same chord.
 *   - `event` is "press" (default) or "release".
 *   - `preventDefault` (default true) stops the key from reaching the
 *     widget's built-in handling.
 *   - `fallthrough` (default false) lets the event continue to lower
 *     layers even when the binding fires.
 *   - `disabled: true` removes the command's bindings (including defaults).
 *
 * Configuration lives under the top-level `keymap` field in config.json:
 *   { "keymap": { "leader": "ctrl+x", "bindings": [ ... ] } }
 */

export type InputMode = "global" | "insert" | "normal" | "busy" | "overlay";
export type KeyEventKind = "press" | "release";

export const INPUT_MODES: readonly InputMode[] = [
  "global",
  "insert",
  "normal",
  "busy",
  "overlay",
];

export interface KeyBinding {
  /** Stable command identifier (e.g. "prompt.editor"). */
  command: string;
  /** Single key or chord, e.g. "ctrl+g", "leader n", ["leader", "u"]. */
  key: string | readonly string[];
  /** Scope; defaults to "global". */
  mode?: InputMode;
  /** Default true: consume the key before widget defaults. */
  preventDefault?: boolean;
  /** Default false: let the event fall through after the command fires. */
  fallthrough?: boolean;
  /** Default "press". */
  event?: KeyEventKind;
  /** True disables this command (removes its defaults too). */
  disabled?: boolean;
}

export interface KeymapConfig {
  /** Leader key; defaults to ctrl+x. Must be a single key (no chords). */
  leader?: string;
  /** User bindings. Entries replace defaults for the same command. */
  bindings?: KeyBinding[];
}

export interface ResolvedKeyBinding {
  command: string;
  /** Canonical expanded chord, e.g. "ctrl+x n". */
  chord: string;
  /** Expanded key sequence tokens, e.g. ["ctrl+x", "n"]. */
  sequence: string[];
  key: string;
  mode: InputMode;
  preventDefault: boolean;
  fallthrough: boolean;
  event: KeyEventKind;
}

export interface ResolvedKeymap {
  leader: string;
  bindings: ResolvedKeyBinding[];
}

export interface KeyEvent {
  key: string;
  mode?: InputMode;
  event?: KeyEventKind;
}

export interface KeymapMatch {
  binding: ResolvedKeyBinding | null;
  command: string | null;
  /** True when the event should be consumed (preventDefault && !fallthrough). */
  handled: boolean;
  preventDefault: boolean;
  /** True when a chord prefix is pending (e.g. leader was pressed). */
  pending: boolean;
  pendingKeys: string[];
}

export interface KeymapConflict {
  chord: string;
  mode: InputMode;
  event: KeyEventKind;
  commands: string[];
  reason: "duplicate" | "mode-overlap";
}

export const DEFAULT_LEADER_KEY = "ctrl+x";

export const DEFAULT_KEY_BINDINGS: readonly KeyBinding[] = [
  { command: "prompt.editor", key: "ctrl+g", mode: "insert" },
  { command: "prompt.paste.toggle", key: "ctrl+e", mode: "insert" },
  { command: "prompt.clear", key: "ctrl+c", mode: "insert" },
  { command: "prompt.submit", key: "enter", mode: "insert" },
  { command: "prompt.newline", key: "shift+enter", mode: "insert" },
  { command: "prompt.history.prev", key: "up", mode: "insert" },
  { command: "prompt.history.next", key: "down", mode: "insert" },
  { command: "prompt.queue.followup", key: "enter", mode: "busy" },
  { command: "prompt.queue.steer", key: "alt+enter", mode: "busy" },
  { command: "prompt.queue.recall", key: "alt+up", mode: "busy" },
  { command: "prompt.queue.recall", key: "leader u", mode: "busy" },
  { command: "prompt.queue.remove", key: "alt+backspace", mode: "busy" },
  { command: "overlay.models", key: "ctrl+m" },
  { command: "overlay.help", key: "ctrl+h" },
  { command: "app.quit", key: "leader q" },
];

const KEY_ALIASES: Record<string, string> = {
  return: "enter",
  enter: "enter",
  esc: "esc",
  escape: "esc",
  tab: "tab",
  space: "space",
  backspace: "backspace",
  bs: "backspace",
  delete: "delete",
  del: "delete",
  insert: "insert",
  ins: "insert",
  up: "up",
  uparrow: "up",
  arrowup: "up",
  down: "down",
  downarrow: "down",
  arrowdown: "down",
  left: "left",
  leftarrow: "left",
  arrowleft: "left",
  right: "right",
  rightarrow: "right",
  arrowright: "right",
  home: "home",
  end: "end",
  pageup: "pageup",
  pgup: "pageup",
  pagedown: "pagedown",
  pgdn: "pagedown",
};

const MODIFIER_ALIASES: Record<string, string> = {
  ctrl: "ctrl",
  control: "ctrl",
  ctl: "ctrl",
  alt: "alt",
  option: "alt",
  opt: "alt",
  meta: "alt",
  shift: "shift",
};

const MODIFIER_ORDER = ["ctrl", "alt", "shift"] as const;

function normalizeBase(raw: string): string {
  if (raw === "\r" || raw === "\n") return "enter";
  if (raw === "\t") return "tab";
  if (raw === " ") return "space";
  if (raw === "\x1b") return "esc";
  if (raw === "\x7f") return "backspace";
  const lower = raw.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower;
  if (lower.length === 1) return lower;
  return lower;
}

/** Canonicalise a single key (no chords), e.g. "Ctrl+E" -> "ctrl+e". */
export function normalizeKey(raw: string): string {
  if (raw === "\r" || raw === "\n") return "enter";
  if (raw === "\t") return "tab";
  if (raw === " ") return "space";
  if (raw === "\x1b") return "esc";
  if (raw === "\x7f") return "backspace";
  const trimmed = raw.trim();
  if (trimmed === "") throw new Error("key must not be empty");
  if (trimmed === "+") return "plus";
  const parts = trimmed.split("+").map((p) => p.trim());
  if (parts.some((p) => p === "")) {
    throw new Error(`invalid key "${raw}"`);
  }
  const base = parts.pop() as string;
  const mods = new Set<string>();
  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()];
    if (!mod) throw new Error(`unknown modifier "${part}" in key "${raw}"`);
    mods.add(mod);
  }
  const ordered = MODIFIER_ORDER.filter((m) => mods.has(m));
  const baseKey = normalizeBase(base);
  return [...ordered, baseKey].join("+");
}

/**
 * Parse a binding key spec into an expanded sequence of canonical keys.
 * `leader` is expanded into the configured leader key.
 */
export function parseKeyChord(
  spec: string | readonly string[],
  leader: string = DEFAULT_LEADER_KEY,
): string[] {
  const normalizedLeader = normalizeKey(leader);
  if (normalizedLeader.includes(" ")) {
    throw new Error("leader must be a single key");
  }
  let tokens: string[];
  if (Array.isArray(spec)) {
    tokens = spec.flatMap((s) => tokenizeChordToken(String(s)));
  } else {
    const text = String(spec).trim();
    if (text === "") throw new Error("key binding must not be empty");
    tokens = text.includes(" ") || text.includes("\t")
      ? text.split(/\s+/).filter(Boolean).flatMap(tokenizeChordToken)
      : tokenizeChordToken(text);
  }
  if (tokens.length === 0) throw new Error("key binding must not be empty");
  return tokens.map((token) => {
    if (token === "leader") return normalizedLeader;
    return normalizeKey(token);
  });
}

function tokenizeChordToken(token: string): string[] {
  if (token === "leader") return ["leader"];
  if (token.toLowerCase().startsWith("leader+")) {
    const rest = token.slice("leader+".length);
    if (!rest) throw new Error(`invalid leader chord "${token}"`);
    return ["leader", rest];
  }
  return [token];
}

function sequenceEquals(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sequenceStartsWith(
  seq: readonly string[],
  prefix: readonly string[],
): boolean {
  if (seq.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (seq[i] !== prefix[i]) return false;
  }
  return true;
}

function normalizeMode(mode: InputMode | undefined): InputMode {
  if (mode === undefined) return "global";
  if (!INPUT_MODES.includes(mode)) {
    throw new Error(`unknown keymap mode "${String(mode)}"`);
  }
  return mode;
}

function normalizeEvent(event: KeyEventKind | undefined): KeyEventKind {
  if (event === undefined) return "press";
  if (event !== "press" && event !== "release") {
    throw new Error(`unknown keymap event "${String(event)}"`);
  }
  return event;
}

function resolveBinding(
  binding: KeyBinding,
  leader: string,
): ResolvedKeyBinding {
  const sequence = parseKeyChord(binding.key, leader);
  return {
    command: binding.command,
    key: sequence.join(" "),
    chord: sequence.join(" "),
    sequence,
    mode: normalizeMode(binding.mode),
    preventDefault: binding.preventDefault !== false,
    fallthrough: binding.fallthrough === true,
    event: normalizeEvent(binding.event),
  };
}

/**
 * Merge user bindings over defaults and expand the leader key.
 * A user entry for a command replaces that command's defaults; multiple
 * entries for the same command are all kept. `disabled: true` removes the
 * command entirely (including defaults).
 */
export function resolveKeymap(config?: KeymapConfig): ResolvedKeymap {
  let leader = DEFAULT_LEADER_KEY;
  if (config?.leader !== undefined) {
    try {
      const candidate = normalizeKey(config.leader);
      if (!candidate.includes(" ")) leader = candidate;
    } catch {
      leader = DEFAULT_LEADER_KEY;
    }
  }

  const resolved: ResolvedKeyBinding[] = [];
  const overridden = new Set<string>();

  const userBindings = Array.isArray(config?.bindings)
    ? config.bindings
    : [];

  for (const binding of userBindings) {
    if (!binding || typeof binding.command !== "string" || !binding.command) {
      continue;
    }
    if (binding.disabled === true) {
      overridden.add(binding.command);
      for (let i = resolved.length - 1; i >= 0; i -= 1) {
        if (resolved[i]?.command === binding.command) resolved.splice(i, 1);
      }
      continue;
    }
    if (!overridden.has(binding.command)) {
      overridden.add(binding.command);
      for (let i = resolved.length - 1; i >= 0; i -= 1) {
        if (resolved[i]?.command === binding.command) resolved.splice(i, 1);
      }
    }
    try {
      resolved.push(resolveBinding(binding, leader));
    } catch {
      // Invalid user bindings are ignored rather than crashing the TUI;
      // validateKeymap reports them separately when asked.
    }
  }

  // Seed defaults for commands the user did not override.
  const out: ResolvedKeyBinding[] = [];
  for (const binding of DEFAULT_KEY_BINDINGS) {
    if (overridden.has(binding.command)) continue;
    out.push(resolveBinding(binding, leader));
  }
  // User bindings go first so mode-specific overrides win ties.
  return { leader, bindings: [...resolved, ...out] };
}

/** Canonical config representation suitable for saving + reloading. */
export function exportKeymapConfig(resolved: ResolvedKeymap): KeymapConfig {
  return {
    leader: resolved.leader,
    bindings: resolved.bindings.map((b) => ({
      command: b.command,
      key: b.chord,
      mode: b.mode,
      preventDefault: b.preventDefault,
      fallthrough: b.fallthrough,
      event: b.event,
    })),
  };
}

/**
 * Detect duplicate chords and global/mode overlaps in a binding list.
 * Disabled entries and malformed keys are skipped.
 */
export function detectKeymapConflicts(
  bindings: readonly KeyBinding[],
  leader: string = DEFAULT_LEADER_KEY,
): KeymapConflict[] {
  const normalized: ResolvedKeyBinding[] = [];
  for (const b of bindings) {
    if (!b || b.disabled === true) continue;
    try {
      normalized.push(resolveBinding(b, leader));
    } catch {
      continue;
    }
  }

  const conflicts: KeymapConflict[] = [];
  const byKey = new Map<string, ResolvedKeyBinding[]>();
  for (const b of normalized) {
    const id = `${b.mode}\u0000${b.event}\u0000${b.chord}`;
    const list = byKey.get(id);
    if (list) list.push(b);
    else byKey.set(id, [b]);
  }
  for (const group of byKey.values()) {
    if (group.length > 1) {
      const first = group[0] as ResolvedKeyBinding;
      conflicts.push({
        chord: first.chord,
        mode: first.mode,
        event: first.event,
        commands: [...new Set(group.map((b) => b.command))],
        reason: "duplicate",
      });
    }
  }

  // Global + mode-specific bindings on the same chord/event overlap. If
  // they all belong to the same command we treat it as an intentional
  // alias/override and do not report a conflict.
  const byChord = new Map<string, ResolvedKeyBinding[]>();
  for (const b of normalized) {
    const id = `${b.event}\u0000${b.chord}`;
    const list = byChord.get(id);
    if (list) list.push(b);
    else byChord.set(id, [b]);
  }
  for (const group of byChord.values()) {
    const modes = new Set(group.map((b) => b.mode));
    if (!modes.has("global") || modes.size < 2) continue;
    const commands = [...new Set(group.map((b) => b.command))];
    if (commands.length <= 1) continue;
    const first = group[0] as ResolvedKeyBinding;
    conflicts.push({
      chord: first.chord,
      mode: "global",
      event: first.event,
      commands,
      reason: "mode-overlap",
    });
  }
  return conflicts;
}

export interface KeymapValidation {
  keymap: ResolvedKeymap;
  conflicts: KeymapConflict[];
  ok: boolean;
}

/** Resolve a config and report any conflicts (used by config validation). */
export function validateKeymap(config?: KeymapConfig): KeymapValidation {
  const keymap = resolveKeymap(config);
  const conflicts = detectKeymapConflicts(keymap.bindings, keymap.leader);
  return { keymap, conflicts, ok: conflicts.length === 0 };
}

export interface KeymapMatcherOptions {
  chordTimeoutMs?: number;
  now?: () => number;
}

/**
 * Stateful chord matcher. Feed one key event at a time; returns the
 * matched binding (if any) and whether the key is consumed.
 */
export class KeymapMatcher {
  private readonly keymap: ResolvedKeymap;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private pending: string[] = [];
  private lastAt = 0;

  constructor(keymap: ResolvedKeymap, opts: KeymapMatcherOptions = {}) {
    this.keymap = keymap;
    this.timeoutMs = opts.chordTimeoutMs ?? 1000;
    this.now = opts.now ?? (() => Date.now());
  }

  reset(): void {
    this.pending = [];
    this.lastAt = 0;
  }

  get pendingKeys(): string[] {
    return [...this.pending];
  }

  feed(event: KeyEvent): KeymapMatch {
    const now = this.now();
    if (this.pending.length > 0 && now - this.lastAt > this.timeoutMs) {
      this.pending = [];
    }
    const mode = event.mode ?? "global";
    const kind = event.event ?? "press";
    let key: string;
    try {
      key = normalizeKey(event.key);
    } catch {
      this.pending = [];
      return noMatch();
    }

    const bindings = this.keymap.bindings.filter(
      (b) =>
        (b.mode === "global" || b.mode === mode) && b.event === kind,
    );

    const candidate = [...this.pending, key];
    const exact = this.pick(bindings, candidate, mode);
    if (exact) {
      this.pending = [];
      this.lastAt = 0;
      return matchResult(exact);
    }

    if (this.hasPrefix(bindings, candidate)) {
      this.pending = candidate;
      this.lastAt = now;
      return {
        binding: null,
        command: null,
        handled: true,
        preventDefault: true,
        pending: true,
        pendingKeys: [...this.pending],
      };
    }

    // Failed chord: reset and try the current key on its own so the next
    // keystroke is not swallowed.
    if (this.pending.length > 0) {
      this.pending = [];
      const soloExact = this.pick(bindings, [key], mode);
      if (soloExact) {
        this.lastAt = 0;
        return matchResult(soloExact);
      }
      if (this.hasPrefix(bindings, [key])) {
        this.pending = [key];
        this.lastAt = now;
        return {
          binding: null,
          command: null,
          handled: true,
          preventDefault: true,
          pending: true,
          pendingKeys: [...this.pending],
        };
      }
    }

    return noMatch();
  }

  private pick(
    bindings: readonly ResolvedKeyBinding[],
    sequence: readonly string[],
    mode: InputMode,
  ): ResolvedKeyBinding | null {
    const matches = bindings.filter((b) =>
      sequenceEquals(b.sequence, sequence),
    );
    if (matches.length === 0) return null;
    if (mode !== "global") {
      const specific = matches.find((b) => b.mode === mode);
      if (specific) return specific;
    }
    return matches[0] ?? null;
  }

  private hasPrefix(
    bindings: readonly ResolvedKeyBinding[],
    sequence: readonly string[],
  ): boolean {
    return bindings.some(
      (b) =>
        b.sequence.length > sequence.length &&
        sequenceStartsWith(b.sequence, sequence),
    );
  }
}

function noMatch(): KeymapMatch {
  return {
    binding: null,
    command: null,
    handled: false,
    preventDefault: false,
    pending: false,
    pendingKeys: [],
  };
}

function matchResult(binding: ResolvedKeyBinding): KeymapMatch {
  return {
    binding,
    command: binding.command,
    handled: binding.preventDefault && !binding.fallthrough,
    preventDefault: binding.preventDefault,
    pending: false,
    pendingKeys: [],
  };
}

export interface InkKeyLike {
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

/** Convert Ink's `(input, key)` pair into a canonical key token. */
export function inkKeyToEventName(input: string, key: InkKeyLike): string {
  let base: string | null = null;
  if (key.return) base = "enter";
  else if (key.escape) base = "esc";
  else if (key.tab) base = "tab";
  else if (key.backspace) base = "backspace";
  else if (key.delete) base = "delete";
  else if (key.upArrow) base = "up";
  else if (key.downArrow) base = "down";
  else if (key.leftArrow) base = "left";
  else if (key.rightArrow) base = "right";
  else if (key.pageUp) base = "pageup";
  else if (key.pageDown) base = "pagedown";
  else if (key.home) base = "home";
  else if (key.end) base = "end";
  else if (input === "\r" || input === "\n") base = "enter";
  else if (input === "\t") base = "tab";
  else if (input === "\x1b") base = "esc";
  else if (input === "\x7f") base = "backspace";
  else if (input === " ") base = "space";
  else if (input.length > 0) base = input.toLowerCase();
  if (!base) return "";
  const mods: string[] = [];
  if (key.ctrl) mods.push("ctrl");
  if (key.meta) mods.push("alt");
  if (key.shift) mods.push("shift");
  return [...mods, base].join("+");
}
