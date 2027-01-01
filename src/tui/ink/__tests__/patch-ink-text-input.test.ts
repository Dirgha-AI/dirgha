import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(
  new URL("../../../../scripts/patch-ink-text-input.mjs", import.meta.url),
);

const FIXTURE = `        renderedPlaceholder =
            placeholder.length > 0
                ? chalk.inverse(placeholder[0]) + chalk.grey(placeholder.slice(1))
                : chalk.inverse(' ');
        renderedValue = value.length > 0 ? '' : chalk.inverse(' ');
`;

const CURSOR_FIXTURE = `            if (previousState.cursorOffset > newValue.length - 1) {
                return {
                    cursorOffset: newValue.length,
                    cursorWidth: 0,
                };
`;

const USE_INPUT_FIXTURE = `    useInput((input, key) => {
        if (key.upArrow ||
            key.downArrow ||
            (key.ctrl && input === 'c') ||
            key.tab ||
            (key.shift && key.tab)) {
            return;
        }
`;

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function runPatch(target: string): void {
  execFileSync(process.execPath, [SCRIPT], {
    env: { ...process.env, INK_TEXT_INPUT_TARGET: target },
    stdio: "pipe",
  });
}

describe("patch-ink-text-input", () => {
  it("keeps the placeholder glyph visible beside the block cursor", () => {
    const dir = mkdtempSync(join(tmpdir(), "ink-text-input-patch-"));
    roots.push(dir);
    const target = join(dir, "index.js");
    writeFileSync(target, CURSOR_FIXTURE + FIXTURE + USE_INPUT_FIXTURE, "utf8");

    runPatch(target);
    const patched = readFileSync(target, "utf8");
    expect(patched).toContain("clampedOffset");
    expect(patched).toContain(
      "chalk.inverse(' ') + chalk.grey(placeholder)",
    );
    expect(patched).not.toContain(
      "chalk.inverse(placeholder[0]) + chalk.grey(placeholder.slice(1))",
    );

    // Idempotent: a second build does not fail or double-apply.
    runPatch(target);
    expect(readFileSync(target, "utf8")).toBe(patched);
  });

  it("ignores ctrl/meta chords so they never type into the draft", () => {
    const dir = mkdtempSync(join(tmpdir(), "ink-text-input-patch-"));
    roots.push(dir);
    const target = join(dir, "index.js");
    writeFileSync(target, CURSOR_FIXTURE + FIXTURE + USE_INPUT_FIXTURE, "utf8");

    runPatch(target);
    const patched = readFileSync(target, "utf8");
    expect(patched).toContain("key.ctrl ||\n            key.meta ||");
    expect(patched).not.toContain("(key.ctrl && input === 'c')");

    runPatch(target);
    expect(readFileSync(target, "utf8")).toBe(patched);
  });
});
