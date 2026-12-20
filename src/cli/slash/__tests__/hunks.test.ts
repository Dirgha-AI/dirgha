import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unifiedDiff } from "../../../tools/diff.js";
import { hunksCommand } from "../hunks.js";

const BEFORE = "alpha\nbravo\ncharlie\n";
const AFTER = "alpha\nBRAVO\ncharlie\n";
const PATCH = unifiedDiff(BEFORE, AFTER, {
  context: 1,
  fromLabel: "a/notes.txt",
  toLabel: "b/notes.txt",
});

const dirs: string[] = [];

async function patchFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-hunks-slash-"));
  dirs.push(dir);
  const file = join(dir, "notes.patch");
  await writeFile(file, PATCH, "utf8");
  return file;
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("/hunks", () => {
  it("lists hunks from a patch file", async () => {
    const output = (await hunksCommand.execute([await patchFile(), "--list"], {} as never)) ?? "";
    expect(output).toContain("1 hunk(s):");
    expect(output).toMatch(/1:[0-9a-f]{12}/);
  });

  it("prints usage for unknown options", async () => {
    const output = (await hunksCommand.execute(["--nope"], {} as never)) ?? "";
    expect(output).toContain("unknown option: --nope");
    expect(output).toContain("usage: dirgha hunks");
  });

  it("is registered in the builtin slash command set", async () => {
    const { builtinSlashCommands } = await import("../index.js");
    expect(builtinSlashCommands.some((c) => c.name === "hunks")).toBe(true);
  });
});
