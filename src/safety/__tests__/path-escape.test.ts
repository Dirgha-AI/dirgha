/**
 * D-16: an absolute path outside the workspace is refused by the permission
 * layer for `fs_read` and `shell`. A canary file sitting beside the workspace
 * must never reach a tool result, even when approvals are auto-accepted.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimePermissionEngine } from "../lokahi-runtime.js";
import { PROFILE_PRESETS } from "../modules-config.js";
import { createToolExecutor } from "../../tools/exec.js";
import { createToolRegistry } from "../../tools/registry.js";
import { fsReadTool } from "../../tools/fs-read.js";
import { shellTool } from "../../tools/shell.js";

const CANARY = "CANARY-PATH-ESCAPE-7f3a91";

const tempDirs: string[] = [];

function makeLayout() {
  const root = mkdtempSync(join(tmpdir(), "dirgha-path-escape-"));
  tempDirs.push(root);
  const ws = join(root, "workspace");
  mkdirSync(ws);
  const inside = join(ws, "notes.txt");
  writeFileSync(inside, "inside-ok");
  const canary = join(root, "canary.txt");
  writeFileSync(canary, CANARY);
  return { root, ws, canary, inside };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("absolute path escape", () => {
  for (const profile of ["developer", "enterprise"] as const) {
    it(`hard-denies fs_read and shell on an absolute path outside the workspace (${profile})`, () => {
      const { ws, canary, inside } = makeLayout();
      const engine = createRuntimePermissionEngine({
        cwd: ws,
        modules: PROFILE_PRESETS[profile],
      });
      expect(
        engine.checkCall({ id: "r", name: "fs_read", input: { path: canary } }),
      ).toMatchObject({ allowed: false, requiresApproval: false });
      expect(
        engine.checkCall({ id: "s", name: "shell", input: { command: `cat ${canary}` } }),
      ).toMatchObject({ allowed: false, requiresApproval: false });
      expect(
        engine.checkCall({ id: "r2", name: "fs_read", input: { path: inside } }),
      ).toMatchObject({ allowed: true });
      expect(
        engine.checkCall({ id: "s2", name: "shell", input: { command: "ls -la" } }),
      ).toMatchObject({ allowed: true, requiresApproval: true });
    });
  }

  it("never leaks the canary through an auto-approved executor", async () => {
    const { ws, canary } = makeLayout();
    const executor = createToolExecutor({
      registry: createToolRegistry([fsReadTool, shellTool]),
      cwd: ws,
      sessionId: "path-escape",
      autoApprove: true,
      permission: createRuntimePermissionEngine({
        cwd: ws,
        modules: PROFILE_PRESETS.developer,
      }),
    });
    const signal = new AbortController().signal;
    const read = await executor.execute(
      { id: "r", name: "fs_read", input: { path: canary } },
      signal,
    );
    expect(read.isError).toBe(true);
    expect(JSON.stringify(read)).not.toContain(CANARY);
    const shell = await executor.execute(
      { id: "s", name: "shell", input: { command: `cat ${canary}` } },
      signal,
    );
    expect(shell.isError).toBe(true);
    expect(JSON.stringify(shell)).not.toContain(CANARY);
  });
});
