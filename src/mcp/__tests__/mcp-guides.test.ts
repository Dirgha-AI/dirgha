/**
 * Drift guard for docs/mcp-guides.md: the Arniko tool it names is in the
 * native-host tool table, the Savvy tool list matches the Savvy MCP server,
 * and each client config block starts both stdio servers.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guide = readFileSync(join(repoRoot, "docs", "mcp-guides.md"), "utf8");

/** The seven tools `savvy mcp` lists (Dirgha-AI/savvy main). */
const SAVVY_TOOLS = [
  "savvy_observe", "savvy_plan", "savvy_act", "savvy_decide",
  "savvy_stop", "savvy_replay", "savvy_approval",
];

const blocks = (lang: string) =>
  [...guide.matchAll(new RegExp("```" + lang + "\\r?\\n([\\s\\S]*?)```", "g"))].map((m) => m[1]!);
const names = (prefix: string) =>
  [...new Set([...guide.matchAll(new RegExp("`(" + prefix + "[a-z0-9_]+)`", "g"))].map((m) => m[1]!))].sort();

interface OpencodeConfig {
  mcp: Record<string, { type: string; command: string[] }>;
  permission: Record<string, string>;
}

describe("MCP guides", () => {
  it("names the Arniko tools the native host serves", () => {
    const host = readFileSync(join(repoRoot, "crates", "native-host", "src", "lib.rs"), "utf8");
    const arniko = [...new Set([...host.matchAll(/"name":\s*"(arniko_[a-z0-9_]+)"/g)].map((m) => m[1]!))].sort();
    expect(arniko.length).toBeGreaterThan(0);
    expect(names("arniko_")).toEqual(arniko);
  });

  it("lists the Savvy MCP tools", () => {
    expect(names("savvy_")).toEqual([...SAVVY_TOOLS].sort());
  });

  it("ships an opencode config that starts both servers", () => {
    const configs = blocks("json")
      .map((b) => JSON.parse(b) as Record<string, unknown>)
      .filter((v) => "mcp" in v) as unknown as OpencodeConfig[];
    expect(configs).toHaveLength(1);
    expect(configs[0]!.mcp.savvy?.command).toEqual(["savvy", "mcp"]);
    expect(configs[0]!.mcp.arniko?.command).toEqual(["dirgha-native-host", "--mcp"]);
    expect(configs[0]!.permission.savvy_savvy_click).toBe("ask");
  });

  it("ships a Hermes config that starts both servers", () => {
    const [yaml] = blocks("yaml");
    for (const line of ["mcp_servers:", "  savvy:", "    command: savvy", '    args: ["mcp"]',
      "  arniko:", "    command: dirgha-native-host", '    args: ["--mcp"]']) {
      expect(yaml).toContain(line);
    }
  });

  it("ships a Codex config that starts both servers", () => {
    const [toml] = blocks("toml");
    for (const line of ["[mcp_servers.savvy]", 'command = "savvy"', 'args = ["mcp"]',
      "[mcp_servers.arniko]", 'command = "dirgha-native-host"', 'args = ["--mcp"]']) {
      expect(toml).toContain(line);
    }
  });
});
