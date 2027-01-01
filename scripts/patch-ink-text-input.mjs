#!/usr/bin/env node
/**
 * Patch ink-text-input for two TUI fixes:
 *
 * 1. Clamp the cursor offset on every value change. Without this fix, the
 *    cursor offset is only clamped when it overshoots the end of the value.
 *    External value changes (paste expand/collapse, history recall, focus
 *    regain) leave the cursor at a stale position, causing subsequent
 *    keystrokes to land in the wrong location.
 *
 * 2. Keep the placeholder's first glyph readable while the block cursor is
 *    active. ink-text-input paints the cursor as inverse video over
 *    placeholder[0], which on the default dark terminal hid the first
 *    character ("Ask dirgha anything…" rendered as "sk dirgha anything…").
 *    Render the cursor block separately, before the full placeholder.
 *
 * 3. Ignore ctrl/meta-modified keys. ink-text-input inserted the character of
 *    every non-arrow key it received, so app-level chords like Ctrl+B (session
 *    sidebar) or Ctrl+X (leader) leaked their letters into the draft.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = join(fileURLToPath(import.meta.url), "..");
const target =
  process.env.INK_TEXT_INPUT_TARGET ||
  join(__dirname, "..", "node_modules", "ink-text-input", "build", "index.js");

const oldCursorCode = `            if (previousState.cursorOffset > newValue.length - 1) {
                return {
                    cursorOffset: newValue.length,
                    cursorWidth: 0,
                };`;

const newCursorCode = `            const clampedOffset = Math.min(previousState.cursorOffset, newValue.length);
            if (clampedOffset !== previousState.cursorOffset || previousState.cursorOffset > newValue.length - 1) {
                return {
                    cursorOffset: clampedOffset,
                    cursorWidth: 0,
                };`;

const oldPlaceholderCode = `        renderedPlaceholder =
            placeholder.length > 0
                ? chalk.inverse(placeholder[0]) + chalk.grey(placeholder.slice(1))
                : chalk.inverse(' ');`;

const newPlaceholderCode = `        renderedPlaceholder =
            placeholder.length > 0
                ? chalk.inverse(' ') + chalk.grey(placeholder)
                : chalk.inverse(' ');`;

const oldCtrlCode = `        if (key.upArrow ||
            key.downArrow ||
            (key.ctrl && input === 'c') ||
            key.tab ||
            (key.shift && key.tab)) {
            return;
        }`;

const newCtrlCode = `        if (key.upArrow ||
            key.downArrow ||
            key.ctrl ||
            key.meta ||
            key.tab ||
            (key.shift && key.tab)) {
            return;
        }`;

try {
  let src = readFileSync(target, "utf8");
  let changed = false;

  if (!src.includes("clampedOffset")) {
    if (!src.includes(oldCursorCode)) {
      console.error("[patch-ink-text-input] unexpected cursor source — aborting");
      process.exit(1);
    }
    src = src.replace(oldCursorCode, newCursorCode);
    changed = true;
  }

  if (!src.includes("chalk.inverse(' ') + chalk.grey(placeholder)")) {
    if (!src.includes(oldPlaceholderCode)) {
      console.error("[patch-ink-text-input] unexpected placeholder source — aborting");
      process.exit(1);
    }
    src = src.replace(oldPlaceholderCode, newPlaceholderCode);
    changed = true;
  }

  if (!src.includes("key.ctrl ||\n            key.meta ||")) {
    if (!src.includes(oldCtrlCode)) {
      console.error("[patch-ink-text-input] unexpected key-handler source — aborting");
      process.exit(1);
    }
    src = src.replace(oldCtrlCode, newCtrlCode);
    changed = true;
  }

  if (changed) {
    writeFileSync(target, src, "utf8");
    console.log("[patch-ink-text-input] applied");
  }
} catch (err) {
  // Fail gracefully in environments without ink-text-input (e.g. test runners
  // that mock it). These cursor fixes are quality-of-life improvements, not
  // correctness requirements — builds continue without them.
  if (err.code === "ENOENT") {
    console.warn("[patch-ink-text-input] ink-text-input not found — skipping");
    process.exit(0);
  }
  console.error("[patch-ink-text-input] failed:", err.message);
  process.exit(1);
}
