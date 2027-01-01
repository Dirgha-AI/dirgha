/**
 * Bottom-anchored prompt input.
 *
 * Uses `ink-text-input` for the editable field. Ctrl+C is handled here
 * (two presses within 1.5s exits) rather than relying on Ink's default
 * SIGINT so App can own the exit policy. Enter triggers onSubmit with
 * the trimmed value and clears the buffer.
 *
 * Extensions layered on top of the plain field (all feature-flagged and
 * callback-driven so App stays in charge):
 *   - Vim mode (Esc → NORMAL, `i` → INSERT) when `vimMode` is true.
 *   - Paste-collapse: large single-tick buffer jumps are hidden behind
 *     a placeholder until Ctrl+E expands them.
 *   - @-mention hook: emits `onAtQueryChange` whenever the token after
 *     the last `@` changes, so the parent can show AtFileComplete.
 *   - Ctrl+M and Ctrl+H bubble up via `onRequestOverlay` so App can
 *     mount the appropriate modal without InputBox knowing about them.
 *   - `?` on an empty buffer also bubbles up, mirroring the README.
 *   - Configurable keymap (`input/keymap.ts`): every shortcut except Ctrl+C,
 *     Enter and Esc-in-vim resolves through the resolved keymap, so a
 *     `keymap` block in config.json rebinds or disables it.
 */

import * as React from "react";
import { Box, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import { useTheme } from "../theme-context.js";
import { isSmallTerminal as _isSmallTerminal } from "../is-small-terminal.js";
import {
  applyVimKey,
  createVimState,
  type VimMode,
  type VimState,
} from "./vim-bindings.js";
import {
  detectPaste,
  PasteCollapseView,
  resolvePasteThresholds,
  type PasteSegment,
} from "./PasteCollapse.js";
import {
  DEFAULT_KEYMAP,
  KeymapEngine,
  type InputMode,
  type ResolvedKeymap,
} from "../input/keymap.js";

export interface InputBoxProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  /** Kept for internal conditional rendering (cursor, prompt colour, queue); parent no longer passes it. */
  busy?: boolean;
  placeholder?: string;
  vimMode?: boolean;
  /** Parent wants to know when the @-token changes (null = none active). */
  onAtQueryChange?: (query: string | null) => void;
  /** Parent wants to know when the leading `/<token>` changes (null = none active). */
  onSlashQueryChange?: (query: string | null) => void;
  /** Parent wants to know when to surface a modal overlay. */
  onRequestOverlay?: (kind: "models" | "help" | "agents") => void;
  /** Parent owns the focus so it can be stolen when an overlay is up. */
  inputFocus?: boolean;
  /** Parent wants to toggle YOLO mode (Ctrl+Y). */
  onRequestYoloToggle?: () => void;
  /** Parent wants to trigger self-upgrade (Ctrl+U). */
  onRequestUpgrade?: () => void;
  /** Prior submitted prompts, newest first (for up/down arrow recall). */
  promptHistory?: readonly string[];
  /** Number of messages currently in the prompt queue (shown to user). */
  queueLength?: number;
  /** Pop the last queued message back into the input for editing. */
  onDequeueForEdit?: () => void;
  /** Draft will be queued as a mid-turn steer instead of a post-turn prompt. */
  steerMode?: boolean;
  /** Toggle steer mode for the draft (Ctrl+T). */
  onRequestSteerToggle?: () => void;
  /** Move the last queued message by `delta` slots (Alt+Up / Alt+Down). */
  onQueueReorder?: (delta: number) => void;
  /** Resolved keymap (see `input/keymap.ts`); defaults to the built-in bindings. */
  keymap?: ResolvedKeymap;
  /** `input.pasteCollapse` from config.json; omitted values use the defaults. */
  pasteCollapse?: { charThreshold?: unknown; lineThreshold?: unknown };
  /**
   * A `!`-prefixed shell line was submitted. The parent must run the command
   * through the existing permission gate — InputBox never spawns a shell.
   */
  onShellCommand?: (command: string) => void;
  /** Ctrl+X E: the parent owns the editor hand-off and receives the current draft. */
  onRequestEditor?: (draft: string) => void;
}

const CTRL_C_TIMEOUT_MS = 1500;

/** The shell command in a `!command` buffer, or null when the line is a normal prompt. */
export function shellCommandOf(value: string): string | null {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("!")) return null;
  const command = trimmed.slice(1).trim();
  return command.length > 0 ? command : null;
}

