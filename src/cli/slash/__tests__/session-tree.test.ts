/**
 * /session tree + /session jump: the REPL view of the persisted
 * parent/child lineage. The context is a partial stub; only the members
 * the command touches are provided.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, type SessionEntry } from "../../../context/session.js";
import type { SlashContext } from "../../slash.js";
import { sessionCommand } from "../session.js";

const TS = "2026-12-01T00:00:00.000Z";

describe("/session tree", () => {
  let tmpDir: string;

  const writeSession = (id: string, entries: SessionEntry[]): void => {
    writeFileSync(
      join(tmpDir, `${id}.jsonl`),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
      "utf8",
    );
  };

  const ctx = (currentId: string | null): SlashContext =>
    ({
      listSessions: async () => "session list",
      loadSession: async (id: string) => `Loaded ${id}`,
      getSession: () => (currentId ? ({ id: currentId } as never) : null),
      getSessionStore: () => new SessionStore(tmpDir),
      getProvider: () => null,
      getSummaryModel: () => "summary-model",
    }) as unknown as SlashContext;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "slash-session-tree-"));
    writeSession("root-a", [
      { type: "message", ts: TS, message: { role: "user", content: "root" } },
    ]);
    writeSession("child-b", [
      { type: "branch", ts: TS, parentId: "root-a", name: "fix" },
      { type: "message", ts: TS, message: { role: "user", content: "child" } },
    ]);
    writeSession("grand-c", [
      { type: "branch", ts: TS, parentId: "child-b", name: "deep" },
      { type: "message", ts: TS, message: { role: "user", content: "grand" } },
    ]);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("renders the lineage tree with the current session marked", async () => {
    const output = await sessionCommand.execute(["tree"], ctx("child-b"));
    expect(output).toContain("● root-a");
    expect(output).toContain("◆ child-b");
    expect(output).toContain("└─ ● grand-c");
  });

  it("jumps by index, id or prefix through loadSession", async () => {
    expect(await sessionCommand.execute(["jump", "1"], ctx(null))).toBe("Loaded root-a");
    expect(await sessionCommand.execute(["jump", "grand"], ctx(null))).toBe("Loaded grand-c");
    expect(await sessionCommand.execute(["jump", "missing"], ctx(null))).toContain(
      'No session matches "missing"',
    );
  });

  it("keeps the existing list behaviour", async () => {
    expect(await sessionCommand.execute(["list"], ctx(null))).toBe("session list");
  });
});
