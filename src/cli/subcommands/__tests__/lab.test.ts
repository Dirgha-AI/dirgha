/** Integration tests for the local-only `dirgha lab` subcommand. */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { labSubcommand } from "../lab.js";

describe("dirgha lab subcommand", () => {
  it("initializes a valid offline workcell pack", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-cli-"));
    try {
      const code = await labSubcommand.run(["init", dir], { cwd: dir });
      expect(code).toBe(0);
      for (const file of ["workcell.json", "protocol.json", "shadow-request.json", "supervised-request.json"]) {
        expect(existsSync(join(dir, file))).toBe(true);
      }
      const workcell = JSON.parse(readFileSync(join(dir, "workcell.json"), "utf8"));
      expect(workcell.provenance).toBe("simulated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks, compiles and simulates the generated protocol", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-cli-"));
    try {
      expect(await labSubcommand.run(["init", dir], { cwd: dir })).toBe(0);
      expect(await labSubcommand.run(["check", join(dir, "workcell.json")], { cwd: dir })).toBe(0);
      expect(await labSubcommand.run(["compile", join(dir, "workcell.json"), join(dir, "protocol.json")], { cwd: dir })).toBe(0);
      expect(await labSubcommand.run(["simulate", join(dir, "workcell.json"), join(dir, "protocol.json")], { cwd: dir })).toBe(0);
      expect(await labSubcommand.run(["supervise", join(dir, "supervised-request.json")], { cwd: dir })).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns nonzero for malformed input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-cli-"));
    try {
      const code = await labSubcommand.run(["check", join(dir, "missing.json")], { cwd: dir });
      expect(code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
