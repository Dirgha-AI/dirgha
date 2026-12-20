import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  effectiveAgentTools,
  findAgentDefinition,
  loadAgentDefinitions,
  parseAgentDefinition,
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
