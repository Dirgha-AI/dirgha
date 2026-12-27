import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { effectiveAgentTools, parseAgentDefinition } from "../../agents/definitions.js";
import { parseTomlSubset } from "../toml.js";
import {
  applyConfigImport,
  CONFIG_SOURCES,
  parseConfigSources,
  planConfigImport,
  renderConfigImportPlan,
} from "../config.js";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseTomlSubset", () => {
  it("parses tables, dotted keys, strings, arrays, inline tables and comments", () => {
    const parsed = parseTomlSubset(`
# comment
model = "gpt-6.1-sol" # trailing
count = 3
enabled = true

[mcp_servers.fs]
command = "npx"
args = ["-y", "@mcp/server-filesystem", "/tmp"]
env = { API_KEY = "secret", MODE = 'ro' }

[mcp_servers."docs.server"]
url = "https://docs.example.com/mcp"
http_headers = { Authorization = "Bearer tok" }

[agents]
max_concurrent_threads_per_session = 8

[[skipped.array]]
x = 1
`);
    expect(parsed.model).toBe("gpt-6.1-sol");
    expect(parsed.count).toBe(3);
    expect(parsed.enabled).toBe(true);
    const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
    expect(servers.fs).toMatchObject({
      command: "npx",
      args: ["-y", "@mcp/server-filesystem", "/tmp"],
      env: { API_KEY: "secret", MODE: "ro" },
    });
    expect(servers["docs.server"]).toMatchObject({
      url: "https://docs.example.com/mcp",
      http_headers: { Authorization: "Bearer tok" },
    });
    expect((parsed.agents as Record<string, unknown>).max_concurrent_threads_per_session).toBe(8);
    expect(parsed.skipped).toBeUndefined();
  });

  it("parses multi-line strings and dotted keys", () => {
    const parsed = parseTomlSubset(`
developer_instructions = """
Line one
Line two
"""
mcp_servers.x.command = "node"
`);
    expect(parsed.developer_instructions).toBe("Line one\nLine two\n");
    expect((parsed.mcp_servers as Record<string, Record<string, unknown>>).x.command).toBe("node");
  });
});

describe("parseConfigSources", () => {
  it("accepts aliases, lists and all", () => {
    expect(parseConfigSources(undefined)).toBe("all");
    expect(parseConfigSources("all")).toBe("all");
    expect(parseConfigSources("claude-code,codex")).toEqual(["claude", "codex"]);
    expect(parseConfigSources("gemini-cli,windsurf")).toEqual(["gemini", "windsurf"]);
    expect(parseConfigSources("bogus")).toBeNull();
  });
});

