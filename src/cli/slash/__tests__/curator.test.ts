/**
 * /curator dry-run preview + apply tests.
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { curatorCommand } from "../curator.js";
import { curateEntries } from "../../../context/curator.js";
import { createMemoryStore } from "../../../context/memory.js";
import {
  autoMemoryFilePath,
  readAutoMemoryEntries,
  writeAutoMemoryEntries,
} from "../../../context/auto-memory.js";

const memoryDir = join(homedir(), ".dirgha", "memory");

function entryFile(
  id: string,
  type: string,
  name: string,
  description: string,
  body: string,
  updatedAt: string,
): string {
  return [
    "---",
    `id: ${id}`,
    `type: ${type}`,
    `name: ${name}`,
    `description: ${description}`,
    "createdAt: 2026-12-19T09:00:00.000Z",
    `updatedAt: ${updatedAt}`,
    "---",
    "",
    body,
  ].join("\n");
}

async function seedMemoryStore(): Promise<void> {
  await mkdir(memoryDir, { recursive: true });
  await writeFile(
    join(memoryDir, "deploy_old.md"),
    entryFile(
      "deploy_old",
      "project",
      "Deploy",
      "deploy steps",
      "- run tests\n- tag",
      "2026-12-19T09:00:00.000Z",
    ),
    "utf8",
  );
  await writeFile(
    join(memoryDir, "deploy_new.md"),
    entryFile(
      "deploy_new",
      "project",
      "Deploy",
      "deploy steps",
      "- run tests\n- update changelog",
      "2026-12-19T10:00:00.000Z",
    ),
    "utf8",
  );
  await writeFile(
    join(memoryDir, "empty.md"),
    entryFile(
      "empty",
      "user",
      "empty",
      "(no description)",
      "",
      "2026-12-19T09:00:00.000Z",
    ),
    "utf8",
  );
}

const savedMemoryWrites = process.env.DIRGHA_MEMORY_WRITES;

afterEach(async () => {
  if (savedMemoryWrites === undefined) delete process.env.DIRGHA_MEMORY_WRITES;
  else process.env.DIRGHA_MEMORY_WRITES = savedMemoryWrites;
  await rm(join(homedir(), ".dirgha"), { recursive: true, force: true });
});

describe("curateEntries", () => {
  it("prunes empty entries and merges duplicates while preserving unique lines", () => {
    const plan = curateEntries([
      {
        id: "a",
        title: "Build",
        body: "- run tests\n- lint",
        updatedAt: "2026-12-19T09:00:00.000Z",
      },
      {
        id: "b",
        title: "Build",
        body: "- run tests\n- package",
        updatedAt: "2026-12-19T10:00:00.000Z",
      },
      { id: "empty", title: "empty", description: "(no description)", body: "" },
    ]);
    expect(plan.changed).toBe(true);
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]?.id).toBe("b");
    expect(plan.entries[0]?.body).toContain("- run tests");
    expect(plan.entries[0]?.body).toContain("- package");
    expect(plan.entries[0]?.body).toContain("- lint");
    expect(plan.removed.map((r) => r.id).sort()).toEqual(["a", "empty"]);
  });
});

describe("/curator slash command", () => {
  beforeEach(async () => {
    await seedMemoryStore();
  });

  it("previews prune/merge by default without mutating the store", async () => {
    const store = createMemoryStore({ directory: memoryDir, useFtsIndex: false });
    const before = await store.list();
    const oldFile = await readFile(join(memoryDir, "deploy_old.md"), "utf8");

    const output = (await curatorCommand.execute([], {} as never)) ?? "";
    expect(output).toContain("dry run");
    expect(output).toContain("remove empty (empty entry)");
    expect(output).toContain("merge deploy_old into deploy_new");
    expect(output).toContain("/curator --apply");

    const after = await store.list();
    expect(after.map((e) => e.id).sort()).toEqual(before.map((e) => e.id).sort());
    expect(await readFile(join(memoryDir, "deploy_old.md"), "utf8")).toBe(oldFile);
    expect(existsSync(join(memoryDir, "empty.md"))).toBe(true);
  });

  it("applies prune/merge only with --apply", async () => {
    // Memory writes are fail-closed by default; --apply requires the opt-in.
    process.env.DIRGHA_MEMORY_WRITES = "1";
    const output =
      (await curatorCommand.execute(["--apply", "--scope", "store"], {} as never)) ?? "";
    expect(output).toContain("Curator apply");
    expect(output).toContain("remove empty (empty entry)");
    expect(output).toContain("merge deploy_old into deploy_new");

    const store = createMemoryStore({ directory: memoryDir, useFtsIndex: false });
    const after = await store.list();
    expect(after.map((e) => e.id)).toEqual(["deploy_new"]);
    expect(existsSync(join(memoryDir, "deploy_old.md"))).toBe(false);
    expect(existsSync(join(memoryDir, "empty.md"))).toBe(false);
    const merged = await readFile(join(memoryDir, "deploy_new.md"), "utf8");
    expect(merged).toContain("- update changelog");
    expect(merged).toContain("- tag");
  });

  it("curates the project auto-memory file with dry-run and apply", async () => {
    const loc = { cwd: process.cwd(), home: homedir() };
    await writeAutoMemoryEntries(loc, [
      { timestamp: "2026-12-19T09:00:00.000Z", text: "Run smoke gate before tagging" },
      { timestamp: "2026-12-19T10:00:00.000Z", text: "Run smoke gate before tagging" },
    ]);
    const path = autoMemoryFilePath(loc);
    const before = await readFile(path, "utf8");

    const preview = (await curatorCommand.execute(["--scope", "auto"], {} as never)) ?? "";
    expect(preview).toContain("auto memory: 2 -> 1 entries");
    expect(preview).toContain("dry run");
    expect(await readFile(path, "utf8")).toBe(before);

    const applied =
      (await curatorCommand.execute(["--scope", "auto", "--apply"], {} as never)) ?? "";
    expect(applied).toContain("auto memory: 2 -> 1 entries");
    const entries = await readAutoMemoryEntries(loc);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).toBe("Run smoke gate before tagging");
  });
});
