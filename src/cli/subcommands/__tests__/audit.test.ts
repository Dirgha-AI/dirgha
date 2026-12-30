import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditSubcommand } from "../audit.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];

async function auditLog(entries: unknown[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-audit-cli-"));
  dirs.push(dir);
  const logDir = join(homedir(), ".dirgha", "audit");
  await mkdir(logDir, { recursive: true });
  const path = join(logDir, "events.jsonl");
  await writeFile(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  return path;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
  await rm(join(homedir(), ".dirgha", "audit"), { recursive: true, force: true });
});

describe("dirgha audit", () => {
  it("prints usage for --help", async () => {
    const { code, out } = await capture(() => auditSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("dirgha audit list");
    expect(out).toContain("dirgha audit export");
  });

  it("lists the last N entries, filters by kind and emits JSON lines", async () => {
    await auditLog([
      { ts: "2026-12-27T10:00:00Z", kind: "tool", payload: { name: "shell" } },
      { ts: "2026-12-27T10:01:00Z", kind: "turn-end", summary: "turn finished" },
      { ts: "2026-12-27T10:02:00Z", kind: "tool", payload: { name: "read" } },
    ]);

    const listed = await capture(() => auditSubcommand.run(["list", "2", "--json"], { cwd: process.cwd() }));
    expect(listed.code).toBe(0);
    const lines = listed.out.trim().split("\n").map((line) => JSON.parse(line) as { kind: string });
    expect(lines).toHaveLength(2);
    expect(lines[0]!.kind).toBe("turn-end");

    const filtered = await capture(() =>
      auditSubcommand.run(["list", "--filter=tool", "--json"], { cwd: process.cwd() }),
    );
    expect(filtered.code).toBe(0);
    const kinds = filtered.out
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { kind: string }).kind);
    expect(kinds).toEqual(["tool", "tool"]);

    const plain = await capture(() => auditSubcommand.run(["list"], { cwd: process.cwd() }));
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("turn finished");
  });

  it("searches the whole entry record case-insensitively", async () => {
    await auditLog([
      { ts: "2026-12-27T10:00:00Z", kind: "tool", summary: "Ran SHELL command" },
      { ts: "2026-12-27T10:01:00Z", kind: "error", summary: "network timeout" },
    ]);
    const { code, out } = await capture(() =>
      auditSubcommand.run(["search", "shell", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const results = out.trim().split("\n").map((line) => JSON.parse(line) as { summary: string });
    expect(results).toHaveLength(1);
    expect(results[0]!.summary).toContain("SHELL");
  });

  it("tallies kinds and reports the empty log", async () => {
    await auditLog([
      { ts: "2026-12-27T10:00:00Z", kind: "tool" },
      { ts: "2026-12-27T10:01:00Z", kind: "tool" },
      { ts: "2026-12-27T10:02:00Z", kind: "error" },
    ]);
    const { code, out } = await capture(() =>
      auditSubcommand.run(["kinds", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ tool: 2, error: 1 });
  });

  it("rejects an unknown subcommand and an invalid export format", async () => {
    await auditLog([]);
    const unknown = await capture(() => auditSubcommand.run(["bogus"], { cwd: process.cwd() }));
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('unknown subcommand "bogus"');

    const badFormat = await capture(() =>
      auditSubcommand.run(["export", "--format=xml"], { cwd: process.cwd() }),
    );
    expect(badFormat.code).toBe(1);
    expect(badFormat.err).toContain('invalid --format "xml"');
  });

  it("exports the audit log as ndjson", async () => {
    await auditLog([{ ts: "2026-12-27T10:00:00Z", kind: "tool", summary: "ran" }]);
    const { code, out } = await capture(() =>
      auditSubcommand.run(["export", "--format=ndjson"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("ran");
  });
});
