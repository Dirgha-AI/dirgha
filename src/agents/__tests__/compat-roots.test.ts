import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgentDefinitions } from "../definitions.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-agent-compat-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function definition(name: string, description: string): string {
  return [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    `You are ${name}.`,
    "",
  ].join("\n");
}

async function writeAgent(root: string, name: string, description: string): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, `${name}.md`), definition(name, description), "utf8");
}

describe("agent definition compatibility roots", () => {
  it("loads agents from .opencode/agents and ~/.config/opencode/agents", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    await writeAgent(join(cwd, ".opencode", "agents"), "reviewer", "OpenCode project agent");
    await writeAgent(join(home, ".config", "opencode", "agents"), "helper", "OpenCode user agent");

    const loaded = await loadAgentDefinitions({ cwd, userHome: home });
    expect(loaded.errors).toEqual([]);
    expect(loaded.agents.map((a) => a.name)).toEqual(["helper", "reviewer"]);
    expect(loaded.agents.find((a) => a.name === "reviewer")?.source).toBe("project");
    expect(loaded.agents.find((a) => a.name === "helper")?.source).toBe("user");
  });

  it("prefers .dirgha over .opencode on a name clash without a duplicate error", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    await writeAgent(join(cwd, ".opencode", "agents"), "reviewer", "From OpenCode");
    await writeAgent(join(cwd, ".dirgha", "agents"), "reviewer", "From Dirgha");

    const loaded = await loadAgentDefinitions({ cwd, userHome: home });
    expect(loaded.errors).toEqual([]);
    const reviewer = loaded.agents.find((a) => a.name === "reviewer");
    expect(reviewer?.description).toBe("From Dirgha");
    expect(reviewer?.path).toBe(join(cwd, ".dirgha", "agents", "reviewer.md"));
  });

  it("still reports a duplicate inside the native directory", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    await writeAgent(join(cwd, ".dirgha", "agents"), "reviewer", "First");
    await mkdir(join(cwd, ".dirgha", "agents"), { recursive: true });
    await writeFile(
      join(cwd, ".dirgha", "agents", "reviewer-copy.md"),
      definition("reviewer", "Second copy"),
      "utf8",
    );

    const loaded = await loadAgentDefinitions({ cwd, userHome: home });
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]?.message).toMatch(/duplicate agent name/);
  });
});