describe("planConfigImport — project scope", () => {
  function fixtureProject(): string {
    const cwd = tempDir("dirgha-import-cwd-");
    write(cwd, "CLAUDE.md", "# Claude rules\nAlways run tests.\n");
    write(cwd, "AGENTS.md", "# Agents rules\nKeep diffs small.\n");
    write(cwd, ".cursor/rules/style.mdc", "---\ndescription: style\n---\nUse tabs.\n");
    write(cwd, "GEMINI.md", "Gemini guidance.\n");
    write(
      cwd,
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          fs: { command: "npx", args: ["-y", "@mcp/server-filesystem", "/tmp"], env: { API_KEY: "super-secret" } },
          docs: { type: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer tok-123" } },
        },
      }),
    );
    write(
      cwd,
      ".cursor/mcp.json",
      JSON.stringify({ mcpServers: { fs: { command: "other" }, cursorOnly: { command: "cursor-mcp" } } }),
    );
    write(
      cwd,
      ".codex/config.toml",
      `
[mcp_servers.codexfs]
command = "codex-mcp"
args = ["--stdio"]
env = { TOKEN = "codex-secret" }

[mcp_servers.remote]
url = "https://remote.example.com/mcp"
http_headers = { Authorization = "Bearer codex-tok" }

[mcp_servers.off]
command = "x"
enabled = false
`,
    );
    write(cwd, ".claude/skills/review/SKILL.md", "---\nname: review\ndescription: Review\n---\nReview carefully.\n");
    write(cwd, ".claude/skills/review/notes.md", "extra notes\n");
    write(
      cwd,
      ".claude/agents/reviewer.md",
      "---\nname: reviewer\ndescription: Read-only review\ntools: Read, Grep, Bash, WebFetch\nmodel: sonnet\n---\nReview the diff.\n",
    );
    write(cwd, ".claude/agents/helper.md", "---\ndescription: Helper\n---\nHelp out.\n");
    write(
      cwd,
      ".codex/agents/explorer.toml",
      'name = "explorer"\ndescription = "Explore"\nmodel = "gpt-6-luna"\ndeveloper_instructions = """\nExplore only.\n"""\n',
    );
    write(
      cwd,
      ".claude/commands/fix.md",
      "---\ndescription: Fix an issue\nargument-hint: [file] [note]\n---\nFix $note in $file.\n",
    );
    return cwd;
  }

  it("plans every target without writing anything", () => {
    const cwd = fixtureProject();
    const plan = planConfigImport({ cwd, home: tempDir("dirgha-import-home-") });
    expect(plan.scope).toBe("project");
    expect(plan.sources).toEqual([...CONFIG_SOURCES]);
    expect(existsSync(join(cwd, "DIRGHA.md"))).toBe(false);
    expect(existsSync(join(cwd, ".dirgha"))).toBe(false);

    const byDisplay = Object.fromEntries(plan.files.map((file) => [file.display, file]));
    const instructions = byDisplay["DIRGHA.md"]!;
    expect(instructions.action).toBe("create");
    expect(instructions.kind).toBe("instructions");
    expect(instructions.sources).toHaveLength(4);
    expect(instructions.content).toContain("<!-- dirgha:import-config:start -->");
    expect(instructions.content).toContain("### From CLAUDE.md");
    expect(instructions.content).toContain("Always run tests.");
    expect(instructions.content).toContain("### From AGENTS.md");
    expect(instructions.content).toContain("### From .cursor/rules/style.mdc");
    expect(instructions.content).toContain("### From GEMINI.md");

    const mcp = byDisplay[".mcp.json"]!;
    expect(mcp.action).toBe("update");
    expect(mcp.reason).toContain("fs");
    expect(mcp.mcpServers).toEqual([
      { name: "codexfs", transport: "stdio", envKeys: ["TOKEN"], hasBearerToken: false },
      { name: "cursorOnly", transport: "stdio", envKeys: [], hasBearerToken: false },
      { name: "docs", transport: "http", envKeys: [], hasBearerToken: true },
      { name: "fs", transport: "stdio", envKeys: ["API_KEY"], hasBearerToken: false },
      { name: "remote", transport: "http", envKeys: [], hasBearerToken: true },
    ]);
    const mcpDoc = JSON.parse(mcp.content!) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(mcpDoc.mcpServers.fs).toEqual({
      command: "npx",
      args: ["-y", "@mcp/server-filesystem", "/tmp"],
      env: { API_KEY: "super-secret" },
    });
    expect(mcpDoc.mcpServers.docs).toEqual({
      type: "http",
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer tok-123" },
    });
    expect(mcpDoc.mcpServers.remote).toEqual({
      type: "http",
      url: "https://remote.example.com/mcp",
      bearerToken: "codex-tok",
    });
    expect(mcpDoc.mcpServers.off).toBeUndefined();
    expect(plan.warnings.some((line) => line.includes("disabled in Codex config"))).toBe(true);
    expect(plan.warnings.some((line) => line.includes(".mcp.json is already read by Dirgha natively"))).toBe(true);

    const skill = byDisplay[".dirgha/skills/review/"]!;
    expect(skill.action).toBe("create");
    expect(skill.files?.map((file) => file.rel)).toEqual(["SKILL.md", "notes.md"]);

    const reviewer = byDisplay[".dirgha/agents/reviewer.md"]!;
    expect(reviewer.action).toBe("create");
    expect(reviewer.content).toContain("name: reviewer");
    expect(reviewer.content).toContain("tools: [fs_read, search_grep, shell]");
    expect(reviewer.content).toContain("Review the diff.");
    expect(plan.warnings.some((line) => line.includes("WebFetch"))).toBe(true);
    expect(plan.warnings.some((line) => line.includes("model 'sonnet'"))).toBe(true);

    const helper = byDisplay[".dirgha/agents/helper.md"]!;
    expect(helper.content).toContain("tools: [*]");

    const explorer = byDisplay[".dirgha/agents/explorer.md"]!;
    expect(explorer.content).toContain("name: explorer");
    expect(explorer.content).toContain("Explore only.");
    expect(explorer.content).toContain("tools: [*]");

    const command = byDisplay[".dirgha/commands/fix.md"]!;
    expect(command.content).toContain("arguments: [file, note]");
    expect(command.content).toContain("Fix $note in $file.");
  });

  it("never prints MCP secret values in the text plan", () => {
    const cwd = fixtureProject();
    const plan = planConfigImport({ cwd, home: tempDir("dirgha-import-home-") });
    const text = renderConfigImportPlan(plan);
    expect(text).not.toContain("super-secret");
    expect(text).not.toContain("tok-123");
    expect(text).not.toContain("codex-secret");
    expect(text).not.toContain("codex-tok");
    expect(text).toContain("env: API_KEY");
    expect(text).toContain("bearer");
    expect(text).toContain("Nothing was written");
  });

  it("applies the plan, is idempotent, and respects --force", async () => {
    const cwd = fixtureProject();
    const home = tempDir("dirgha-import-home-");
    const plan = planConfigImport({ cwd, home });
    const result = await applyConfigImport(plan);
    expect(result.written).toContain("DIRGHA.md");
    expect(result.written).toContain(".mcp.json");
    expect(result.written).toContain(".dirgha/skills/review/");
    expect(existsSync(join(cwd, ".dirgha/skills/review/notes.md"))).toBe(true);
    expect(readFileSync(join(cwd, ".dirgha/agents/reviewer.md"), "utf8")).toContain("name: reviewer");

    const second = planConfigImport({ cwd, home });
    const secondByDisplay = Object.fromEntries(second.files.map((file) => [file.display, file]));
    expect(secondByDisplay[".mcp.json"]!.action).toBe("skip");
    expect(secondByDisplay[".mcp.json"]!.reason).toContain("fs");
    for (const [display, file] of Object.entries(secondByDisplay)) {
      if (display !== ".mcp.json") expect(file.action).toBe("unchanged");
    }

    writeFileSync(join(cwd, ".dirgha/agents/reviewer.md"), "edited by hand\n", "utf8");
    writeFileSync(join(cwd, ".dirgha/skills/review/SKILL.md"), "edited skill\n", "utf8");
    const third = planConfigImport({ cwd, home });
    const byDisplay = Object.fromEntries(third.files.map((file) => [file.display, file]));
    expect(byDisplay[".dirgha/agents/reviewer.md"]!.action).toBe("skip");
    expect(byDisplay[".dirgha/agents/reviewer.md"]!.reason).toContain("--force");
    expect(byDisplay[".dirgha/skills/review/"]!.action).toBe("skip");

    const forced = planConfigImport({ cwd, home, force: true });
    const forcedByDisplay = Object.fromEntries(forced.files.map((file) => [file.display, file]));
    expect(forcedByDisplay[".dirgha/agents/reviewer.md"]!.action).toBe("update");
    expect(forcedByDisplay[".dirgha/skills/review/"]!.action).toBe("update");
  });

  it("handles an existing DIRGHA.md: skip without force, append with force, replace the marked block", async () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, "CLAUDE.md", "Claude rule.\n");
    write(cwd, "DIRGHA.md", "# DIRGHA.md\n\nHand-written guidance.\n");

    const skipped = planConfigImport({ cwd, home });
    const skippedFile = skipped.files.find((file) => file.display === "DIRGHA.md")!;
    expect(skippedFile.action).toBe("skip");
    expect(skippedFile.reason).toContain("--force");

    const forced = planConfigImport({ cwd, home, force: true });
    const forcedFile = forced.files.find((file) => file.display === "DIRGHA.md")!;
    expect(forcedFile.action).toBe("update");
    expect(forcedFile.content).toContain("Hand-written guidance.");
    expect(forcedFile.content).toContain("<!-- dirgha:import-config:start -->");
    await applyConfigImport(forced);

    writeFileSync(join(cwd, "CLAUDE.md"), "Claude rule v2.\n", "utf8");
    const updated = planConfigImport({ cwd, home });
    const updatedFile = updated.files.find((file) => file.display === "DIRGHA.md")!;
    expect(updatedFile.action).toBe("update");
    expect(updatedFile.content).toContain("Hand-written guidance.");
    expect(updatedFile.content).toContain("Claude rule v2.");
    expect(updatedFile.content).not.toContain("Claude rule.\n");
    expect(updatedFile.content!.match(/dirgha:import-config:start/g)).toHaveLength(1);
  });

  it("warns when DIRGHA.md would exceed the 8 KB project-memory cap", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, "CLAUDE.md", "x".repeat(9000));
    const plan = planConfigImport({ cwd, home });
    expect(plan.warnings.some((line) => line.includes("8000 bytes"))).toBe(true);
  });

  it("merges into an existing .mcp.json and refuses to clobber a conflicting server without --force", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, ".mcp.json", JSON.stringify({ mcpServers: { fs: { type: "stdio", command: "old" }, keep: { type: "stdio", command: "keep" } } }));
    write(cwd, ".claude/skills/x/SKILL.md", "---\nname: x\n---\nbody\n");
    write(cwd, ".mcp.json", JSON.stringify({ mcpServers: { fs: { type: "stdio", command: "old" }, keep: { type: "stdio", command: "keep" } } }));
    // Add a Claude MCP source in a separate file the importer reads: .cursor/mcp.json
    write(cwd, ".cursor/mcp.json", JSON.stringify({ mcpServers: { fs: { command: "new" }, added: { command: "added" } } }));
    const plan = planConfigImport({ cwd, home, sources: ["cursor"] });
    const mcp = plan.files.find((file) => file.display === ".mcp.json")!;
    expect(mcp.action).toBe("update");
    expect(mcp.reason).toContain("fs");
    const doc = JSON.parse(mcp.content!) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(doc.mcpServers.fs.command).toBe("old");
    expect(doc.mcpServers.keep.command).toBe("keep");
    expect(doc.mcpServers.added.command).toBe("added");

    const forced = planConfigImport({ cwd, home, sources: ["cursor"], force: true });
    const forcedDoc = JSON.parse(forced.files.find((file) => file.display === ".mcp.json")!.content!) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(forcedDoc.mcpServers.fs.command).toBe("new");
  });

  it("skips a malformed existing .mcp.json instead of overwriting it", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, ".mcp.json", "{ not json");
    write(cwd, ".cursor/mcp.json", JSON.stringify({ mcpServers: { a: { command: "a" } } }));
    const plan = planConfigImport({ cwd, home, sources: ["cursor"] });
    const mcp = plan.files.find((file) => file.display === ".mcp.json")!;
    expect(mcp.action).toBe("skip");
    expect(mcp.reason).toContain("not valid JSON");
  });
});

