/**
 * Pure reducer for vim-style editing applied to the prompt buffer.
 *
 * Opt-in: nothing here runs unless the composer is configured with
 * `vimMode: true` (src/cli/config.ts, wired through App.tsx). The default
 * experience is unchanged — a vim keymap is a preference, not a default.
 *
 * Keeping the state machine side-effect-free lets InputBox call it from its
 * `useInput` handler with no React hooks or I/O. The buffer is a string;
 * cursor is a character offset in `[0, value.length]`; undo history is a
 * bounded stack of prior buffer values.
 *
 * Modes:
 *   INSERT   ordinary typing; Esc returns to NORMAL
 *   NORMAL   motions and operators; i/a/o enter INSERT, v enters VISUAL
 *   VISUAL   a selection from `anchor` to `cursor`; d/x delete, y yank,
 *            Esc returns to NORMAL (handled by the caller)
 *
 * The reducer keeps a pending prefix so multi-key motions (`dd`, `dw`, `yy`)
 * work across two keystrokes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

const graphemeSeg = new Intl.Segmenter("en", { granularity: "grapheme" });

function graphemePrev(value: string, cursor: number): number {
  if (cursor <= 0) return 0;
  let prev = 0;
  for (const s of graphemeSeg.segment(value)) {
    if (s.index >= cursor) break;
    prev = s.index;
  }
  return prev;
}

function graphemeNext(value: string, cursor: number): number {
  if (cursor >= value.length) return value.length;
  for (const s of graphemeSeg.segment(value)) {
    if (s.index > cursor) return s.index;
  }
  return value.length;
}

function deleteGraphemeAt(value: string, cursor: number): string {
  if (cursor >= value.length) return value;
  for (const s of graphemeSeg.segment(value)) {
    if (s.index === cursor) {
      return value.slice(0, cursor) + value.slice(cursor + s.segment.length);
    }
    if (s.index > cursor) {
      return value.slice(0, s.index) + value.slice(s.index + s.segment.length);
    }
  }
  return value;
}

export type VimMode = "INSERT" | "NORMAL" | "VISUAL";

export interface VimState {
  mode: VimMode;
  cursor: number;
  pending: string;
  register: string;
  /** Selection anchor in VISUAL mode; ignored otherwise. */
  anchor: number;
  /** Bounded undo stack of prior buffer values (most recent last). */
  history: string[];
}

/** Maximum number of undo steps retained. */
export const VIM_UNDO_LIMIT = 100;

export function createVimState(): VimState {
  return {
    mode: "INSERT",
    cursor: 0,
    pending: "",
    register: "",
    anchor: 0,
    history: [],
  };
}

/**
 * The documented key table. Kept as data (not prose) so the help overlay and
 * tests can render the same source of truth an operator reads.
 */
export const VIM_KEY_TABLE: ReadonlyArray<{ keys: string; mode: VimMode; action: string }> = [
  { keys: "Esc", mode: "INSERT", action: "enter NORMAL mode" },
  { keys: "i", mode: "NORMAL", action: "enter INSERT at cursor" },
  { keys: "a", mode: "NORMAL", action: "enter INSERT after cursor" },
  { keys: "o", mode: "NORMAL", action: "open a new line below and insert" },
  { keys: "h / l", mode: "NORMAL", action: "move one character left / right" },
  { keys: "j / k", mode: "NORMAL", action: "line down / up (single-line: no-op)" },
  { keys: "w / b / e", mode: "NORMAL", action: "next word / previous word / end of word" },
  { keys: "0 / $", mode: "NORMAL", action: "jump to start / end" },
  { keys: "x", mode: "NORMAL", action: "delete character under cursor" },
  { keys: "dd", mode: "NORMAL", action: "delete the line" },
  { keys: "dw", mode: "NORMAL", action: "delete to the next word" },
  { keys: "yy", mode: "NORMAL", action: "yank the line into the register" },
  { keys: "p", mode: "NORMAL", action: "paste the register at the cursor" },
  { keys: "u", mode: "NORMAL", action: "undo the last buffer change" },
  { keys: "v", mode: "NORMAL", action: "enter VISUAL mode at the cursor" },
  { keys: "d / x / y", mode: "VISUAL", action: "delete / delete / yank the selection" },
];

