import type { DiffType } from "react-diff-view";

import type { FileDiff } from "../../generated/app-server";

export type DiffViewMode = "split" | "unified";

export const DIFF_VIEW_STORAGE_KEY = "dirgha.diffView.v1";
export const SPLIT_MIN_WIDTH = 620;
export const DEFAULT_CONTEXT_LINES = 3;

export function readStoredDiffView(): DiffViewMode | null {
  try {
    const value = localStorage.getItem(DIFF_VIEW_STORAGE_KEY);
    return value === "split" || value === "unified" ? value : null;
  } catch {
    return null;
  }
}

export function writeStoredDiffView(mode: DiffViewMode): void {
  try {
    localStorage.setItem(DIFF_VIEW_STORAGE_KEY, mode);
  } catch {
    // Private storage modes may reject writes; the in-memory choice still applies.
  }
}

export function diffTypeFor(file: FileDiff): DiffType {
  if (file.status === "added" || file.status === "untracked") return "add";
  if (file.status === "deleted") return "delete";
  if (file.status === "renamed") return "rename";
  if (file.status === "copied") return "copy";
  return "modify";
}

export function hunkOnlyMeta(file: FileDiff, hunkIndex: number): boolean {
  const hunk = file.hunks[hunkIndex];
  if (!hunk) return true;
  return hunk.lines.every((line) => line.kind === "meta");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ChangeEntry {
  path: string;
  index: number;
  key: string;
}

export function changeKey(path: string, index: number): string {
  return `${path}:${index}`;
}

/** Flatten reviewable hunks across files so keyboard navigation is global. */
export function listReviewableChanges(
  files: readonly FileDiff[],
): ChangeEntry[] {
  const entries: ChangeEntry[] = [];
  for (const file of files) {
    if (file.binary) continue;
    file.hunks.forEach((_, index) => {
      if (hunkOnlyMeta(file, index)) return;
      entries.push({ path: file.path, index, key: changeKey(file.path, index) });
    });
  }
  return entries;
}
