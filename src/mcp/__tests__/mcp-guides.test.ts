/**
 * Drift guard for docs/mcp-guides.md: the Arniko tool the guide names must be
 * in the native-host tool table, the Savvy tool list must match the Savvy MCP
 * server, and each client config block must parse and start both stdio
 * servers.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const guide = readFileSync(join(repoRoot, "docs", "mcp-guides.md"), "utf8");

/** The seven tools `savvy mcp` lists (Dirgha-AI/savvy main). */
const SAVVY_TOOLS = [
  "savvy_observe",
  "savvy_plan",
  "savvy_act",
  "savvy_decide",
  "savvy_stop",
  "savvy_replay",
  "savvy_approval",
];

function fencedBlocks(language: string): string[] {
  const blocks: string[] = [];
  const fence = new RegExp("```" + language + "\\r?\\n([\\s\\S]*?)```", "g");
  for (const match of guide.matchAll(fence)) blocks.push(match[1]!);
  return blocks;
}

function backtickedNames(prefix: string): string[] {
  const re = new RegExp("`(" + prefix + "[a-z0-9_]+)`", "g");
  return [...new Set([...guide.matchAll(re)].map((match) => match[1]!))].sort();
}

describe("MCP guides", () => {
  it("names exactly the Arniko tools the native host serves", () => {
    const hostSource = readFileSync(
      join(repoRoot, "crates", "native-host", "src", "lib.rs"),
      "utf8",
    );
    const hostArniko = [
      ...new Set(
        [...hostSource.matchAll(/"name":\s*"(arniko_[a-z0-9_]+)"/g)].map(
          (match) => match[1]!,
        ),
      ),
    ].sort();
    expect(hostArniko.length).toBeGreaterThan(0);
    expect(backtickedNames("arniko_")).toEqual(hostArniko);
  });

  it("lists the Savvy MCP tools", () => {
    expect(backtickedNames("savvy_")).toEqual([...SAVVY_TOOLS].sort());
  });

  it("ships an opencode config that starts the Savvy and Arniko servers", () => {
    const configs = fencedBlocks("json")
      .map((block) => JSON.parse(block) as Record<string, unknown>)
      .filter((value) => value && typeof value === "object" && "mcp" in value);
    expect(configs).toHaveLength(1);
    const config = configs[0] as {
      mcp: Record<string, { type: string; command: string[] }>;
      permission: Record<string, string>;
    };
    expect(config.mcp.savvy?.type).toBe("local");
    expect(config.mcp.savvy?.command).toEqual(["savvy", "mcp"]);
    expect(config.mcp.arniko?.command).toEqual(["dirgha-native-host", "--mcp"]);
    expect(config.permission.savvy_savvy_click).toBe("ask");
  });

  it("ships a Hermes config that starts the Savvy and Arniko servers", () => {
    const blocks = fencedBlocks("yaml");
    expect(blocks).toHaveLength(1);
    const yaml = blocks[0]!;
    expect(yaml).toMatch(/^mcp_servers:\r?$/m);
    for (const line of [
      "  savvy:",
      "    command: savvy",
      '    args: ["mcp"]',
      "  arniko:",
      "    command: dirgha-native-host",
      '    args: ["--mcp"]',
    ]) {
      expect(yaml).toContain(line);
    }
  });

  it("ships a Codex config that starts the Savvy and Arniko servers", () => {
    const blocks = fencedBlocks("toml");
    expect(blocks).toHaveLength(1);
    const toml = blocks[0]!;
    for (const line of [
      "[mcp_servers.savvy]",
      'command = "savvy"',
      'args = ["mcp"]',
      "[mcp_servers.arniko]",
      'command = "dirgha-native-host"',
      'args = ["--mcp"]',
    ]) {
      expect(toml).toContain(line);
    }
  });
});
