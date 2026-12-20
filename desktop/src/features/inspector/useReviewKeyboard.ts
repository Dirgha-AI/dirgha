import { useEffect } from "react";

import type { FileDiff } from "../../generated/app-server";
import type { ChangeEntry } from "./reviewModel";

interface ReviewKeyboardOptions {
  changes: readonly ChangeEntry[];
  focusedChange: string | null;
  activeFilePath: string | null;
  fileByPath: ReadonlyMap<string, FileDiff>;
  moveChange(direction: 1 | -1): void;
  moveFile(direction: 1 | -1): void;
  runHunkAction(
    file: FileDiff,
    hunkIndex: number,
    action: "accept" | "reject",
  ): Promise<void> | void;
  toggleCollapsed(path: string): void;
  focusActiveHeader(): void;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function hasOpenDialog(): boolean {
  return Boolean(
    typeof document !== "undefined" &&
      document.querySelector(
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]',
      ),
  );
}

/**
 * Global review shortcuts: j/k/n/p change navigation, a/r hunk actions,
 * [/] file headers, c collapse, Escape back to the active file header.
 */
export function useReviewKeyboard({
  changes,
  focusedChange,
  activeFilePath,
  fileByPath,
  moveChange,
  moveFile,
  runHunkAction,
  toggleCollapsed,
  focusActiveHeader,
}: ReviewKeyboardOptions): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isTypingTarget(event.target) ||
        hasOpenDialog()
      ) {
        return;
      }
      const key = event.key;
      if (key === "j" || key === "n") {
        if (!changes.length) return;
        event.preventDefault();
        moveChange(1);
        return;
      }
      if (key === "k" || key === "p") {
        if (!changes.length) return;
        event.preventDefault();
        moveChange(-1);
        return;
      }
      if (key === "a" || key === "r") {
        const entry = focusedChange
          ? changes.find((candidate) => candidate.key === focusedChange)
          : changes[0];
        if (!entry) return;
        const file = fileByPath.get(entry.path);
        if (!file) return;
        event.preventDefault();
        void runHunkAction(file, entry.index, key === "a" ? "accept" : "reject");
        return;
      }
      if (key === "]" || key === "[") {
        event.preventDefault();
        moveFile(key === "]" ? 1 : -1);
        return;
      }
      if (key === "c") {
        if (!activeFilePath) return;
        event.preventDefault();
        toggleCollapsed(activeFilePath);
        return;
      }
      if (key === "Escape") {
        if (!activeFilePath) return;
        event.preventDefault();
        focusActiveHeader();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    activeFilePath,
    changes,
    fileByPath,
    focusActiveHeader,
    focusedChange,
    moveChange,
    moveFile,
    runHunkAction,
    toggleCollapsed,
  ]);
}