function lastAtToken(value: string): string | null {
  // The last `@` must be at column 0 or preceded by whitespace to count.
  const idx = value.lastIndexOf("@");
  if (idx === -1) return null;
  if (idx > 0) {
    const prev = value[idx - 1];
    if (prev !== " " && prev !== "\t" && prev !== "\n") return null;
  }
  const tail = value.slice(idx + 1);
  if (/\s/.test(tail)) return null;
  return tail;
}

function leadingSlashToken(value: string): string | null {
  // Buffer must start with `/` and the first token must contain no whitespace.
  // Returns the substring after `/` up to the first whitespace (or EOL).
  if (!value.startsWith("/")) return null;
  const tail = value.slice(1);
  const ws = tail.search(/\s/);
  return ws === -1 ? tail : tail.slice(0, ws);
}

export function InputBox(props: InputBoxProps): React.JSX.Element {
  const { exit } = useApp();
  const palette = useTheme();
  const [ctrlCArmed, setCtrlCArmed] = React.useState(false);
  const armTimerRef = React.useRef<NodeJS.Timeout | null>(null);

  const [vimState, setVimState] = React.useState<VimState>(() =>
    createVimState(),
  );
  const [pasteSegment, setPasteSegment] = React.useState<PasteSegment | null>(
    null,
  );
  // Mirror of pasteSegment state so handleChange can read the latest
  // accumulated segment during a multi-tick paste burst (guard window).
  const pasteSegmentRef = React.useRef<PasteSegment | null>(null);
  const [pasteExpanded, setPasteExpanded] = React.useState(false);
  const prevValueRef = React.useRef<string>(props.value);
  // Prompt history recall: up arrow cycles backward through submitted
  // prompts (most recent first). Down arrow cycles forward, eventually
  // restoring the original unsubmitted input. Uses a cache map keyed by
  // index (-1 = original, 0 = history[0], 1 = history[1], ...).
  const [historyIdx, setHistoryIdx] = React.useState<number | null>(null);
  const historyCacheRef = React.useRef<Map<number, string>>(new Map());
  const history = props.promptHistory ?? [];
  // Incremented whenever value is set externally (history recall, dequeue).
  // Passed as `key` to TextInput so it remounts and cursor resets to end.
  const [textInputKey, setTextInputKey] = React.useState(0);
  const [chordPending, setChordPending] = React.useState(false);

  const focus = props.inputFocus ?? !props.busy;
  // NORMAL and VISUAL both take keys directly; only INSERT hands off to
  // TextInput. VISUAL extends the NORMAL handler (selection motions).
  const vimActive =
    props.vimMode === true && vimState.mode !== "INSERT";
  const shellMode = props.value.trimStart().startsWith("!");
  const editorDraftRef = React.useRef<string | null>(null);
  // A `!command` line is routed to the parent's permission-gated shell path
  // when it provides onShellCommand; otherwise the line is an ordinary submit.
  const submit = (value: string): void => {
    const command = shellCommandOf(value);
    if (command !== null && props.onShellCommand) {
      props.onShellCommand(command);
      return;
    }
    props.onSubmit(value);
  };

  React.useEffect(() => {
    return (): void => {
      if (armTimerRef.current) clearTimeout(armTimerRef.current);
    };
  }, []);

  // When focus transitions from false to true (e.g., after a turn ends),
  // bump textInputKey so ink-text-input remounts with cursor at the end.
  // Without this the internal cursorOffset can be stale from the previous
  // input session, causing the first keystroke to land at the wrong position.
  const prevFocusRef = React.useRef(focus);
  React.useEffect(() => {
    if (focus && !prevFocusRef.current) {
      setTextInputKey((k) => k + 1);
    }
    prevFocusRef.current = focus;
  }, [focus]);

  // Detect external value changes (programmatic setInput from the parent —
  // slash autocomplete pick, queue dequeue, clear after submit, Ctrl+C
  // clear). handleChange updates prevValueRef to the typed value before
  // the next render; if prevValueRef doesn't match props.value at effect
  // time, the change came from outside InputBox and ink-text-input's
  // internal cursorOffset is stale (it stays at the previous cursor
  // position even when value changed underneath). Bump textInputKey to
  // remount the TextInput so cursor lands at the end of the new value.
  React.useEffect(() => {
    if (props.value !== prevValueRef.current) {
      setTextInputKey((k) => k + 1);
      prevValueRef.current = props.value;
    }
  }, [props.value]);

  // Notify parent whenever the active @-token shifts.
  React.useEffect(() => {
    if (props.onAtQueryChange) {
      props.onAtQueryChange(lastAtToken(props.value));
    }
  }, [props.value, props.onAtQueryChange]);

  // Notify parent whenever the leading `/<token>` shifts. We only emit
  // a non-null query when the buffer is *just* the slash command being
  // typed (no first-token whitespace yet) — once the user adds an
  // argument, the dropdown auto-dismisses. While a turn is running,
  // submissions are queued as plain text (only `/queue ...` controls are
  // interpreted), so slash autocomplete is suppressed to avoid suggesting
  // commands that will not execute.
  React.useEffect(() => {
    if (props.onSlashQueryChange) {
      const token = leadingSlashToken(props.value);
      const active =
        props.busy !== true && token !== null && !/\s/.test(props.value);
      props.onSlashQueryChange(active ? token : null);
    }
  }, [props.value, props.onSlashQueryChange, props.busy]);

  // Paste-in-progress guard: slow terminals may chunk a single paste into
  // multiple keystroke ticks. The first chunk hits the char/line threshold
  // and is correctly treated as a paste. Subsequent chunks may be small
  // and fall below the threshold, causing DEL/BS stripping to corrupt the
  // pasted content. We keep a 100ms window after any paste-sized delta
  // where DEL/BS stripping is also suppressed.
  const pasteGuardRef = React.useRef<number>(0);
  const PASTE_GUARD_MS = 100;

  // Invalidate paste-collapse if the buffer shrinks past the pasted region
  // OR grows significantly beyond it (user typing after paste). When the
  // segment boundaries become stale, collapse state is cleared so the
  // rendered text always matches the actual buffer.
  // Also clears segment when the user edits INSIDE the pasted block by
  // comparing the expected segment content against the actual buffer.
  React.useEffect(() => {
    if (pasteSegment === null) {
      pasteSegmentRef.current = null;
      return;
    }
    const valueLen = props.value.length;
    if (valueLen < pasteSegment.end || valueLen > pasteSegment.end + 500) {
      setPasteSegment(null);
      pasteSegmentRef.current = null;
      setPasteExpanded(false);
      // Bump key so TextInput remounts with cursor at end of value.
      // The paste collapse hid TextInput; when it reappears the internal
      // cursorOffset must match the actual buffer length.
      setTextInputKey((k) => k + 1);
      return;
    }
    // Check if the segment region still matches what was pasted.
    // If the user inserted/deleted mid-block, boundaries are stale.
    const segContent = props.value.slice(pasteSegment.start, pasteSegment.end);
    if (segContent.length !== pasteSegment.chars) {
      setPasteSegment(null);
      pasteSegmentRef.current = null;
      setPasteExpanded(false);
      // Same cursor-resync as above — TextInput reappears after collapse
      // and must have cursor at the correct position.
      setTextInputKey((k) => k + 1);
    }
  }, [props.value, pasteSegment]);

  // Wrap onChange so we can detect paste bursts, strip raw DEL/BS chars,
  // and strip pending `@` updates.
  const pasteThresholds = React.useMemo(
    () => resolvePasteThresholds(props.pasteCollapse),
    [props.pasteCollapse],
  );

  const handleChange = React.useCallback(
    (next: string): void => {
      const prev = prevValueRef.current;
      const deltaChars = next.length - prev.length;

      // Detect paste BEFORE running the DEL/BS sanitizer. When the delta
      // looks like a paste (>=200 added chars or >=4 lines), skip the
      // DEL/BS stripper — those bytes are likely part of the pasted
      // content, not terminal backspace artifacts. The thresholds here
      // match PasteCollapse.tsx's detectPaste thresholds so the guard
      // only arms for actual multi-tick pastes, not ordinary typing.
      const isPasteDelta =
        deltaChars >= pasteThresholds.charThreshold ||
        (deltaChars > 0 &&
          (next.split("\n").length - prev.split("\n").length) >=
            pasteThresholds.lineThreshold);
      // Arm the paste guard: for 100ms after any paste-sized delta,
      // keep suppressing DEL/BS stripping so multi-tick pastes from
      // slow terminals aren't corrupted.
      if (isPasteDelta) {
        pasteGuardRef.current = Date.now() + PASTE_GUARD_MS;
      }
      const isGuardActive = Date.now() < pasteGuardRef.current;

      // Strip raw DEL (0x7f) and BS (0x08) characters from terminal
      // backspace that Ink doesn't recognise. Skipped for paste-sized
      // deltas and while the paste guard is active.
      const DEL = "\x7f";
      const BS = "\x08";
      let sanitized = next;
      if (!isPasteDelta && !isGuardActive && (next.includes(DEL) || next.includes(BS))) {
        let result = "";
        for (const ch of next) {
          if (ch === DEL || ch === BS) {
            if (result.length > 0) result = result.slice(0, -1);
          } else {
            result += ch;
          }
        }
        sanitized = result;
      }
      prevValueRef.current = sanitized;
      const seg = detectPaste(prev, sanitized, pasteThresholds);
      if (seg !== null) {
        // Multi-tick paste: when a follow-up chunk arrives during the
        // paste guard window, merge it into the existing segment so the
        // collapse covers the *entire* pasted block — not just the last
        // chunk (which would leak earlier chunks as visible text).
        const prevSeg = pasteSegmentRef.current;
        if (prevSeg !== null && isGuardActive) {
          const merged: PasteSegment = {
            start: prevSeg.start,
            end: Math.max(prevSeg.end, seg.end),
            lines: prevSeg.lines + seg.lines,
            chars: prevSeg.chars + seg.chars,
          };
          pasteSegmentRef.current = merged;
          setPasteSegment(merged);
        } else {
          pasteSegmentRef.current = seg;
          setPasteSegment(seg);
        }
        setPasteExpanded(false);
      }
      props.onChange(sanitized);
    },
    [props.onChange, pasteThresholds],
  );

  // The engine carries leader-chord state between key events, so it is built
  // once per resolved keymap instead of on every render.
  const keymap = props.keymap ?? DEFAULT_KEYMAP;
  const engineRef = React.useRef<KeymapEngine>(new KeymapEngine(keymap));
  React.useEffect(() => {
    engineRef.current = new KeymapEngine(keymap);
  }, [keymap]);

  // Up/down prompt-history recall. Reached through the `history.prev` /
  // `history.next` commands so the arrows stay rebindable.
  const recallHistory = (direction: 1 | -1): void => {
    if (props.busy) return;
    if (direction === 1) {
      if (history.length === 0) return;
      const nextIdx = historyIdx === null ? 0 : historyIdx + 1;
      if (nextIdx >= history.length) return; // At oldest entry, no-op.
      // Save current text before moving.
      historyCacheRef.current.set(historyIdx ?? -1, props.value);
      setHistoryIdx(nextIdx);
      const cached = historyCacheRef.current.get(nextIdx);
      const val = cached ?? history[nextIdx] ?? "";
      prevValueRef.current = val;
      props.onChange(val);
    } else {
      if (historyIdx === null) return;
      historyCacheRef.current.set(historyIdx, props.value);
      const nextIdx = historyIdx - 1;
      if (nextIdx < -1) return; // Past cache bottom — shouldn't happen.
      if (nextIdx === -1) {
        // Restore original unsubmitted input and exit history mode.
        setHistoryIdx(null);
        const original = historyCacheRef.current.get(-1) ?? "";
        historyCacheRef.current.delete(-1);
        prevValueRef.current = original;
        props.onChange(original);
      } else {
        setHistoryIdx(nextIdx);
        const cached = historyCacheRef.current.get(nextIdx) ?? history[nextIdx] ?? "";
        prevValueRef.current = cached;
        props.onChange(cached);
      }
    }
    setPasteSegment(null);
    setPasteExpanded(false);
    setTextInputKey((k) => k + 1);
  };

  // Commands reachable from the keymap. Each keeps the guards the hard-coded
  // shortcut had, so rebinding a key never widens when the command applies.
  const runCommand = (command: string): void => {
    switch (command) {
      case "prompt.yolo":
        props.onRequestYoloToggle?.();
        return;
      case "prompt.steer":
        props.onRequestSteerToggle?.();
        return;
      case "prompt.upgrade":
        props.onRequestUpgrade?.();
        return;
      case "overlay.models":
        props.onRequestOverlay?.("models");
        return;
      case "overlay.help":
        props.onRequestOverlay?.("help");
        return;
      case "agent.picker":
        props.onRequestOverlay?.("agents");
        return;
      case "paste.toggle":
        // Bump the key so ink-text-input remounts with the cursor at
        // value.length (its internal cursorOffset can drift otherwise).
        if (pasteSegment === null) return;
        setPasteExpanded((v) => !v);
        setTextInputKey((k) => k + 1);
        return;
      case "queue.editLast":
        if (!props.busy || props.value !== "" || (props.queueLength ?? 0) === 0) {
          return;
        }
        if (props.onDequeueForEdit) {
          props.onDequeueForEdit();
          setTextInputKey((k) => k + 1);
        }
        return;
      case "queue.reorderUp":
      case "queue.reorderDown":
        if (!props.busy || (props.queueLength ?? 0) === 0) return;
        props.onQueueReorder?.(command === "queue.reorderUp" ? -1 : 1);
        return;
      case "history.prev":
        recallHistory(1);
        return;
      case "history.next":
        recallHistory(-1);
        return;
      default:
        return;
    }
  };

  // One handler for every key: `useInput` stays active so keymap-bound keys
  // and the two-press Ctrl+C work while a turn streams, while anything that
  // edits the buffer is gated on focus exactly as before.
  useInput(
    (inputCh, key) => {
      // Live global commands, including YOLO, belong only to a focused input.
      // A modal or approval prompt owns the key event when focus is false;
      // queue commands retain their existing busy-mode scope.
      const modes: InputMode[] = !focus
        ? props.busy
          ? ["busy"]
          : []
        : props.busy
          ? ["busy", "insert", "global"]
          : ["insert", "global"];
      const shot = engineRef.current.press({ input: inputCh, key }, modes);
      if (shot.consumed) {
        setChordPending(shot.pending);
        if (shot.command !== null) runCommand(shot.command);
        return;
      }
      if (chordPending) setChordPending(false);
      if (!focus) return;

      // Ctrl+X then E hands the draft to the external editor (parent-owned).
      // The text field types the chord's letters into the buffer, so the
      // draft is captured at Ctrl+X and restored after the chord completes.
      if (key.ctrl && inputCh === "x") {
        editorDraftRef.current = props.value;
        return;
      }
      if (editorDraftRef.current !== null) {
        const draft = editorDraftRef.current;
        editorDraftRef.current = null;
        // Ctrl+X then A opens the agent picker (T-13).
        if (inputCh.toLowerCase() === "a" && !key.ctrl) {
          props.onRequestOverlay?.("agents");
          setTimeout(() => {
            props.onChange(draft);
            setTextInputKey((k) => k + 1);
          }, 0);
          return;
        }
        if (inputCh.toLowerCase() === "e" && !key.ctrl) {
          props.onRequestEditor?.(draft);
          setTimeout(() => {
            props.onChange(draft);
            setTextInputKey((k) => k + 1);
          }, 0);
          return;
        }
      }

      // Paste-collapsed mode special keys.
      if (pasteSegment !== null && !pasteExpanded) {
        if (key.return) {
          // Enter submits the full value (paste included).
          submit(props.value);
          return;
        }
        if (key.backspace || key.delete) {
          // One backspace wipes the entire pasted block.
          const newValue =
            props.value.slice(0, pasteSegment.start) +
            props.value.slice(pasteSegment.end);
          setPasteSegment(null);
          setPasteExpanded(false);
          props.onChange(newValue);
          setTextInputKey((k) => k + 1);
          return;
        }
        // Any printable character: append after pasted block and resume
        // normal editing (clear collapse so TextInput remounts).
        if (inputCh && inputCh.length >= 1 && !key.ctrl && !key.meta) {
          const newValue = props.value + inputCh;
          setPasteSegment(null);
          setPasteExpanded(false);
          props.onChange(newValue);
          setTextInputKey((k) => k + 1);
          return;
        }
      }

      // Ctrl+C handling — highest priority.
      //   1. If the buffer has text → clear it (don't arm exit).
      //   2. If the buffer is empty → arm exit; second press within 1.5s exits.
      // This matches the muscle memory most shells / agent CLIs use.
      if (key.ctrl && inputCh === "c") {
        if (props.value.length > 0) {
          props.onChange("");
          setCtrlCArmed(false);
          if (armTimerRef.current) {
            clearTimeout(armTimerRef.current);
            armTimerRef.current = null;
          }
          return;
        }
        if (ctrlCArmed) {
          exit();
          return;
        }
        setCtrlCArmed(true);
        if (armTimerRef.current) clearTimeout(armTimerRef.current);
        armTimerRef.current = setTimeout(
          () => setCtrlCArmed(false),
          CTRL_C_TIMEOUT_MS,
        );
        return;
      }

      // `?` on an empty buffer opens the help overlay.
      if (
        props.onRequestOverlay &&
        inputCh === "?" &&
        props.value === "" &&
        !key.ctrl &&
        !key.meta
      ) {
        props.onRequestOverlay("help");
        return;
      }

      // Vim mode transitions + NORMAL key handling.
      if (props.vimMode === true) {
        if (key.escape) {
          // Esc from INSERT or VISUAL returns to NORMAL; anchor is cleared so
          // a later `v` starts a fresh selection.
          setVimState((s) => ({ ...s, mode: "NORMAL", pending: "", anchor: s.cursor }));
          return;
        }
        if (vimState.mode !== "INSERT" && !key.ctrl && !key.meta) {
          // key.return covers \r; ch === '\n' covers LF-Enter terminals.
          if (key.return || inputCh === "\n") {
            // In NORMAL mode, Enter still submits.
            submit(props.value);
            return;
          }
          const r = applyVimKey(props.value, vimState, inputCh);
          if (r.exitRequested === true) {
            exit();
            return;
          }
          if (r.handled) {
            if (r.value !== props.value) props.onChange(r.value);
            setVimState(r.state);
            // Bump key on NORMAL→INSERT so ink-text-input remounts with
            // cursor at value.length (internal cursorOffset can be stale).
            if (r.state.mode === "INSERT") setTextInputKey((k) => k + 1);
            return;
          }
          // Unrecognized key in NORMAL mode (e.g. paste burst, typing
          // without switching to INSERT first): insert the character
          // directly and switch to INSERT mode. The keystroke is consumed
          // by useInput (TextInput has focus=false in NORMAL mode), so we
          // must append it to the value ourselves.
          if (inputCh && inputCh.length === 1) {
            const pos = vimState.cursor;
            props.onChange(
              props.value.slice(0, pos) + inputCh + props.value.slice(pos),
            );
          }
          setVimState((s) => ({ ...s, mode: "INSERT", pending: "", cursor: s.cursor + (inputCh?.length ?? 0) }));
          setTextInputKey((k) => k + 1);
          return;
        }
      }
    },
    { isActive: true },
  );

  const promptColour = props.busy ? palette.brand : palette.accent;
  const collapsed = pasteSegment !== null && !pasteExpanded;

  return (
    <Box flexDirection="column">
      <Box paddingX={1}>
        <Box gap={1} flexGrow={1}>
          <Text color={promptColour}>❯</Text>
          {collapsed && pasteSegment !== null ? (
            <PasteCollapseView
              value={props.value}
              segment={pasteSegment}
              expanded={false}
              palette={palette}
            />
          ) : (
            <TextInput
              key={textInputKey}
              value={props.value}
              onChange={handleChange}
              onSubmit={submit}
              placeholder={props.placeholder ?? "Ask dirgha anything…"}
              showCursor={!props.busy}
              focus={focus && !vimActive && !chordPending}
            />
          )}
        </Box>
      </Box>
      <Box paddingX={1} justifyContent="space-between">
        <Box gap={1}>
          {shellMode && (
            <Text color={palette.accent} bold>
              [shell]
            </Text>
          )}
          {props.steerMode === true && (
            <Text color={palette.accent} bold>
              [steer]
            </Text>
          )}
          {props.vimMode === true && (
            <Text color={vimActive ? palette.accent : palette.brand} bold>
              [{vimModeLabel(vimState.mode)}]
            </Text>
          )}
          {pasteSegment !== null && pasteExpanded && (
            <Text color={palette.textMuted} dimColor>
              [Pasted {pasteSegment.lines === 1 ? "1 line" : `${pasteSegment.lines} lines`} expanded · Ctrl+E collapse]
            </Text>
          )}
        </Box>
        {ctrlCArmed && (
          <Text color={palette.accent} bold>
            Press Ctrl+C again to exit.
          </Text>
        )}
      </Box>
    </Box>
  );
}

function vimModeLabel(m: VimMode): string {
  if (m === "NORMAL") return "NORMAL";
  if (m === "VISUAL") return "VISUAL";
  return "INSERT";
}