export interface VimApplyResult {
  value: string;
  state: VimState;
  handled: boolean;
  exitRequested?: boolean;
}

function nextWord(value: string, from: number): number {
  let i = from;
  // Skip the current word.
  while (i < value.length && /\S/.test(value[i] ?? "")) i += 1;
  // Skip whitespace to the next word.
  while (i < value.length && /\s/.test(value[i] ?? "")) i += 1;
  return i;
}

function prevWord(value: string, from: number): number {
  let i = Math.max(0, from - 1);
  while (i > 0 && /\s/.test(value[i] ?? "")) i -= 1;
  while (i > 0 && /\S/.test(value[i - 1] ?? "")) i -= 1;
  return i;
}

/** End of the current/next word (vim `e`): last character index of the word. */
function endWord(value: string, from: number): number {
  let i = from;
  // If on whitespace, advance to the next word first.
  while (i < value.length && /\s/.test(value[i] ?? "")) i += 1;
  // Walk to the last non-space character of this word.
  while (i + 1 < value.length && /\S/.test(value[i + 1] ?? "")) i += 1;
  if (i >= value.length) return Math.max(0, value.length - 1);
  return i;
}

/** Push a value onto a bounded undo stack (most recent last). */
function pushHistory(history: string[], value: string): string[] {
  const next = [...history, value];
  return next.length > VIM_UNDO_LIMIT ? next.slice(next.length - VIM_UNDO_LIMIT) : next;
}

function selectionRange(state: VimState): { start: number; end: number } {
  const a = Math.min(state.anchor, state.cursor);
  const b = Math.max(state.anchor, state.cursor);
  // VISUAL is inclusive of the character under the cursor.
  return { start: a, end: Math.min(b + 1, Number.MAX_SAFE_INTEGER) };
}

/**
 * Apply a single keystroke. Returns the new value + state.
 *
 * `handled=false` means NORMAL/VISUAL mode did not consume the key, so the
 * caller may fall through. Undo-able buffer changes push the previous value
 * onto `state.history` before mutating.
 */
