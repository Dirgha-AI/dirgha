/* Licensed under the Apache License, Version 2.0. */
/**
 * Opt-in live Dirgha <-> Savvy integration test (skipped in CI).
 *
 * Spawns the real Savvy MCP stdio server through Dirgha's own loader and
 * bridge, then drives `savvy_policy_check`. Enable it with a Savvy checkout:
 *
 *   SAVVY_SRC=/path/to/savvy/src npx vitest run \
 *     src/mcp/__tests__/savvy-live-e2e.test.ts --config vitest.offline.config.ts
 *
 * `SAVVY_PYTHON` overrides the interpreter (default `python3`).
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMcpServers, type LoadedMcp } from "../loader.js";

const savvySrc = process.env.SAVVY_SRC;
const python = process.env.SAVVY_PYTHON ?? "python3";
const live = Boolean(savvySrc);

describe.skipIf(!live)("live Savvy MCP server through the Dirgha bridge", () => {
  let tempDir = "";
  let loaded: LoadedMcp | undefined;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "dirgha-savvy-live-"));
    const wrapper = join(tempDir, "savvy");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${python} -m savvy.cli "$@"\n`, { mode: 0o755 });
    chmodSync(wrapper, 0o755);
    loaded = await loadMcpServers({
      savvy: {
        command: wrapper,
        args: ["mcp"],
        env: {
          PYTHONPATH: savvySrc!,
          HOME: tempDir,
          SAVVY_HOME: join(tempDir, "savvy-home"),
        },
        timeoutMs: 60_000,
      },
    });
  }, 90_000);

  afterAll(async () => {
    await loaded?.shutdown();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("loads the twelve Savvy tools without doubling their prefix", () => {
    const names = (loaded?.tools ?? []).map((tool) => tool.name);
    expect(names).toHaveLength(12);
    expect(names).toContain("savvy_policy_check");
    expect(names).toContain("savvy_act");
    expect(names.filter((name) => name.startsWith("savvy_savvy_"))).toEqual([]);
  });

  it("blocks a destructive script action through the real server", async () => {
    const tool = loaded?.tools.find((candidate) => candidate.name === "savvy_policy_check");
    expect(tool).toBeDefined();
    const result = await tool!.execute(
      { action: { kind: "script", text: "rm -rf /tmp/xyz" } },
      {} as never,
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain('"decision":"Block"');
  });

  it("fails closed on a malformed action instead of returning Allow", async () => {
    const tool = loaded?.tools.find((candidate) => candidate.name === "savvy_policy_check");
    expect(tool).toBeDefined();
    const result = await tool!.execute({ action: "rm -rf /tmp/xyz" }, {} as never);
    expect(result.content).not.toContain('"decision":"Allow"');
    expect(
      result.isError === true ||
        result.content.includes("-32602") ||
        result.content.includes("action must be an object"),
    ).toBe(true);
  });
});
