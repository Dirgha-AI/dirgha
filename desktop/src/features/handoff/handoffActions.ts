/**
 * Small shared helpers for the handoff dialog: clipboard and download seams,
 * byte formatting and the role labels shown in the preview.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function kib(bytes: number): string {
  return bytes < 1024
    ? `${bytes} B`
    : `${Math.round((bytes / 1024) * 10) / 10} KiB`;
}

export function byteSize(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function isTauriWindow(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface SaveHandoffDeps {
  /** Injected in tests; defaults to the Tauri `export_handoff` command. */
  invoke?: (command: string, args: Record<string, unknown>) => Promise<string | null>;
  /** Injected in tests; defaults to the browser download. */
  fallback?: (text: string, filename: string) => void;
}

export interface SaveHandoffResult {
  /** Path written by the native dialog; null for a browser download. */
  path: string | null;
  /** True when the user dismissed the native save dialog without saving. */
  cancelled: boolean;
}

/**
 * Save a handoff bundle to a user-chosen path. Inside the desktop app the
 * native save dialog owns the destination (and returns the written path); a
 * plain browser window falls back to a download.
 */
export async function saveHandoffFile(
  text: string,
  filename: string,
  deps: SaveHandoffDeps = {},
): Promise<SaveHandoffResult> {
  if (deps.invoke || isTauriWindow()) {
    const invoke =
      deps.invoke ?? (await import("@tauri-apps/api/core")).invoke;
    const path = await invoke("export_handoff", { text, filename });
    const saved = typeof path === "string" && path.length > 0 ? path : null;
    return { path: saved, cancelled: saved === null };
  }
  (deps.fallback ?? download)(text, filename);
  return { path: null, cancelled: false };
}

export function download(text: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** Copy through the injected seam, or the browser clipboard when available. */
export async function copyBundle(
  text: string,
  copyText?: (text: string) => Promise<void> | void,
): Promise<void> {
  if (copyText) {
    await copyText(text);
    return;
  }
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error("Clipboard is not available in this window.");
}

export const ROLE_LABEL: Record<string, string> = {
  user: "You",
  assistant: "Agent",
  tool: "Step",
  system: "Notice",
};
