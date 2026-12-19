/**
 * Platform-aware shortcut labels (audit F10).
 *
 * Shortcut hints were hardcoded with the macOS ⌘ glyph, so on Windows —
 * the platform this app is developed and tested on — the UI advertised
 * keys that do not exist on the keyboard, while the handlers accept Ctrl.
 * One util, used by every hint: `modKey()` is the prefix to prepend to a
 * key name (`⌘N` on macOS, `Ctrl+N` elsewhere).
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const platform = uaData?.platform ?? navigator.platform ?? "";
  return /mac/i.test(platform);
}

export function modKey(): string {
  return isMacPlatform() ? "⌘" : "Ctrl+";
}

export function shiftKey(): string {
  return isMacPlatform() ? "⇧" : "Shift+";
}

export function altKey(): string {
  return isMacPlatform() ? "⌥" : "Alt+";
}
