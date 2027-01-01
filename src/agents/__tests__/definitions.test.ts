import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_AGENTS,
  agentsForMode,
  effectiveAgentTools,
  findAgentDefinition,
  loadAgentDefinitions,
  parseAgentDefinition,
  permissionFor,
  resolveAgentProfile,
  subagentPermission,
} from "../definitions.js";

const KNOWN = ["fs_read", "fs_write", "fs_edit", "shell", "search_grep", "git"];

function agentFile(overrides: Record<string, string> = {}, body = "Review the diff."): string {
  const fields = {
    name: "reviewer",
    description: "Read-only code review",
    ...overrides,
  };
  return `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n${body}\n`;
}

describe("parseAgentDefinition", () => {
  it("parses name, description, model, nested tool policy and prompt", () => {
    const definition = parseAgentDefinition(
      agentFile({
        model: "deepseek/deepseek-v4.1-flash-1214",
        tools: "\n  allow: [fs_read, search_grep]\n  deny: [shell]",
      }),
      "/repo/.dirgha/agents/reviewer.md",
      "project",
      KNOWN,
    );
    expect(definition.name).toBe("reviewer");
    expect(definition.description).toBe("Read-only code review");
    expect(definition.model).toBe("deepseek/deepseek-v4.1-flash-1214");
    expect(definition.tools).toEqual({ allow: ["fs_read", "search_grep"], deny: ["shell"] });
    expect(definition.prompt).toBe("Review the diff.");
    expect(definition.source).toBe("project");
  });

  it("defaults the name to the file basename", () => {
    const text = `---\ndescription: No explicit name\n---\nDo the thing.\n`;
    const definition = parseAgentDefinition(text, "/x/agents/helper.md", "user", KNOWN);
    expect(definition.name).toBe("helper");
  });

  it("accepts a flat tool list as the allow list", () => {
    const definition = parseAgentDefinition(
      agentFile({ tools: "[fs_read, search_grep]" }),
      "/x/a.md",
      "project",
      KNOWN,
    );
    expect(definition.tools).toEqual({ allow: ["fs_read", "search_grep"], deny: [] });
  });

  it("refuses unknown tools", () => {
    expect(() =>
      parseAgentDefinition(agentFile({ tools: "[fs_read, teleport]" }), "/x/a.md", "project", KNOWN),
    ).toThrow(/unknown tool "teleport" in tools\.allow/);
  });

  it("refuses unknown tools in deny too", () => {
    expect(() =>
      parseAgentDefinition(
        agentFile({ tools: "\n  deny: [mind_control]" }),
        "/x/a.md",
        "project",
        KNOWN,
      ),
    ).toThrow(/unknown tool "mind_control" in tools\.deny/);
  });

  it("is deny-by-default when tools is omitted", () => {
    const definition = parseAgentDefinition(agentFile(), "/x/a.md", "project", KNOWN);
    expect(definition.tools).toEqual({ allow: [], deny: [] });
    expect(effectiveAgentTools(definition, KNOWN)).toEqual([]);
  });

  it("lets deny win over allow and expands *", () => {
    const definition = parseAgentDefinition(
      agentFile({ tools: "\n  allow: ['*']\n  deny: [shell, git]" }),
      "/x/a.md",
      "project",
      KNOWN,
    );
    expect(effectiveAgentTools(definition, KNOWN)).toEqual([
      "fs_edit",
      "fs_read",
      "fs_write",
      "search_grep",
    ]);
  });

  it("reports malformed frontmatter with a document line number", () => {
    const text = `---\nname: broken\noops\n---\nbody\n`;
    expect(() => parseAgentDefinition(text, "/x/a.md", "project")).toThrow(
      /line 3: expected "key: value"/,
    );
  });

  it("rejects a file without frontmatter", () => {
    expect(() => parseAgentDefinition("just a prompt\n", "/x/a.md", "project")).toThrow(
      /missing frontmatter/,
    );
  });

  it("requires description", () => {
    const text = `---\nname: x\n---\nbody\n`;
    expect(() => parseAgentDefinition(text, "/x/a.md", "project")).toThrow(/description/);
  });

  it("requires a prompt body or prompt field", () => {
    const text = `---\nname: x\ndescription: d\n---\n`;
    expect(() => parseAgentDefinition(text, "/x/a.md", "project")).toThrow(/missing prompt/);
  });

  it("falls back to a prompt frontmatter field", () => {
    const text = `---\nname: x\ndescription: d\nprompt: One-line role.\n---\n`;
    expect(parseAgentDefinition(text, "/x/a.md", "project").prompt).toBe("One-line role.");
  });

  it("rejects an invalid agent name", () => {
    expect(() => parseAgentDefinition(agentFile({ name: "bad name!" }), "/x/a.md", "project")).toThrow(
      /invalid agent name/,
    );
  });
});

