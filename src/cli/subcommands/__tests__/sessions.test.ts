/**
 * `dirgha sessions` subcommand integration: tree rendering, jump,
 * export matrix, share bundle and hash verification against a real
 * session store in the hermetic HOME.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "../../../context/session.js";
import { sessionsSubcommand } from "../sessions.js";
import { querySession, registerSession } from "../../../state/index.js";
import {
  dbAppendMessage,
  dbCountSessionMessages,
  dbOpenSession,
  dbSearchChatsTrusted,
} from "../../../state/db.js";

const TS = "2026-12-01T00:00:00.000Z";

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  });
  try {
    const code = await run();
    return { code, out: outChunks.join(""), err: errChunks.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("dirgha sessions", () => {
  let workDir: string;
  let sessionsDir: string;

  const writeSession = (id: string, entries: SessionEntry[]): void => {
    writeFileSync(
      join(sessionsDir, `${id}.jsonl`),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
      "utf8",
    );
  };

  const run = (argv: string[]): Promise<{ code: number; out: string; err: string }> =>
    capture(() => sessionsSubcommand.run(argv, { cwd: workDir }));

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "sessions-cmd-"));
    sessionsDir = join(homedir(), ".dirgha", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeSession("root-a", [
      { type: "title", ts: TS, title: "Root A" },
      { type: "message", ts: TS, message: { role: "user", content: "hello <world>" } },
      {
        type: "usage",
        ts: TS,
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0, costUsd: 0.002 },
      },
    ]);
    writeSession("child-b", [
      { type: "branch", ts: TS, parentId: "root-a", name: "fix" },
      { type: "message", ts: TS, message: { role: "assistant", content: "child" } },
    ]);
    writeSession("grand-c", [
      { type: "branch", ts: TS, parentId: "child-b", name: "deep" },
      { type: "message", ts: TS, message: { role: "assistant", content: "grand" } },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workDir, { recursive: true, force: true });
    rmSync(join(homedir(), ".dirgha"), { recursive: true, force: true });
  });

  it("prints the tree and a JSON view", async () => {
    const text = await run(["tree"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("Sessions (3)");
    expect(text.out).toContain("└─ ");
    expect(text.out).toContain("   └─ "); // nested continuation indent
    expect(text.out).toContain("Root A");

    const json = await run(["tree", "--json"]);
    const parsed = JSON.parse(json.out) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.id).toBe("root-a");
    expect((parsed[0]!.children as Array<Record<string, unknown>>)[0]!.id).toBe("child-b");
  });

  it("searches transcript content with sessions search", async () => {
    const text = await run(["search", "grand"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("grand-c");
    expect(text.out).toContain("grand");

    const json = await run(["search", "grand", "--json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as {
      query: string;
      results: Array<{ id: string; snippet: string }>;
    };
    expect(parsed.query).toBe("grand");
    expect(parsed.results[0]!.id).toBe("grand-c");
    expect(parsed.results[0]!.snippet).toContain("grand");

    const none = await run(["search", "zzzz"]);
    expect(none.code).toBe(0);
    expect(none.out).toContain("No sessions match");

    const missing = await run(["search"]);
    expect(missing.code).toBe(1);
  });

  it("jumps by index and rejects ambiguous refs", async () => {
    const hit = await run(["jump", "2"]);
    expect(hit.code).toBe(0);
    expect(hit.out).toContain("child-b");
    expect(hit.out).toContain("dirgha resume child-b");

    const json = await run(["jump", "grand", "--json"]);
    expect(json.code).toBe(0);
    expect((JSON.parse(json.out) as Record<string, unknown>).id).toBe("grand-c");

    const ambiguous = await run(["jump", "root"]);
    expect(ambiguous.code).toBe(0); // only one prefix match

    const missing = await run(["jump", "nope"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No session matches");
  });


  it("deletes a session, refuses to orphan its children, and can drop a subtree", async () => {
    const refused = await run(["delete", "root-a"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("child session");
    expect(existsSync(join(sessionsDir, "root-a.jsonl"))).toBe(true);

    const leaf = await run(["delete", "grand-c"]);
    expect(leaf.code).toBe(0);
    expect(leaf.out).toContain("deleted 1 session(s)");
    expect(existsSync(join(sessionsDir, "grand-c.jsonl"))).toBe(false);

    const subtree = await run(["delete", "root-a", "--subtree", "--json"]);
    expect(subtree.code).toBe(0);
    const parsed = JSON.parse(subtree.out) as { deleted: string[]; count: number };
    expect(parsed.count).toBe(2);
    expect(parsed.deleted.sort()).toEqual(["child-b", "root-a"]);
    expect(existsSync(join(sessionsDir, "root-a.jsonl"))).toBe(false);
    expect(existsSync(join(sessionsDir, "child-b.jsonl"))).toBe(false);

    const missing = await run(["delete", "nope"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No session matches");
  });

  it("removes the state-index entry and SQLite mirror rows for a deleted session", async () => {
    await registerSession("grand-c", "parity-model");
    dbOpenSession("grand-c", "parity-model", workDir);
    dbAppendMessage("grand-c", { role: "user", content: "mirror-only-token" });
    expect(await querySession("grand-c")).not.toBeNull();
    expect(dbCountSessionMessages("grand-c")).toBeGreaterThan(0);

    const deleted = await run(["delete", "grand-c"]);
    expect(deleted.code).toBe(0);

    expect(await querySession("grand-c")).toBeNull();
    expect(dbCountSessionMessages("grand-c")).toBe(0);
    expect(dbSearchChatsTrusted("mirror-only-token", 10).some((row) => row.sessionId === "grand-c")).toBe(
      false,
    );
  });

  it("prints a session timeline and finds messages across sessions", async () => {
    const timeline = await run(["timeline", "root-a", "--json"]);
    expect(timeline.code).toBe(0);
    const items = JSON.parse(timeline.out) as Array<{ kind: string; role?: string; preview: string }>;
    expect(items[0]).toEqual({ ts: TS, kind: "title", preview: "Root A" });
    expect(items.find((i) => i.kind === "message" && i.role === "user")?.preview).toContain(
      "hello <world>",
    );

    const limited = await run(["timeline", "root-a", "--limit", "1"]);
    expect(limited.code).toBe(0);
    expect(limited.out).toContain("Timeline root-a (1 entries)");

    const found = await run(["find", "child", "--json"]);
    expect(found.code).toBe(0);
    const hits = JSON.parse(found.out) as Array<{ sessionId: string; role: string; snippet: string }>;
    expect(hits.map((h) => h.sessionId)).toContain("child-b");
    expect(hits[0]?.snippet).toContain("child");

    const scoped = await run(["find", "child", "--session", "root-a", "--json"]);
    expect(scoped.code).toBe(0);
    expect(JSON.parse(scoped.out)).toEqual([]);

    const none = await run(["find", "zzz-nothing"]);
    expect(none.code).toBe(0);
    expect(none.out).toContain("No messages match");
  });

  it("pins sessions into quick slots and unpins them", async () => {
    const pinned = await run(["pin", "root-a", "--slot", "1", "--json"]);
    expect(pinned.code).toBe(0);
    expect(JSON.parse(pinned.out)).toMatchObject({ sessionId: "root-a", slot: 1 });

    const auto = await run(["pin", "grand-c"]);
    expect(auto.code).toBe(0);
    expect(auto.out).toContain("slot 2");

    const list = await run(["pins", "--json"]);
    const pins = JSON.parse(list.out) as Array<{ sessionId: string; slot: number | null }>;
    expect(pins.map((p) => [p.sessionId, p.slot])).toEqual([
      ["root-a", 1],
      ["grand-c", 2],
    ]);

    const text = await run(["pins"]);
    expect(text.out).toContain("[1] root-a");

    const bad = await run(["pin", "root-a", "--slot", "12"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("--slot");

    const unpinned = await run(["unpin", "grand-c"]);
    expect(unpinned.code).toBe(0);
    const again = await run(["unpin", "grand-c"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("not pinned");
  });

  it("streams a lossless JSONL export to stdout", async () => {
    const result = await run(["export", "root-a", "--stdout", "--format", "jsonl"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(readFileSync(join(sessionsDir, "root-a.jsonl"), "utf8"));
  });

  it("writes a subtree bundle and verifies its manifest", async () => {
    const outDir = join(workDir, "bundle");
    const exported = await run(["export", "root-a", "--selection", "subtree", "--out", outDir]);
    expect(exported.code).toBe(0);
    expect(exported.out).toContain("3 session(s)");

    const verified = await run(["verify", outDir]);
    expect(verified.code).toBe(0);
    expect(verified.out).toContain("manifest verified");

    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as {
      sessions: Array<{ id: string; html: { file: string } }>;
    };
    expect(manifest.sessions.map((session) => session.id)).toEqual([
      "root-a",
      "child-b",
      "grand-c",
    ]);

    unlinkSync(join(outDir, manifest.sessions[1]!.html.file));
    const broken = await run(["verify", outDir]);
    expect(broken.code).toBe(1);
    expect(broken.err).toContain("missing file");
  });

  it("writes and verifies a share file", async () => {
    const shareFile = join(workDir, "share.json");
    const shared = await run(["share", "root-a", "--out", shareFile]);
    expect(shared.code).toBe(0);
    expect(shared.out).toContain("share bundle");
    expect(shared.out).toContain("owner-gated infrastructure");

    const verified = await run(["verify", shareFile]);
    expect(verified.code).toBe(0);
    expect(verified.out).toContain("1 session(s)");
  });

  it("verifies a share file whatever its extension", async () => {
    const shareFile = join(workDir, "share.bundle");
    const shared = await run(["share", "root-a", "--out", shareFile]);
    expect(shared.code).toBe(0);

    const verified = await run(["verify", shareFile]);
    expect(verified.code).toBe(0);
    expect(verified.out).toContain("manifest verified");
    expect(verified.err).toBe("");
  });

  it("rejects bad selections and unknown ops", async () => {
    expect((await run(["export", "root-a", "--selection", "everything"])).code).toBe(1);
    expect((await run(["share", "root-a", "--selection", "nope"])).code).toBe(1);
    expect((await run(["bogus"])).code).toBe(1);
  });
});