export function applyVimKey(
  value: string,
  state: VimState,
  ch: string,
): VimApplyResult {
  const pending = state.pending;
  const clearPending: VimState = { ...state, pending: "" };

  // ── Multi-key operator prefixes resolve first. ──────────────────────────
  if (pending === "d") {
    if (ch === "d") {
      return {
        value: "",
        state: {
          ...clearPending,
          cursor: 0,
          register: value,
          history: pushHistory(state.history, value),
        },
        handled: true,
      };
    }
    if (ch === "w") {
      const to = nextWord(value, state.cursor);
      return {
        value: value.slice(0, state.cursor) + value.slice(to),
        state: {
          ...clearPending,
          register: value.slice(state.cursor, to),
          history: pushHistory(state.history, value),
        },
        handled: true,
      };
    }
    // Unknown d-prefix → abort.
    return { value, state: clearPending, handled: true };
  }
  if (pending === "y") {
    if (ch === "y") {
      return {
        value,
        state: { ...clearPending, register: value },
        handled: true,
      };
    }
    return { value, state: clearPending, handled: true };
  }
  if (pending === ":") {
    if (ch === "q") {
      return { value, state: clearPending, handled: true, exitRequested: true };
    }
    return { value, state: clearPending, handled: true };
  }

  // ── VISUAL mode: d/x/y act on the selection; motions extend it. ─────────
  if (state.mode === "VISUAL") {
    const { start, end } = selectionRange(state);
    const clampEnd = Math.min(end, value.length);
    switch (ch) {
      case "d":
      case "x": {
        const selected = value.slice(start, clampEnd);
        const nv = value.slice(0, start) + value.slice(clampEnd);
        return {
          value: nv,
          state: {
            ...clearPending,
            mode: "NORMAL",
            cursor: Math.min(start, nv.length),
            register: selected,
            anchor: 0,
            history: pushHistory(state.history, value),
          },
          handled: true,
        };
      }
      case "y": {
        return {
          value,
          state: {
            ...clearPending,
            mode: "NORMAL",
            cursor: Math.min(start, value.length),
            register: value.slice(start, clampEnd),
            anchor: 0,
          },
          handled: true,
        };
      }
      case "h":
        return {
          value,
          state: { ...clearPending, cursor: graphemePrev(value, state.cursor) },
          handled: true,
        };
      case "l":
        return {
          value,
          state: { ...clearPending, cursor: graphemeNext(value, state.cursor) },
          handled: true,
        };
      case "w":
        return {
          value,
          state: { ...clearPending, cursor: nextWord(value, state.cursor) },
          handled: true,
        };
      case "b":
        return {
          value,
          state: { ...clearPending, cursor: prevWord(value, state.cursor) },
          handled: true,
        };
      case "e":
        return {
          value,
          state: { ...clearPending, cursor: endWord(value, state.cursor) },
          handled: true,
        };
      case "0":
        return { value, state: { ...clearPending, cursor: 0 }, handled: true };
      case "$":
        return {
          value,
          state: { ...clearPending, cursor: value.length },
          handled: true,
        };
      default:
        return { value, state: clearPending, handled: false };
    }
  }

  // ── NORMAL mode keymap. ─────────────────────────────────────────────────
  switch (ch) {
    case "h":
      return {
        value,
        state: { ...clearPending, cursor: graphemePrev(value, state.cursor) },
        handled: true,
      };
    case "l":
      return {
        value,
        state: { ...clearPending, cursor: graphemeNext(value, state.cursor) },
        handled: true,
      };
    case "j":
    case "k":
      // Single-line buffer: no-op but still consumed.
      return { value, state: clearPending, handled: true };
    case "0":
      return { value, state: { ...clearPending, cursor: 0 }, handled: true };
    case "$":
      return {
        value,
        state: { ...clearPending, cursor: value.length },
        handled: true,
      };
    case "w":
      return {
        value,
        state: { ...clearPending, cursor: nextWord(value, state.cursor) },
        handled: true,
      };
    case "b":
      return {
        value,
        state: { ...clearPending, cursor: prevWord(value, state.cursor) },
        handled: true,
      };
    case "e":
      return {
        value,
        state: { ...clearPending, cursor: endWord(value, state.cursor) },
        handled: true,
      };
    case "x": {
      if (state.cursor >= value.length)
        return { value, state: clearPending, handled: true };
      const nv = deleteGraphemeAt(value, state.cursor);
      return {
        value: nv,
        state: {
          ...clearPending,
          cursor: Math.min(state.cursor, nv.length),
          history: pushHistory(state.history, value),
        },
        handled: true,
      };
    }
    case "p": {
      if (state.register === "")
        return { value, state: clearPending, handled: true };
      const nv =
        value.slice(0, state.cursor) +
        state.register +
        value.slice(state.cursor);
      return {
        value: nv,
        state: {
          ...clearPending,
          cursor: state.cursor + state.register.length,
          history: pushHistory(state.history, value),
        },
        handled: true,
      };
    }
    case "d":
    case "y":
    case ":":
      return { value, state: { ...state, pending: ch }, handled: true };
    case "i":
      return {
        value,
        state: { ...clearPending, mode: "INSERT" },
        handled: true,
      };
    case "a":
      // Insert after the character under the cursor (append).
      return {
        value,
        state: {
          ...clearPending,
          mode: "INSERT",
          cursor:
            state.cursor >= value.length
              ? value.length
              : graphemeNext(value, state.cursor),
        },
        handled: true,
      };
    case "o": {
      // Open a new line below and insert: append a newline at the buffer end.
      const nv = value.endsWith("\n") ? `${value}\n` : `${value}\n`;
      return {
        value: nv,
        state: {
          ...clearPending,
          mode: "INSERT",
          cursor: nv.length,
          history: pushHistory(state.history, value),
        },
        handled: true,
      };
    }
    case "u": {
      if (state.history.length === 0)
        return { value, state: clearPending, handled: true };
      const prev = state.history[state.history.length - 1] ?? value;
      return {
        value: prev,
        state: {
          ...clearPending,
          cursor: Math.min(state.cursor, prev.length),
          history: state.history.slice(0, -1),
        },
        handled: true,
      };
    }
    case "v":
      return {
        value,
        state: {
          ...clearPending,
          mode: "VISUAL",
          anchor: state.cursor,
        },
        handled: true,
      };
    case "/":
      // Search stub — consume so it doesn't fall through to text input.
      return { value, state: clearPending, handled: true };
    default:
      return { value, state: clearPending, handled: false };
  }
}
