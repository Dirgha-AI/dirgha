import { describe, expect, it } from "vitest";
import {
  buildSessionTree,
  flattenSessionTree,
  formatSessionLine,
  limitSessionTree,
  renderSessionTree,
  type SessionTreeEntry,
} from "../session-tree.js";
import {
  linkSession,
  listSessionTree,
  querySession,
  registerChildSession,
  registerSession,
} from "../index.js";

function entry(
  sessionId: string,
  startedAt: string,
  parentSessionId?: string,
  kind: SessionTreeEntry["kind"] = "root",
): SessionTreeEntry {
  return { sessionId, startedAt, parentSessionId, kind };
}

describe("buildSessionTree", () => {
  it("groups children and grandchildren under their parent", () => {
    const tree = buildSessionTree([
      entry("root", "2026-12-19T10:00:00Z"),
      entry("child", "2026-12-19T10:01:00Z", "root", "subagent"),
      entry("grand", "2026-12-19T10:02:00Z", "child", "compaction"),
      entry("sibling", "2026-12-19T10:03:00Z", "root", "branch"),
    ]);
    expect(tree.map((n) => n.entry.sessionId)).toEqual(["root"]);
    expect(tree[0]?.children.map((n) => n.entry.sessionId)).toEqual(["child", "sibling"]);
    expect(tree[0]?.children[0]?.children.map((n) => n.entry.sessionId)).toEqual(["grand"]);
    expect(tree[0]?.children[0]?.depth).toBe(1);
    expect(tree[0]?.children[0]?.children[0]?.depth).toBe(2);
  });

  it("treats orphans as roots and sorts roots newest-first", () => {
    const tree = buildSessionTree([
      entry("old", "2026-12-19T09:00:00Z"),
      entry("orphan", "2026-12-19T11:00:00Z", "missing"),
    ]);
    expect(tree.map((n) => n.entry.sessionId)).toEqual(["orphan", "old"]);
  });

  it("survives cycles and self-parenting", () => {
    const tree = buildSessionTree([
      entry("a", "2026-12-19T10:00:00Z", "b"),
      entry("b", "2026-12-19T10:01:00Z", "a"),
      entry("self", "2026-12-19T10:02:00Z", "self"),
    ]);
    // No hang, every entry appears exactly once.
    const flat = flattenSessionTree(tree).map((e) => e.sessionId).sort();
    expect(flat).toEqual(["a", "b", "self"]);
  });

  it("ignores duplicate session ids", () => {
    const tree = buildSessionTree([
      entry("dup", "2026-12-19T10:00:00Z"),
      entry("dup", "2026-12-19T10:05:00Z"),
    ]);
    expect(tree).toHaveLength(1);
  });
});

describe("renderSessionTree", () => {
  it("draws box-drawing connectors for nested sessions", () => {
    const tree = buildSessionTree([
      entry("root00001", "2026-12-19T10:00:00Z", undefined, "root"),
      entry("child0001", "2026-12-19T10:01:00Z", "root00001", "subagent"),
      entry("grand0001", "2026-12-19T10:02:00Z", "child0001", "compaction"),
      entry("sib00001", "2026-12-19T10:03:00Z", "root00001", "branch"),
    ]);
    const lines = renderSessionTree(tree);
    expect(lines[0]).toContain("root0000  2026-12-19 10:00  active");
    expect(lines[1]).toMatch(/^├─ child000/);
    expect(lines[1]).toContain("[subagent]");
    expect(lines[2]).toMatch(/^│  └─ grand00/);
    expect(lines[2]).toContain("[compaction]");
    expect(lines[3]).toMatch(/^└─ sib0000/);
    expect(lines[3]).toContain("[branch]");
  });

  it("formats a single line with optional detail", () => {
    const e: SessionTreeEntry = {
      sessionId: "abcdef123456",
      startedAt: "2026-12-19T10:00:00Z",
      title: "My session",
      model: "m1",
      endedAt: "2026-12-19T11:00:00Z",
      kind: "subagent",
      checkpointIds: ["c1"],
      cronJobIds: ["j1", "j2"],
    };
    expect(formatSessionLine(e)).toBe(
      "abcdef12  2026-12-19 10:00  done [subagent]  My session",
    );
    const detailed = formatSessionLine(e, { detail: true });
    expect(detailed).toContain("[m1]");
    expect(detailed).toContain("ckpt:1");
    expect(detailed).toContain("cron:2");
  });

  it("limits roots but keeps their descendants", () => {
    const tree = buildSessionTree([
      entry("new", "2026-12-19T12:00:00Z"),
      entry("new-child", "2026-12-19T12:01:00Z", "new"),
      entry("old", "2026-12-19T09:00:00Z"),
    ]);
    const limited = limitSessionTree(tree, 1);
    expect(limited.map((n) => n.entry.sessionId)).toEqual(["new"]);
    expect(limited[0]?.children.map((n) => n.entry.sessionId)).toEqual(["new-child"]);
  });
});

describe("state index persistence", () => {
  it("persists parent links and groups them in the session tree", async () => {
    await registerSession("persist-parent", "model-x");
    await registerSession("persist-child");
    expect(await linkSession("persist-child", "persist-parent", "subagent")).toBe(true);

    const child = await querySession("persist-child");
    expect(child?.parentSessionId).toBe("persist-parent");
    expect(child?.kind).toBe("subagent");

    const tree = await listSessionTree(100);
    const parent = tree.find((n) => n.entry.sessionId === "persist-parent");
    expect(parent?.children.map((n) => n.entry.sessionId)).toContain("persist-child");
  });

  it("registerChildSession registers and links in one call", async () => {
    await registerSession("rc-parent");
    expect(await registerChildSession("rc-child", "rc-parent", "branch", "m2")).toBe(true);
    const tree = await listSessionTree(100);
    const parent = tree.find((n) => n.entry.sessionId === "rc-parent");
    expect(parent?.children[0]?.entry.sessionId).toBe("rc-child");
    expect(parent?.children[0]?.entry.kind).toBe("branch");
  });

  it("refuses unknown parents, self-links and cycles", async () => {
    await registerSession("link-a");
    await registerSession("link-b");
    expect(await linkSession("link-a", "missing")).toBe(false);
    expect(await linkSession("link-a", "link-a")).toBe(false);
    expect(await linkSession("link-b", "link-a")).toBe(true);
    expect(await linkSession("link-a", "link-b")).toBe(false);
  });
});
