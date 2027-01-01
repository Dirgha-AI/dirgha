import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentDefinitionExistsError,
  createAgentDefinition,
  renderAgentDefinition,
} from "../create.js";
import { loadAgentDefinitions } from "../definitions.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-agent-create-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("createAgentDefinition", () => {
  it("writes a project agent that the loader reads back", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    const created = await createAgentDefinition({
      name: "reviewer",
      description: "Read-only code review",
      prompt: "You review code. Report findings only.",
      model: "deepseek/deepseek-v4.1-flash-1214",
      tools: ["fs_read", "search_grep"],
      deny: ["shell"],
      mode: "subagent",
      cwd,
      userHome: home,
    });

    expect(created.path).toBe(join(cwd, ".dirgha", "agents", "reviewer.md"));
    expect(created.source).toBe("project");
    const text = await readFile(created.path, "utf8");
    expect(text).toContain('name: "reviewer"');

    const loaded = await loadAgentDefinitions({ cwd, userHome: home });
    expect(loaded.errors).toEqual([]);
    const agent = loaded.agents.find((a) => a.name === "reviewer");
    expect(agent?.description).toBe("Read-only code review");
    expect(agent?.tools).toEqual({ allow: ["fs_read", "search_grep"], deny: ["shell"] });
    expect(agent?.mode).toBe("subagent");
    expect(agent?.prompt).toContain("You review code.");
  });

  it("writes user-scope agents under the user home", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    const created = await createAgentDefinition({
      name: "triager",
      description: "Triage incoming issues",
      prompt: "Label and summarise issues.",
      scope: "user",
      cwd,
      userHome: home,
    });
    expect(created.path).toBe(join(home, ".dirgha", "agents", "triager.md"));
  });

  it("refuses to overwrite an existing definition unless forced", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    await createAgentDefinition({
      name: "reviewer",
      description: "First",
      prompt: "First prompt.",
      cwd,
      userHome: home,
    });

    await expect(
      createAgentDefinition({
        name: "reviewer",
        description: "Second",
        prompt: "Second prompt.",
        cwd,
        userHome: home,
      }),
    ).rejects.toBeInstanceOf(AgentDefinitionExistsError);

    const forced = await createAgentDefinition({
      name: "reviewer",
      description: "Second",
      prompt: "Second prompt.",
      cwd,
      userHome: home,
      force: true,
    });
    expect(forced.definition.description).toBe("Second");
  });

  it("rejects invalid input before writing anything", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    await expect(
      createAgentDefinition({
        name: "bad name!",
        description: "x",
        prompt: "x",
        cwd,
        userHome: home,
      }),
    ).rejects.toThrow(/invalid agent name/);

    await expect(
      createAgentDefinition({
        name: "reviewer",
        description: "x",
        prompt: "x",
        tools: ["not_a_real_tool"],
        cwd,
        userHome: home,
        knownTools: ["fs_read"],
      }),
    ).rejects.toThrow(/not_a_real_tool/);
  });
});

describe("renderAgentDefinition", () => {
  it("keeps the prompt body out of the frontmatter", () => {
    const text = renderAgentDefinition({
      name: "reviewer",
      description: "Read-only code review",
      prompt: "Line one.\nLine two.",
    });
    const [frontmatter, ...rest] = text.split("---\n");
    expect(frontmatter?.trim()).toBe("");
    expect(rest.join("---\n")).toContain("Line one.\nLine two.");
    expect(rest[0]).toContain('name: "reviewer"');
  });
});
