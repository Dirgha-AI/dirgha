/**
 * Keyboard reachability contract for the desktop surfaces.
 *
 * A pointer target has to be reachable and operable from the keyboard, and a
 * focus ring has to exist. These are static contracts over the source because
 * the failure modes (positive tabindex, clickable divs, `outline: 0` with no
 * replacement) are visible in the markup itself; the runtime focus-trap
 * behaviour of dialogs is covered by Dialog.test.tsx.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { describe, expect, it } from "vitest";

const INTERACTIVE = new Set([
  "a",
  "button",
  "input",
  "label",
  "option",
  "select",
  "summary",
  "textarea",
]);

// Files that zero the outline without a local :focus-visible replacement.
// The global rule in tokens.css still applies unless a component outranks it,
// so each of these needs a keyboard look before it can leave the list.
const KNOWN_FOCUS_GAPS = [
  "components/ConfirmDialog.module.css",
  "features/evidence/EvidencePage.module.css",
  "features/execution/ModelPicker.module.css",
  "features/execution/TranscriptModePicker.module.css",
  "features/goal/GoalRail.module.css",
  "features/navigation/CommandPalette.module.css",
  "features/navigation/DesktopSidebar.module.css",
  "features/navigation/SessionRow.module.css",
  "features/settings/ConnectionSettings.module.css",
  "features/shell/FileViewer.module.css",
  "features/workflows/WorkflowComposer.module.css",
].sort();

// Click targets that are not keyboard-operable today. Both are pointer
// affordances on top of a keyboard-accessible surface (the scrollable file
// viewer, the conversation's own buttons), not the only way to do the thing.
const KNOWN_KEY_TARGET_GAPS = [
  "features/shell/FileViewer.tsx: <svg>",
  "features/thread/ThreadConversation.tsx: <div>",
].sort();

function projectRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, "src", "features"))) return dir;
    if (existsSync(join(dir, "desktop", "src", "features"))) return join(dir, "desktop");
    const parent = dirname(dir);
    if (parent === dir) throw new Error("desktop source not found");
    dir = parent;
  }
}

const DESKTOP = projectRoot();

function walk(dir: string, extension: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, extension, out);
    else if (entry.endsWith(extension) && !entry.includes(".test.")) out.push(full);
  }
  return out;
}

const TSX = walk(join(DESKTOP, "src"), ".tsx");
const CSS = walk(join(DESKTOP, "src"), ".css");
const relativeToDesktop = (file: string) =>
  relative(join(DESKTOP, "src"), file).split(sep).join("/");

function tags(source: string): Array<{ tag: string; attrs: string }> {
  return [...source.matchAll(/<([A-Za-z][\w.]*)((?:[^<>]|"[^"]*"|'[^']*')*?)\/?>/g)].map(
    (match) => ({ tag: match[1], attrs: match[2] }),
  );
}

describe("keyboard contract", () => {
  it("never puts a positive tabindex in the tab order", () => {
    const offenders: string[] = [];
    for (const file of TSX) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/tabIndex=\{?["']?(\d+)/g)) {
        if (Number(match[1]) > 0) offenders.push(`${relativeToDesktop(file)}: tabIndex ${match[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("gives every tabIndex={0} target a role or a name", () => {
    const offenders: string[] = [];
    for (const file of TSX) {
      for (const { tag, attrs } of tags(readFileSync(file, "utf8"))) {
        if (!/tabIndex=\{0\}/.test(attrs)) continue;
        const named = /role=|aria-label=|aria-labelledby=/.test(attrs);
        if (!INTERACTIVE.has(tag) && !named) {
          offenders.push(`${relativeToDesktop(file)}: <${tag}> is focusable without a role or name`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("does not grow the pointer-only click target list", () => {
    const offenders: string[] = [];
    for (const file of TSX) {
      for (const { tag, attrs } of tags(readFileSync(file, "utf8"))) {
        if (INTERACTIVE.has(tag) || !/onClick=/.test(attrs)) continue;
        if (/aria-hidden="true"/.test(attrs)) continue;
        const reachable = /tabIndex=\{0\}/.test(attrs);
        const operable = /onKeyDown=|onKeyUp=|onKeyPress=/.test(attrs);
        if (!reachable || !operable) offenders.push(`${relativeToDesktop(file)}: <${tag}>`);
      }
    }
    expect(offenders.sort()).toEqual(KNOWN_KEY_TARGET_GAPS);
  });

  it("keeps a visible, token-driven focus ring and reduced motion", () => {
    const tokens = readFileSync(join(DESKTOP, "src", "styles", "tokens.css"), "utf8");
    expect(tokens).toMatch(/:where\([^)]*button[^)]*\):focus-visible\s*\{[^}]*outline:\s*2px solid var\(--signal\)/);
    expect(tokens).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("does not grow the outline-without-focus-visible list", () => {
    const gaps = CSS.filter((file) => {
      const source = readFileSync(file, "utf8");
      return /outline:\s*(none|0)\b/.test(source) && !source.includes(":focus-visible");
    })
      .map(relativeToDesktop)
      .sort();
    expect(gaps).toEqual(KNOWN_FOCUS_GAPS);
  });
});
