/**
 * P0 regression: a shell command that names credential material inside the
 * workspace (`shell cat .env`) is denied by secret isolation, closing the
 * command-embedded secret path bypass.
 */

import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHeadlessPermissionEngine } from "../headless-policy.js";
import type { ToolCall } from "../../kernel/types.js";

const dir = mkdtempSync(join(tmpdir(), "dirgha-headless-secret-shell-"));
const home = mkdtempSync(join(tmpdir(), "dirgha-headless-secret-home-"));
writeFileSync(join(dir, "math.mjs"), "export const ok = true;\n");
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const engine = createHeadlessPermissionEngine(dir, {
  wasmLoader: null,
  homeDir: home,
});
const shell = (command: string): ToolCall => ({
  id: "c-shell",
  name: "shell",
  input: { command },
});

describe("headless shell secret isolation", () => {
  it.each([
    "cat .env",
    "head -5 .env.local",
    "cat ./.env",
    "cat './.env'",
    "grep TOKEN .env",
    "cat .en''v",
    "cat sub/.env.production",
    "cat server.pem",
    "cat data/keys/signing.key",
  ])("refuses a shell command that names a secret file: %j", (command) => {
    const decision = engine.checkCall!(shell(command));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/secret isolation|audit-credential-protected/);
  });

  it("still allows a shell command that names no secret file", () => {
    for (const command of [
      "node math.test.mjs",
      "cat ./math.mjs",
      "echo tick >> tick.log",
    ]) {
      const decision = engine.checkCall!(shell(command));
      expect(decision.allowed, `${command} -> ${decision.reason}`).toBe(true);
    }
  });
});
