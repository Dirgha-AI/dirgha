import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SCREENSHOT_SCENES } from "./fixtures";

const desktopRoot = resolve(import.meta.dirname, "../..");
const repoRoot = resolve(desktopRoot, "..");
const scriptPath = resolve(desktopRoot, "scripts/desktop-screenshots.mjs");
const screenshotsRoot = resolve(
  repoRoot,
  "docs/validation/screenshots/desktop",
);
const WIDTHS = [
  { width: 320, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
] as const;
const PNG_SIGNATURE = "89504e470d0a1a0a";

function pngDimensions(path: string): { width: number; height: number } {
  const bytes = readFileSync(path);
  expect(bytes.subarray(0, 8).toString("hex")).toBe(PNG_SIGNATURE);
  expect(bytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("desktop rendered screenshot matrix", () => {
  it("ships a reproducible harness script", () => {
    expect(existsSync(scriptPath)).toBe(true);
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("screenshot.html");
    expect(script).toContain("SKIP: Chromium is not available");
    expect(script).toContain("playwright");
  });

  it("captures every screen at 320/768/1440 as a real PNG", () => {
    for (const { width, height } of WIDTHS) {
      for (const scene of SCREENSHOT_SCENES) {
        const file = resolve(screenshotsRoot, String(width), `${scene}.png`);
        expect(existsSync(file), `missing ${file}`).toBe(true);
        const bytes = statSync(file).size;
        expect(bytes, `${file} too small`).toBeGreaterThan(5 * 1024);
        expect(bytes, `${file} too large`).toBeLessThanOrEqual(200 * 1024);
        expect(pngDimensions(file), file).toEqual({ width, height });
      }
    }
  });

  it("keeps the screenshot index and honesty doc in sync", () => {
    const index = readFileSync(resolve(screenshotsRoot, "INDEX.md"), "utf8");
    for (const scene of SCREENSHOT_SCENES) {
      expect(index).toContain(scene);
    }
    for (const { width } of WIDTHS) {
      expect(index).toContain(
        `${width}x${width === 320 ? 800 : width === 768 ? 1024 : 900}`,
      );
    }
    const doc = readFileSync(
      resolve(repoRoot, "docs/desktop/VISUAL-EVIDENCE.md"),
      "utf8",
    );
    expect(doc).toContain("desktop/scripts/desktop-screenshots.mjs");
    expect(doc).toContain("fixture");
  });

  it("skips cleanly when Chromium is missing", () => {
    const output = execFileSync(
      process.execPath,
      [
        scriptPath,
        "--chromium=/nonexistent/chromium",
        "--scenes=onboarding",
        "--out=/tmp/dirgha-shot-skip-test",
      ],
      { cwd: desktopRoot, encoding: "utf8", timeout: 30_000 },
    );
    expect(output).toContain("SKIP: Chromium is not available");
  }, 30_000);
});
