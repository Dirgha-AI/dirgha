import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadSkills } from "../loader.js";

const tempDirs: string[] = [];

async function sandbox(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-skill-compat-"));
  tempDirs.push(dir);
  await mkdir(join(dir, "home"), { recursive: true });
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function skillMd(name: string, description: string): string {
  return ["---", `name: ${name}`, `description: ${description}`, "---", "", "Body.", ""].join("\n");
}

async function seedSkill(cwd: string, root: string, name: string, description: string) {
  const dir = join(cwd, ...root.split("/"), name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), skillMd(name, description), "utf8");
}

describe("skill compatibility roots", () => {
  it("loads project skills from .agents/skills and .claude/skills", async () => {
    const cwd = await sandbox();
    await seedSkill(cwd, ".agents/skills", "team-conventions", "from .agents/skills");
    await seedSkill(cwd, ".claude/skills", "claude-skill", "from .claude/skills");

    const skills = await loadSkills({ cwd, userHome: join(cwd, "home"), includeBuiltin: false });
    const byName = new Map(skills.map((skill) => [skill.meta.name, skill]));

    expect(byName.get("team-conventions")?.source).toBe("project");
    expect(byName.get("team-conventions")?.meta.description).toBe("from .agents/skills");
    expect(byName.get("claude-skill")?.source).toBe("project");
  });

  it("keeps .dirgha/skills ahead of the compatibility roots", async () => {
    const cwd = await sandbox();
    await seedSkill(cwd, ".dirgha/skills", "team-conventions", "dirgha root");
    await seedSkill(cwd, ".agents/skills", "team-conventions", "agents root");

    const skills = await loadSkills({ cwd, userHome: join(cwd, "home"), includeBuiltin: false });
    const hit = skills.find((skill) => skill.meta.name === "team-conventions");

    expect(hit?.meta.description).toBe("dirgha root");
    expect(skills.filter((skill) => skill.meta.name === "team-conventions")).toHaveLength(1);
  });

  it("loads user skills from ~/.agents/skills and ~/.claude/skills", async () => {
    const cwd = await sandbox();
    await seedSkill(cwd, "home/.agents/skills", "user-agents", "from home .agents/skills");
    await seedSkill(cwd, "home/.claude/skills", "user-claude", "from home .claude/skills");

    const skills = await loadSkills({ cwd, userHome: join(cwd, "home"), includeBuiltin: false });
    const byName = new Map(skills.map((skill) => [skill.meta.name, skill]));

    expect(byName.get("user-agents")?.source).toBe("user");
    expect(byName.get("user-claude")?.source).toBe("user");
  });
});
