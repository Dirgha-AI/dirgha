/**
 * Global keybinding dispatcher — one window listener for shell-level chords.
 *
 * The chart of which chord means what lives in `settings/keybindings.ts`; this
 * hook only answers "which handler should run for this keydown". It exists so
 * App does not grow one `keydown` listener per action, and so a remap applies
 * everywhere at once: `matchesKeybinding` resolves the chord through the
 * settings store each time, so a chord changed in Settings is honoured by the
 * very next press.
 *
 * Deliberately not a general keyboard bus:
 *
 *  - A keydown that arrives while the user is typing in a field is left alone.
 *    Otherwise `Mod+B` in a prompt would collapse the sidebar instead of
 *    bolding (or doing nothing).
 *  - `event.defaultPrevented` wins: an inner surface — the terminal, a dialog
 *    editor — that already claimed the chord keeps it.
 *  - Repeats are ignored; a held chord fires once.
 *  - Commands with a dedicated listener (the sidebar's new-thread listener,
 *    the transcript cycle) are not passed here, so nothing runs twice.
 *  - `nav.command-palette` is owned here and nowhere else: the sidebar does
 *    not listen for Ctrl/Cmd+K, so the palette always wins regardless of
 *    which window listener was registered first.
 */
import { useEffect, useRef } from "react";

import { matchesKeybinding } from "./settings/keybindings";

export type KeybindingHandlers = Readonly<Record<string, () => void>>;

const NON_TEXT_INPUTS = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (target as HTMLInputElement).type;
    return !NON_TEXT_INPUTS.has(type);
  }
  return false;
}

export function useCommandKeybindings(handlers: KeybindingHandlers): void {
  // Keep the latest handlers without re-registering the listener on every
  // render (App's context object is rebuilt often).
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (isTypingTarget(event.target)) return;
      for (const commandId of Object.keys(handlersRef.current)) {
        if (!matchesKeybinding(event, commandId)) continue;
        event.preventDefault();
        handlersRef.current[commandId]();
        return;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
