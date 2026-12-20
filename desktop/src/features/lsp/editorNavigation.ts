/**
 * Pure keyboard/mouse decision helpers for the editor bridge.
 *
 * Kept free of Monaco types so tests can drive them with plain event-shaped
 * objects: the editor component translates its own events into these inputs.
 */

export interface LspKeyEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export type LspEditorAction =
  | "definition"
  | "references"
  | "documentSymbols";

/**
 * Map a keydown to an LSP navigation action:
 * - `F12` → go to definition
 * - `Shift+F12` → references
 * - `Ctrl/Cmd+Shift+O` → document/workspace symbol quick pick
 * Returns `null` for anything else so the editor can ignore the event.
 */
export function keyToLspAction(event: LspKeyEvent): LspEditorAction | null {
  const key = event.key;
  if (key === "F12") {
    if (event.shiftKey) return "references";
    if (event.metaKey || event.ctrlKey || event.altKey) return null;
    return "definition";
  }
  if (
    (event.ctrlKey || event.metaKey) &&
    event.shiftKey &&
    !event.altKey &&
    key.toLowerCase() === "o"
  ) {
    return "documentSymbols";
  }
  return null;
}

export interface LspClickEvent {
  button: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
}

/** Cmd/Ctrl + primary click is the mouse path to go-to-definition. */
export function isGoToDefinitionClick(event: LspClickEvent): boolean {
  return event.button === 0 && Boolean(event.metaKey || event.ctrlKey);
}
