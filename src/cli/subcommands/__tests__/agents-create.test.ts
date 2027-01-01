/**
 * `dirgha agents create <name>` — writes a definition file that shows up
 * in `dirgha agents list`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgents } from "../agents.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-agents-create-cli-"));
  dirs.push(dir);
  return dir;
}

async function capture(
  run: () => Promise<number>,
): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  try {
    const code = await run();
    return { code, out: out.join("") };
  } finally {
    spy.mockRestore();
  }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("dirgha agents create", () => {
  it("creates a definition, lists it, and refuses a second create without --force", async () => {
    const cwd = await tempDir();
    const created = await capture(() =>
      runAgents(
        [
          "create",
          "reviewer",
          "--description",
          "Read-only code review",
          "--model",
          "deepseek/deepseek-v4.1-flash-1214",
          "--tools",
          "fs_read,search_grep",
          "--deny",
          "shell",
          "--mode",
          "subagent",
          "--json",
        ],
        { cwd },
      ),
    );
    expect(created.code).toBe(0);
    const payload = JSON.parse(created.out) as {
      ok: boolean;
      name: string;
      path: string;
      tools: string[];
      deny: string[];
    };
    expect(payload.ok).toBe(true);
    expect(payload.name).toBe("reviewer");
    expect(payload.path).toBe(join(cwd, ".dirgha", "agents", "reviewer.md"));
    expect(payload.tools).toEqual(["fs_read", "search_grep"]);
    expect(payload.deny).toEqual(["shell"]);

    const text = await readFile(payload.path, "utf8");
    expect(text).toContain("You are reviewer. Read-only code review");

    const listed = await capture(() => runAgents(["list", "--json"], { cwd }));
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("reviewer");

    const again = await capture(() =>
      runAgents(["create", "reviewer", "--description", "Another"], { cwd }),
    );
    expect(again.code).toBe(1);
    expect(again.out).toMatch(/already exists/);

    const forced = await capture(() =>
      runAgents(["create", "reviewer", "--description", "Another", "--force"], { cwd }),
    );
    expect(forced.code).toBe(0);
  });

  it("explains what is missing when --description is absent", async () => {
    const cwd = await tempDir();
    const missing = await capture(() => runAgents(["create", "reviewer"], { cwd }));
    expect(missing.code).toBe(1);
    expect(missing.out).toMatch(/missing --description/);

    const noName = await capture(() => runAgents(["create"], { cwd }));
    expect(noName.code).toBe(1);
    expect(noName.out).toMatch(/usage: dirgha agents create <name>/);
  });

  it("refuses an unknown tool name before writing the file", async () => {
    const cwd = await tempDir();
    const bad = await capture(() =>
      runAgents(
        ["create", "reviewer", "--description", "x", "--tools", "not_a_real_tool"],
        { cwd },
      ),
    );
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/not_a_real_tool/);
  });
});
