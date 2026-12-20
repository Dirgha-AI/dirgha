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