describe("loadAgentDefinitions", () => {
  it("loads user and project agents with project winning on name", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-agents-"));
    const cwd = join(root, "project");
    const home = join(root, "home");
    await mkdir(join(cwd, ".dirgha", "agents"), { recursive: true });
    await mkdir(join(home, ".dirgha", "agents"), { recursive: true });
    await writeFile(
      join(home, ".dirgha", "agents", "reviewer.md"),
      agentFile({ description: "User reviewer" }),
    );
    await writeFile(
      join(cwd, ".dirgha", "agents", "reviewer.md"),
      agentFile({ description: "Project reviewer" }),
    );
    await writeFile(join(cwd, ".dirgha", "agents", "helper.md"), agentFile({ name: "helper" }));

    const { agents, errors } = await loadAgentDefinitions({ cwd, userHome: home, knownTools: KNOWN });
    expect(errors).toEqual([]);
    expect(agents.map((a) => a.name)).toEqual(["helper", "reviewer"]);
    expect(findAgentDefinition(agents, "REVIEW")?.description).toBe("Project reviewer");
  });

  it("collects errors from bad files without dropping good ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-agents-"));
    const cwd = join(root, "project");
    await mkdir(join(cwd, ".dirgha", "agents"), { recursive: true });
    await writeFile(join(cwd, ".dirgha", "agents", "good.md"), agentFile({ name: "good" }));
    await writeFile(join(cwd, ".dirgha", "agents", "bad.md"), "no frontmatter\n");

    const { agents, errors } = await loadAgentDefinitions({ cwd, userHome: join(root, "home") });
    expect(agents.map((a) => a.name)).toEqual(["good"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.path).toContain("bad.md");
  });

  it("returns empty results when no directories exist", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-agents-"));
    const result = await loadAgentDefinitions({ cwd: root, userHome: join(root, "home") });
    expect(result).toEqual({ agents: [], errors: [] });
  });

  it("keeps the full error detail (including colons) per file", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-agents-"));
    const cwd = join(root, "project");
    await mkdir(join(cwd, ".dirgha", "agents"), { recursive: true });
    await writeFile(
      join(cwd, ".dirgha", "agents", "bad.md"),
      agentFile({ tools: "[teleport]" }),
    );
    const { errors } = await loadAgentDefinitions({
      cwd,
      userHome: join(root, "home"),
      knownTools: KNOWN,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unknown tool "teleport" in tools.allow');
    expect(errors[0]!.message).toContain("known tools:");
  });
});

describe("findAgentDefinition", () => {
  const make = (name: string) =>
    parseAgentDefinition(agentFile({ name }), `/x/${name}.md`, "project");

  it("matches case-insensitively and accepts a unique prefix", () => {
    const agents = [make("reviewer"), make("tester")];
    expect(findAgentDefinition(agents, "REVIEWER")?.name).toBe("reviewer");
    expect(findAgentDefinition(agents, "test")?.name).toBe("tester");
  });

  it("refuses to guess between ambiguous prefixes", () => {
    const agents = [make("review-a"), make("review-b")];
    expect(findAgentDefinition(agents, "review")).toBeUndefined();
    expect(findAgentDefinition(agents, "review-a")?.name).toBe("review-a");
    expect(findAgentDefinition(agents, "nope")).toBeUndefined();
  });
});

