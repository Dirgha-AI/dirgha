/**
 * Settings keyboard shortcuts.
 *
 * Ctrl+, / Cmd+, opens Settings (the conventional preferences shortcut) and
 * `/` moves focus to the Settings search field unless the user is already
 * typing in an editable control. Helpers live here so the App-level opener
 * and the dialog-level handlers share one definition.
 */

type ShortcutEvent = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "altKey"
> & { shiftKey?: boolean };

export function isSettingsShortcut(event: ShortcutEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key === ","
  );
}

export function isSettingsSearchFocusShortcut(event: ShortcutEvent): boolean {
  return (
    event.key === "/" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  );
}

/**
 * True when a key press belongs to a control the user is typing into, so
 * `/` should be inserted rather than stolen as a search shortcut.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
    return false;
  }
  const contentEditable = target.getAttribute("contenteditable");
  if (
    target.isContentEditable ||
    contentEditable === "" ||
    contentEditable === "true" ||
    contentEditable === "plaintext-only"
  ) {
    return true;
  }
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  const role = target.getAttribute("role");
  return role === "textbox" || role === "searchbox" || role === "combobox";
}