describe("planConfigImport — user scope", () => {
  it("imports user-level skills, agents, commands and MCP into ~/.dirgha", async () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(home, ".claude/CLAUDE.md", "user instructions\n");
    write(home, ".claude/skills/mine/SKILL.md", "---\nname: mine\n---\nbody\n");
    write(home, ".codex/skills/codexskill/SKILL.md", "---\nname: codexskill\n---\nbody\n");
    write(home, ".claude/agents/ua.md", "---\nname: ua\ndescription: User agent\n---\nDo it.\n");
    write(home, ".codex/agents/ux.toml", 'name = "ux"\ndescription = "X"\ndeveloper_instructions = "Go."\n');
    write(home, ".codex/prompts/summarize.md", "---\ndescription: Summarize\n---\nSummarize $ARGUMENTS\n");
    write(home, ".claude.json", JSON.stringify({ mcpServers: { userfs: { command: "user-mcp" } }, projects: {} }));
    write(home, ".codeium/windsurf/mcp_config.json", JSON.stringify({ mcpServers: { wind: { command: "wind-mcp" } } }));

    const plan = planConfigImport({ cwd, home, scope: "user" });
    expect(plan.scope).toBe("user");
    expect(plan.warnings.some((line) => line.includes("user-level instruction files are not imported"))).toBe(true);
    const byDisplay = Object.fromEntries(plan.files.map((file) => [file.display, file]));
    expect(byDisplay["DIRGHA.md"]).toBeUndefined();
    expect(byDisplay[".dirgha/mcp.json"]!.action).toBe("create");
    const mcpDoc = JSON.parse(byDisplay[".dirgha/mcp.json"]!.content!) as Record<string, Record<string, unknown>>;
    expect(mcpDoc.userfs.command).toBe("user-mcp");
    expect(mcpDoc.wind.command).toBe("wind-mcp");
    expect(byDisplay[".dirgha/skills/mine/"]!.action).toBe("create");
    expect(byDisplay[".dirgha/skills/codexskill/"]!.action).toBe("create");
    expect(byDisplay[".dirgha/agents/ua.md"]!.action).toBe("create");
    expect(byDisplay[".dirgha/agents/ux.md"]!.action).toBe("create");
    expect(byDisplay[".dirgha/commands/summarize.md"]!.action).toBe("create");

    const result = await applyConfigImport(plan);
    expect(result.written).toContain(".dirgha/mcp.json");
    expect(existsSync(join(home, ".dirgha/skills/mine/SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".dirgha/commands/summarize.md"))).toBe(true);
    expect(existsSync(join(cwd, ".dirgha"))).toBe(false);
  });
});

describe("planConfigImport — hardening", () => {
  it("keeps an empty or unmapped tool list as no tools and maps * to all tools", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, ".claude/agents/empty.md", "---\nname: empty\ndescription: No tools\ntools: []\n---\nDo nothing.\n");
    write(
      cwd,
      ".claude/agents/unmapped.md",
      "---\nname: unmapped\ndescription: Unmapped\ntools: WebFetch, TodoWrite\n---\nDo it.\n",
    );
    write(cwd, ".claude/agents/all.md", '---\nname: all\ndescription: All\ntools: "*"\n---\nDo everything.\n');
    const plan = planConfigImport({ cwd, home, sources: ["claude"] });
    const byDisplay = Object.fromEntries(plan.files.map((file) => [file.display, file]));
    const empty = byDisplay[".dirgha/agents/empty.md"]!;
    const unmapped = byDisplay[".dirgha/agents/unmapped.md"]!;
    const all = byDisplay[".dirgha/agents/all.md"]!;
    expect(empty.content).not.toContain("tools:");
    expect(unmapped.content).not.toContain("tools:");
    expect(all.content).toContain("tools: [*]");
    expect(plan.warnings.some((line) => line.includes("WebFetch"))).toBe(true);
    const known = ["fs_read", "shell"];
    expect(
      effectiveAgentTools(parseAgentDefinition(empty.content!, "empty.md", "project", known), known),
    ).toEqual([]);
    expect(
      effectiveAgentTools(parseAgentDefinition(unmapped.content!, "unmapped.md", "project", known), known),
    ).toEqual([]);
    expect(effectiveAgentTools(parseAgentDefinition(all.content!, "all.md", "project", known), known)).toEqual([
      "fs_read",
      "shell",
    ]);
  });

  it("replaces symlinked targets instead of writing through them", async () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    const outside = tempDir("dirgha-import-outside-");
    write(outside, "outside.md", "outside content\n");
    write(cwd, "CLAUDE.md", "Claude rule.\n");
    write(cwd, ".claude/skills/review/SKILL.md", "---\nname: review\n---\nReview.\n");
    symlinkSync(join(outside, "outside.md"), join(cwd, "DIRGHA.md"));
    mkdirSync(join(cwd, ".dirgha/skills/review"), { recursive: true });
    symlinkSync(join(outside, "outside.md"), join(cwd, ".dirgha/skills/review/SKILL.md"));
    const plan = planConfigImport({ cwd, home, force: true });
    await applyConfigImport(plan);
    expect(lstatSync(join(cwd, "DIRGHA.md")).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(cwd, ".dirgha/skills/review/SKILL.md")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(cwd, "DIRGHA.md"), "utf8")).toContain("Claude rule.");
    expect(readFileSync(join(outside, "outside.md"), "utf8")).toBe("outside content\n");
  });

  it("preserves unrelated keys in a valid .mcp.json without mcpServers and skips a non-object mcpServers", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, ".mcp.json", JSON.stringify({ $schema: "https://example.com/schema.json", notes: "keep me" }));
    write(cwd, ".cursor/mcp.json", JSON.stringify({ mcpServers: { a: { command: "a" } } }));
    const plan = planConfigImport({ cwd, home, sources: ["cursor"] });
    const mcp = plan.files.find((file) => file.display === ".mcp.json")!;
    expect(mcp.action).toBe("update");
    const doc = JSON.parse(mcp.content!) as Record<string, unknown>;
    expect(doc.$schema).toBe("https://example.com/schema.json");
    expect(doc.notes).toBe("keep me");
    expect((doc.mcpServers as Record<string, unknown>).a).toBeDefined();

    write(cwd, ".mcp.json", JSON.stringify({ mcpServers: [] }));
    const bad = planConfigImport({ cwd, home, sources: ["cursor"] });
    const badMcp = bad.files.find((file) => file.display === ".mcp.json")!;
    expect(badMcp.action).toBe("skip");
    expect(badMcp.reason).toContain("mcpServers");
  });

  it("warns about sources over 1 MiB and never clobbers an oversized existing target", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    const big = 1024 * 1024 + 64;
    write(home, ".claude.json", JSON.stringify({ mcpServers: { big: { command: "x" } }, pad: "x".repeat(big) }));
    const userPlan = planConfigImport({ cwd, home, scope: "user", sources: ["claude"] });
    expect(
      userPlan.warnings.some((line) => line.includes("~/.claude.json") && line.includes("byte limit")),
    ).toBe(true);

    write(cwd, "CLAUDE.md", "Claude rule.\n");
    write(cwd, "DIRGHA.md", "x".repeat(big));
    write(cwd, ".mcp.json", "x".repeat(big));
    write(cwd, ".cursor/mcp.json", JSON.stringify({ mcpServers: { a: { command: "a" } } }));
    const plan = planConfigImport({ cwd, home, sources: ["claude", "cursor"], force: true });
    const byDisplay = Object.fromEntries(plan.files.map((file) => [file.display, file]));
    expect(byDisplay["DIRGHA.md"]!.action).toBe("skip");
    expect(byDisplay["DIRGHA.md"]!.reason).toContain("larger than");
    expect(byDisplay[".mcp.json"]!.action).toBe("skip");
    expect(byDisplay[".mcp.json"]!.reason).toContain("larger than");
  });

  it("warns when two sources define the same agent name and keeps the first", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, ".claude/agents/dup.md", "---\nname: dup\ndescription: Claude dup\n---\nClaude body.\n");
    write(
      cwd,
      ".codex/agents/dup.toml",
      'name = "dup"\ndescription = "Codex dup"\ndeveloper_instructions = "Codex body."\n',
    );
    const plan = planConfigImport({ cwd, home, sources: ["claude", "codex"] });
    const agents = plan.files.filter((file) => file.display === ".dirgha/agents/dup.md");
    expect(agents).toHaveLength(1);
    expect(agents[0]!.content).toContain("Claude body.");
    expect(plan.warnings.some((line) => line.includes("agent 'dup'") && line.includes("ignored"))).toBe(true);
  });

  it("does not corrupt DIRGHA.md when the end marker precedes the start marker", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(cwd, "CLAUDE.md", "Claude rule.\n");
    const original =
      "# DIRGHA.md\n\n<!-- dirgha:import-config:end -->\nprose\n<!-- dirgha:import-config:start -->\n";
    write(cwd, "DIRGHA.md", original);
    const skipped = planConfigImport({ cwd, home });
    const file = skipped.files.find((entry) => entry.display === "DIRGHA.md")!;
    expect(file.action).toBe("skip");
    expect(file.content).toBe(original);
    const forced = planConfigImport({ cwd, home, force: true });
    const forcedFile = forced.files.find((entry) => entry.display === "DIRGHA.md")!;
    expect(forcedFile.content).toContain("prose");
    expect(forcedFile.content).toContain("Claude rule.");
  });

  it("skips targets whose directory path contains a symlink", async () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    const outside = tempDir("dirgha-import-outside-");
    write(cwd, ".claude/skills/s1/SKILL.md", "---\nname: s1\n---\nBody.\n");
    write(cwd, ".claude/agents/a1.md", "---\nname: a1\ndescription: A1\n---\nBody.\n");
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    symlinkSync(outside, join(cwd, ".dirgha/skills"));
    symlinkSync(outside, join(cwd, ".dirgha/agents"));
    const plan = planConfigImport({ cwd, home, sources: ["claude"], force: true });
    const byDisplay = Object.fromEntries(plan.files.map((file) => [file.display, file]));
    expect(byDisplay[".dirgha/skills/s1/"]!.action).toBe("skip");
    expect(byDisplay[".dirgha/skills/s1/"]!.reason).toContain("symlinked directory");
    expect(byDisplay[".dirgha/agents/a1.md"]!.action).toBe("skip");
    expect(byDisplay[".dirgha/agents/a1.md"]!.reason).toContain("symlinked directory");
    const result = await applyConfigImport(plan);
    expect(result.written).toEqual([]);
    expect(existsSync(join(outside, "s1"))).toBe(false);
    expect(existsSync(join(outside, "a1.md"))).toBe(false);
  });

  it("skips user-scope targets when ~/.dirgha is a symlink", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    const outside = tempDir("dirgha-import-outside-");
    write(home, ".claude/skills/s1/SKILL.md", "---\nname: s1\n---\nBody.\n");
    symlinkSync(outside, join(home, ".dirgha"));
    const plan = planConfigImport({ cwd, home, scope: "user", sources: ["claude"] });
    const skill = plan.files.find((file) => file.display === ".dirgha/skills/s1/")!;
    expect(skill.action).toBe("skip");
    expect(skill.reason).toContain("symlinked directory");
  });

  it("treats an existing MCP server with the same settings in a different key order as unchanged", () => {
    const cwd = tempDir("dirgha-import-cwd-");
    const home = tempDir("dirgha-import-home-");
    write(
      cwd,
      ".mcp.json",
      JSON.stringify({ mcpServers: { fs: { args: ["-y", "pkg"], command: "npx", type: "stdio" } } }),
    );
    write(cwd, ".cursor/mcp.json", JSON.stringify({ mcpServers: { fs: { command: "npx", args: ["-y", "pkg"] } } }));
    const plan = planConfigImport({ cwd, home, sources: ["cursor"] });
    const mcp = plan.files.find((file) => file.display === ".mcp.json")!;
    expect(mcp.action).not.toBe("skip");
    expect(mcp.reason).toBeUndefined();
  });
});
