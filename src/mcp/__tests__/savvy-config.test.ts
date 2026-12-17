/**
 * P0-3: the ~/.dirgha/mcp.json entry for Savvy must parse and its per-server
 * timeout must survive loadMcpConfig.
 *
 * `mcp.json.example` lives in the patch package, not in this repository, so
 * its exact content is mirrored here as EXAMPLE. Keep the two in sync.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerEntry } from "../mcp-config.js";

const state = vi.hoisted(() => ({ home: "" }));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => state.home };
});

// Exact content of dirgha-p0/mcp.json.example.
const EXAMPLE: Record<string, McpServerEntry> = {
  savvy: {
    type: "stdio",
    command: "savvy",
    args: ["mcp"],
    timeoutMs: 120000,
    env: {
      SAVVY_MODE: "dry-run",
    },
  },
};

const homes: string[] = [];

afterAll(async () => {
  await Promise.all(
    homes.map((home) => rm(home, { recursive: true, force: true })),
  );
});

describe("Savvy MCP config entry", () => {
  it("is a stdio server with a 120 s timeout", () => {
    const savvy = EXAMPLE.savvy;
    expect(savvy?.type).toBe("stdio");
    expect(savvy?.command).toBe("savvy");
    expect(savvy?.args).toEqual(["mcp"]);
    expect(savvy?.timeoutMs).toBe(120000);
    expect(savvy?.env?.SAVVY_MODE).toBe("dry-run");
  });

  it("loadMcpConfig keeps timeoutMs from ~/.dirgha/mcp.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-mcp-config-"));
    homes.push(home);
    state.home = home;
    await mkdir(join(home, ".dirgha"), { recursive: true });
    await writeFile(
      join(home, ".dirgha", "mcp.json"),
      JSON.stringify(EXAMPLE, null, 2),
      "utf8",
    );

    // Imported after state.home is set: the config path is resolved at load.
    const { loadMcpConfig } = await import("../mcp-config.js");
    const entries = await loadMcpConfig();

    expect(entries.savvy).toMatchObject({
      type: "stdio",
      command: "savvy",
      args: ["mcp"],
      timeoutMs: 120000,
      env: { SAVVY_MODE: "dry-run" },
    });
  });
});
