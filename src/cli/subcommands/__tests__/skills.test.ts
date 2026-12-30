import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { skillsSubcommand } from "../skills.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const userSkills = () => join(homedir(), ".dirgha", "skills");
const dirs: string[] = [];

const SKILL = `---
name: demo-skill
description: Demo skill for the CLI test
version: 1.0.0
---
# Demo skill

Do the demo thing.
`;

async function seedSkill(name = "demo-skill"): Promise<void> {
  const dir = join(userSkills(), name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), SKILL.replace("demo-skill", name), "utf8");
}

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(userSkills(), { recursive: true, force: true });
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("dirgha skills", () => {
  it("prints usage and the search roots", async () => {
    const help = await capture(() => skillsSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(help.code).toBe(0);
    expect(help.out).toContain("dirgha skills install");

    const where = await capture(() => skillsSubcommand.run(["where"], { cwd: process.cwd() }));
    expect(where.code).toBe(0);
    expect(where.out).toContain("~/.dirgha/skills");
    expect(where.out).toContain("project");
  });

  it("lists and shows a skill loaded from the user directory", async () => {
    await seedSkill();
    const listed = await capture(() => skillsSubcommand.run(["list"], { cwd: process.cwd() }));
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("demo-skill");
    expect(listed.out).toContain("Demo skill for the CLI test");

    const shown = await capture(() => skillsSubcommand.run(["show", "demo-skill"], { cwd: process.cwd() }));
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("Do the demo thing.");
    expect(shown.out).toContain("version:     1.0.0");
  });

  it("returns usage errors for missing names and unknown actions", async () => {
    const missingShow = await capture(() => skillsSubcommand.run(["show"], { cwd: process.cwd() }));
    expect(missingShow.code).toBe(2);
    expect(missingShow.err).toContain("Missing name.");

    const notFound = await capture(() =>
      skillsSubcommand.run(["show", "nope"], { cwd: process.cwd() }),
    );
    expect(notFound.code).toBe(1);
    expect(notFound.err).toContain('Skill "nope" not found.');

    const unknown = await capture(() => skillsSubcommand.run(["frobnicate"], { cwd: process.cwd() }));
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('Unknown subcommand "frobnicate"');
  });

  it("installs a local skill directory and uninstalls it", async () => {
    const source = await mkdtemp(join(tmpdir(), "dirgha-skill-src-"));
    dirs.push(source);
    await writeFile(join(source, "SKILL.md"), SKILL.replace("demo-skill", "local-skill"), "utf8");

    const installed = await capture(() =>
      skillsSubcommand.run(["install", source, "local-skill"], { cwd: process.cwd() }),
    );
    expect(installed.code).toBe(0);
    expect(installed.out).toContain("installed local-skill");
    await expect(stat(join(userSkills(), "local-skill", "SKILL.md"))).resolves.toBeTruthy();

    const again = await capture(() =>
      skillsSubcommand.run(["install", source, "local-skill"], { cwd: process.cwd() }),
    );
    expect(again.code).toBe(1);
    expect(again.err).toContain("already installed");

    const uninstalled = await capture(() =>
      skillsSubcommand.run(["uninstall", "local-skill"], { cwd: process.cwd() }),
    );
    expect(uninstalled.code).toBe(0);
    expect(uninstalled.out).toContain("uninstalled local-skill");
  });

  it("refuses installs with a suspicious name or a dash-prefixed source", async () => {
    const badName = await capture(() =>
      skillsSubcommand.run(["install", "/tmp/x", "../bad"], { cwd: process.cwd() }),
    );
    expect(badName.code).toBe(2);
    expect(badName.err).toContain("Invalid skill name");

    const dash = await capture(() =>
      skillsSubcommand.run(["install", "--upload-pack=evil"], { cwd: process.cwd() }),
    );
    expect(dash.code).toBe(2);
    expect(dash.err).toContain('Refusing URL that starts with "-"');
  });

  it("audits installed skills and reports totals", async () => {
    await seedSkill();
    const { code, out } = await capture(() => skillsSubcommand.run(["audit"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("demo-skill");
    expect(out).toContain("totals:");
  });
});