describe("agent mode, permissions and launch metadata", () => {
  it("parses mode, permissions, steps, hidden, color, disabled and request", () => {
    const definition = parseAgentDefinition(
      agentFile({
        mode: "subagent",
        tools: "[fs_read, shell]",
        permissions: "\n  shell: deny\n  subagent.explore: allow\n  subagent.general: deny",
        steps: "5",
        hidden: "true",
        color: "#00ff00",
        disabled: "false",
        request: "low-latency",
      }),
      "/x/a.md",
      "project",
      KNOWN,
    );
    expect(definition.mode).toBe("subagent");
    expect(definition.permissions).toEqual({
      shell: "deny",
      "subagent.explore": "allow",
      "subagent.general": "deny",
    });
    expect(definition.steps).toBe(5);
    expect(definition.hidden).toBe(true);
    expect(definition.color).toBe("#00ff00");
    expect(definition.disabled).toBe(false);
    expect(definition.request).toBe("low-latency");
    expect(permissionFor(definition.permissions, "shell")).toBe("deny");
  });

  it("defaults mode to all and the flags to false when omitted", () => {
    const definition = parseAgentDefinition(agentFile(), "/x/a.md", "project", KNOWN);
    expect(definition.mode).toBe("all");
    expect(definition.permissions).toEqual({});
    expect(definition.hidden).toBe(false);
    expect(definition.disabled).toBe(false);
  });

  it("refuses an unknown mode", () => {
    expect(() =>
      parseAgentDefinition(agentFile({ mode: "background" }), "/x/a.md", "project", KNOWN),
    ).toThrow(/invalid mode "background": expected primary, subagent or all/);
  });

  it("refuses a malformed permission decision and an unknown tool", () => {
    expect(() =>
      parseAgentDefinition(agentFile({ permissions: "\n  shell: maybe" }), "/x/a.md", "project", KNOWN),
    ).toThrow(/invalid permission for "shell"/);
    expect(() =>
      parseAgentDefinition(agentFile({ permissions: "\n  teleport: deny" }), "/x/a.md", "project", KNOWN),
    ).toThrow(/unknown tool "teleport" in permissions/);
  });

  it("refuses a non-positive or fractional steps budget", () => {
    expect(() =>
      parseAgentDefinition(agentFile({ steps: "0" }), "/x/a.md", "project", KNOWN),
    ).toThrow(/steps must be a positive integer/);
    expect(() =>
      parseAgentDefinition(agentFile({ steps: "2.5" }), "/x/a.md", "project", KNOWN),
    ).toThrow(/steps must be a positive integer/);
  });

  it("resolves subagent launch permission: exact id, then * then blanket", () => {
    expect(subagentPermission(undefined, "explore")).toBe("allow");
    expect(subagentPermission({ "subagent.explore": "deny" }, "explore")).toBe("deny");
    expect(subagentPermission({ "subagent.explore": "deny" }, "general")).toBe("allow");
    expect(subagentPermission({ "subagent.*": "deny", "subagent.general": "allow" }, "general")).toBe("allow");
    expect(subagentPermission({ "subagent.*": "deny" }, "explore")).toBe("deny");
    expect(subagentPermission({ subagent: "deny" }, "explore")).toBe("deny");
  });
});

describe("built-in agents", () => {
  it("ships build, plan, explore, general and the three hidden maintenance agents", () => {
    expect(BUILTIN_AGENTS.map((agent) => agent.name).sort()).toEqual([
      "build",
      "compaction",
      "explore",
      "general",
      "plan",
      "summary",
      "title",
    ]);
    const byName = new Map(BUILTIN_AGENTS.map((agent) => [agent.name, agent]));
    expect(byName.get("build")?.mode).toBe("primary");
    expect(byName.get("plan")?.mode).toBe("primary");
    expect(byName.get("explore")?.mode).toBe("subagent");
    expect(byName.get("general")?.mode).toBe("subagent");
    expect(byName.get("title")?.hidden).toBe(true);
  });

  it("explore has no write tool and cannot spawn; general can", () => {
    const known = ["fs_read", "fs_write", "shell", "search_grep", "task"];
    const explore = resolveAgentProfile("explore");
    expect(explore).toBeDefined();
    expect(effectiveAgentTools(explore!, known)).toEqual(["fs_read", "search_grep"]);
    const general = resolveAgentProfile("general");
    expect(effectiveAgentTools(general!, known)).toContain("task");
  });

  it("lists agents by mode and leaves hidden maintenance profiles out by default", () => {
    expect(agentsForMode("primary").map((agent) => agent.name)).toEqual(["build", "plan"]);
    expect(agentsForMode("subagent").map((agent) => agent.name)).toEqual(["explore", "general"]);
    expect(agentsForMode("subagent", [], { includeHidden: true }).map((agent) => agent.name)).toEqual([
      "compaction",
      "explore",
      "general",
      "summary",
      "title",
    ]);
  });

  it("a custom definition overrides a built-in of the same name", () => {
    const custom = parseAgentDefinition(
      agentFile({ name: "explore", description: "My explore", tools: "[fs_read]" }),
      "/x/explore.md",
      "project",
      KNOWN,
    );
    const profile = resolveAgentProfile("explore", [custom]);
    expect(profile?.description).toBe("My explore");
    expect(profile?.tools.allow).toEqual(["fs_read"]);
  });
});
