/**
 * `dirgha agents create` prints a run command that actually exists
 * (`dirgha run --agent <name>`), not the messaging namespace `dirgha agent`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentsSubcommand } from "../agents.js";

let cwd: string;
let out: string[];
let originalOut: typeof process.stdout.write;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "dirgha-agents-hint-"));
  out = [];
  originalOut = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
});

afterEach(() => {
  process.stdout.write = originalOut;
  rmSync(cwd, { recursive: true, force: true });
});

describe("dirgha agents create hint", () => {
  it("prints dirgha run --agent <name> as the run command", async () => {
    const code = await agentsSubcommand.run(
      ["create", "reviewer", "--description", "Reviews pull requests", "--prompt", "Review code."],
      { cwd },
    );
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("Created agent reviewer");
    expect(text).toContain("Run it with: dirgha run --agent reviewer");
    expect(text).not.toContain("Run it with: dirgha agent reviewer");
  });
});
