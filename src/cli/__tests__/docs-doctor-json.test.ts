import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const cliPath = join(repoRoot, "bin", "dirgha.mjs");

describe("doctor --json contract (docs/AGENT-INTEGRATION.md §4.4)", () => {
  it("prints one JSON document, and the guide does not list it as the NDJSON exception", () => {
    const result = spawnSync(process.execPath, [cliPath, "doctor", "--json"], {
      encoding: "utf8",
      cwd: repoRoot,
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: "1", DIRGHA_NO_UPDATE_CHECK: "1" },
    });
    const report = JSON.parse(result.stdout) as { status?: string; ok?: boolean };
    expect(typeof report).toBe("object");
    expect(report.status ?? String(report.ok)).toBeTruthy();

    const guide = readFileSync(join(repoRoot, "docs", "AGENT-INTEGRATION.md"), "utf8");
    const start = guide.indexOf("**NDJSON exception**");
    expect(start).toBeGreaterThan(-1);
    const paragraph = guide.slice(start, guide.indexOf("\n\n", start));
    expect(paragraph.slice(0, paragraph.indexOf("):"))).not.toContain("doctor");
  });
});
