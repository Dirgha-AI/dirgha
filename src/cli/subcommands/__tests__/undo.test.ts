import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { undoSubcommand } from "../undo.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const sessionsDir = () => join(homedir(), ".dirgha", "sessions");

const SESSION = [
  { type: "message", ts: "2026-12-27T10:00:00Z", message: { role: "user", content: "first" } },
  { type: "message", ts: "2026-12-27T10:00:01Z", message: { role: "assistant", content: "one" } },
  { type: "message", ts: "2026-12-27T10:01:00Z", message: { role: "user", content: "second" } },
  { type: "message", ts: "2026-12-27T10:01:01Z", message: { role: "assistant", content: "two" } },
];

async function seed(): Promise<string> {
  await mkdir(sessionsDir(), { recursive: true });
  const path = join(sessionsDir(), "sess-1.jsonl");
  await writeFile(path, SESSION.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  return path;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(join(homedir(), ".dirgha", "sessions"), { recursive: true, force: true });
});

describe("dirgha undo", () => {
  it("prints usage for --help", async () => {
    const { code, out } = await capture(() => undoSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("dirgha undo [N]");
  });

  it("rolls back the last user turn, keeps a backup and reports counts", async () => {
    const path = await seed();
    const { code, out } = await capture(() => undoSubcommand.run(["--json"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    const result = JSON.parse(out) as { sessionId: string; dropped: number; kept: number; backup: string };
    expect(result.sessionId).toBe("sess-1");
    expect(result.dropped).toBe(2);
    expect(result.kept).toBe(2);
    expect(result.backup).toBe(`${path}.bak`);

    const kept = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(kept).toHaveLength(2);
    expect((kept[1] as { message: { content: string } }).message.content).toBe("one");
    await expect(stat(`${path}.bak`)).resolves.toBeTruthy();
  });

  it("discards the whole log when fewer user turns exist than requested", async () => {
    await seed();
    const { code, out } = await capture(() =>
      undoSubcommand.run(["--session=sess-1", "5", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const result = JSON.parse(out) as { dropped: number; kept: number };
    expect(result.dropped).toBe(4);
    expect(result.kept).toBe(0);
  });

  it("lists the last messages of the chosen session", async () => {
    await seed();
    const { code, out } = await capture(() =>
      undoSubcommand.run(["--list", "--json", "--session=sess-1"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { sessionId: string; tail: Array<{ message: { role: string } }> };
    expect(parsed.sessionId).toBe("sess-1");
    expect(parsed.tail).toHaveLength(4);
  });

  it("fails when no session exists and for an invalid turn count", async () => {
    const none = await capture(() => undoSubcommand.run([], { cwd: process.cwd() }));
    expect(none.code).toBe(1);
    expect(none.err).toContain("No sessions found");

    const bad = await capture(() => undoSubcommand.run(["0"], { cwd: process.cwd() }));
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("usage:");
  });
});
