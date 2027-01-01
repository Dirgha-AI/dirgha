import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadCustomCommands } from "../commands.js";

const tempDirs: string[] = [];

async function sandbox(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-command-nesting-"));
  tempDirs.push(dir);
  await mkdir(join(dir, "home"), { recursive: true });
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function seedCommand(cwd: string, relative: string, name: string) {
  const file = join(cwd, ".dirgha", "commands", relative);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    ["---", `name: ${name}`, `description: ${name} command`, "---", `Run ${name}.`, ""].join("\n"),
    "utf8",
  );
}

describe("nested command directories", () => {
  it("loads commands nested up to three directories below .dirgha/commands", async () => {
    const cwd = await sandbox();
    await seedCommand(cwd, "fix.md", "fix");
    await seedCommand(cwd, "frontend/build.md", "build-ui");
    await seedCommand(cwd, "frontend/ui/buttons/primary.md", "primary-button");

    const { commands, errors } = await loadCustomCommands({
      cwd,
      userHome: join(cwd, "home"),
    });

    expect(commands.map((command) => command.name)).toEqual([
      "build-ui",
      "fix",
      "primary-button",
    ]);
    expect(errors).toEqual([]);
  });
});
