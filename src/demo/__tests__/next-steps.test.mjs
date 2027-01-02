import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_NEXT_STEPS } from "../offline-demo.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const cliPath = join(repoRoot, "bin", "dirgha.mjs");

function runDemo(args) {
  const result = spawnSync(process.execPath, [cliPath, "demo", ...args], {
    encoding: "utf8",
    cwd: repoRoot,
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * A first-time reader has to learn two things from the demo: what it just
 * proved, and which command to run next. These are contracts, not prose - the
 * footer carries no timing, no host name and no path, so it is byte-stable.
 */
describe("demo first-run footer", () => {
  it("says what was proved and names the next commands", () => {
    expect(DEMO_NEXT_STEPS[0]).toBe("What this proves");
    expect(DEMO_NEXT_STEPS).toContain("Next steps");
    for (const command of [
      "dirgha demo --keep",
      "dirgha receipt verify --in receipt.json --key receipt.pub.pem",
      "dirgha doctor",
      "docs/demo.md",
    ]) {
      expect(DEMO_NEXT_STEPS.some((line) => line.includes(command))).toBe(true);
    }
  });

  it("appears after the result and carries no machine-specific detail", () => {
    const { status, stdout } = runDemo([]);
    expect(status).toBe(0);
    const resultIdx = stdout.indexOf("RESULT PASS");
    const footerIdx = stdout.indexOf("What this proves");
    expect(resultIdx).toBeGreaterThan(-1);
    expect(footerIdx).toBeGreaterThan(resultIdx);
    expect(stdout).toContain("Next steps");
    // Same rule as the proof body: deterministic output may not leak the host.
    expect(stdout).not.toContain(repoRoot);
    expect(stdout).not.toMatch(/[A-Za-z]:[\\/]/);
  });

  it("is identical on two runs", () => {
    const dirs = [mkdtempSync(join(tmpdir(), "dirgha-demo-a-")), mkdtempSync(join(tmpdir(), "dirgha-demo-b-"))];
    try {
      const first = runDemo([`--out=${dirs[0]}`]);
      const second = runDemo([`--out=${dirs[1]}`]);
      expect(first.status).toBe(0);
      expect(second.status).toBe(0);
      expect(first.stdout).toBe(second.stdout);
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not print the footer in --json mode", () => {
    const outDir = mkdtempSync(join(tmpdir(), "dirgha-demo-json-"));
    try {
      const { status, stdout } = runDemo(["--json", `--out=${outDir}`]);
      expect(status).toBe(0);
      const parsed = JSON.parse(stdout);
      expect(parsed.status).toBe("PASS");
      expect(stdout).not.toContain("What this proves");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("names the directory when --keep leaves the artifacts in a temp dir", () => {
    const { status, stdout } = runDemo(["--keep"]);
    try {
      expect(status).toBe(0);
      const match = /^kept in (.+)$/m.exec(stdout);
      expect(match).not.toBeNull();
      const keptDir = match[1].trim();
      expect(existsSync(join(keptDir, "receipt.json"))).toBe(true);
      expect(existsSync(join(keptDir, "receipt.pub.pem"))).toBe(true);
    } finally {
      const match = /^kept in (.+)$/m.exec(stdout);
      if (match) rmSync(match[1].trim(), { recursive: true, force: true });
    }
  });
});
