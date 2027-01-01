import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, type SessionEntry } from "../session.js";
import {
  buildSessionForest,
  flattenSessionTree,
  formatAge,
  formatTokenTotal,
  loadSessionForest,
  renderSessionTree,
  resolveSessionRef,
  sessionForestJson,
  sessionStatus,
  subtreeSessionIds,
  type SessionTreeMeta,
} from "../session-tree.js";

const NOW = new Date("2026-12-10T12:00:00.000Z");

function title(value: string, ts: string): SessionEntry {
  return { type: "title", ts, title: value };
}
function message(text: string, ts: string): SessionEntry {
  return { type: "message", ts, message: { role: "user", content: text } };
}
function branch(parentId: string, name: string, ts: string): SessionEntry {
  return { type: "branch", ts, parentId, name };
}
function parentSession(parentId: string, kind: string, ts: string): SessionEntry {
  return { type: "system", ts, event: "parent_session", data: { parentId, kind } };
}
function usage(inputTokens: number, outputTokens: number, ts: string): SessionEntry {
  return {
    type: "usage",
    ts,
    usage: { inputTokens, outputTokens, cachedTokens: 0, costUsd: 0 },
  };
}

describe("session lineage tree", () => {
  let tmpDir: string;

  const writeSession = (id: string, entries: SessionEntry[]): void => {
    writeFileSync(
      join(tmpDir, `${id}.jsonl`),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
      "utf8",
    );
  };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "session-tree-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const seedLineage = (): void => {
    writeSession("root-a", [
      message("root", "2026-12-01T00:00:00.000Z"),
      usage(1000, 500, "2026-12-01T00:00:01.000Z"),
      title("Root A", "2026-12-01T00:00:02.000Z"),
    ]);
    writeSession("child-b", [
      branch("root-a", "fix", "2026-12-02T00:00:00.000Z"),
      message("child", "2026-12-02T00:00:01.000Z"),
      usage(100, 50, "2026-12-02T00:00:02.000Z"),
      title("Child B", "2026-12-02T00:00:03.000Z"),
    ]);
    writeSession("grand-c", [
      branch("child-b", "deeper", "2026-12-03T00:00:00.000Z"),
      message("grandchild", "2026-12-03T00:00:01.000Z"),
    ]);
    writeSession("child-d", [
      branch("root-a", "docs", "2026-12-02T12:00:00.000Z"),
      message("sibling", "2026-12-02T12:00:01.000Z"),
    ]);
    writeSession("root-z", [
      message("unrelated", "2026-12-04T00:00:00.000Z"),
    ]);
    writeSession("orphan-e", [
      branch("missing-parent", "lost", "2026-12-05T00:00:00.000Z"),
      message("orphan", "2026-12-05T00:00:01.000Z"),
    ]);
    writeSession("cycle-x", [
      branch("cycle-y", "x", "2026-12-06T00:00:00.000Z"),
      message("x", "2026-12-06T00:00:01.000Z"),
    ]);
    writeSession("cycle-y", [
      branch("cycle-x", "y", "2026-12-07T00:00:00.000Z"),
      message("y", "2026-12-07T00:00:01.000Z"),
    ]);
  };

  it("builds parent/child chains from persisted branch entries", async () => {
    seedLineage();
    const forest = await loadSessionForest(new SessionStore(tmpDir));

    expect(forest.nodes.map((node) => node.id)).toEqual([
      "root-a",
      "child-b",
      "grand-c",
      "child-d",
      "root-z",
      "orphan-e",
      "cycle-y",
      "cycle-x",
    ]);
    expect(forest.byId.get("child-b")!.depth).toBe(1);
    expect(forest.byId.get("grand-c")!.depth).toBe(2);
    expect(forest.byId.get("child-d")!.depth).toBe(1);
    expect(forest.byId.get("root-z")!.depth).toBe(0);
  });

  it("nests subagent children under their recorded parent_session link", async () => {
    writeSession("parent", [message("parent", "2026-12-01T00:00:00.000Z")]);
    writeSession("parent-sub-a", [
      parentSession("parent", "subagent", "2026-12-02T00:00:00.000Z"),
      message("first child", "2026-12-02T00:00:01.000Z"),
    ]);
    writeSession("parent-sub-b", [
      parentSession("parent", "subagent", "2026-12-02T12:00:00.000Z"),
      message("second child", "2026-12-02T12:00:01.000Z"),
    ]);
    const forest = await loadSessionForest(new SessionStore(tmpDir));

    expect(forest.roots.map((node) => node.id)).toEqual(["parent"]);
    expect(forest.byId.get("parent-sub-a")).toMatchObject({ parentId: "parent", depth: 1 });
    expect(forest.byId.get("parent-sub-b")).toMatchObject({ parentId: "parent", depth: 1 });
    expect(forest.byId.get("parent")!.children.map((node) => node.id)).toEqual([
      "parent-sub-a",
      "parent-sub-b",
    ]);

    const rendered = renderSessionTree(forest, { now: NOW });
    expect(rendered).toContain("├─ ● parent-sub-a");
    expect(rendered).toContain("└─ ● parent-sub-b");

    const json = sessionForestJson(forest, NOW);
    expect(json).toHaveLength(1);
    const child = (json[0]!.children as Array<Record<string, unknown>>)[0]!;
    expect(Object.keys(child)).toEqual([
      "id", "title", "parentId", "branchName", "depth", "status", "age",
      "createdAt", "updatedAt", "entryCount", "messageCount", "tokens",
      "costUsd", "orphan", "cycle", "children",
    ]);
    expect(child).toMatchObject({ id: "parent-sub-a", parentId: "parent", depth: 1 });
  });

  it("reads title, token totals and age inputs from the log", async () => {
    seedLineage();
    const forest = await loadSessionForest(new SessionStore(tmpDir));
    const root = forest.byId.get("root-a")!;
    expect(root.title).toBe("Root A");
    expect(root.usage.inputTokens).toBe(1000);
    expect(root.usage.outputTokens).toBe(500);
    expect(root.messageCount).toBe(1);
    expect(root.createdAt).toBe("2026-12-01T00:00:00.000Z");
    expect(root.updatedAt).toBe("2026-12-01T00:00:02.000Z");
  });

  it("renders branch glyphs with deterministic ordering", async () => {
    seedLineage();
    const forest = await loadSessionForest(new SessionStore(tmpDir));
    const first = renderSessionTree(forest, { now: NOW });
    const second = renderSessionTree(forest, { now: NOW });
    expect(second).toBe(first);

    const lines = first.split("\n");
    expect(lines[0]!.startsWith("● root-a")).toBe(true);
    expect(lines[1]!.startsWith("├─ ● child-b")).toBe(true);
    expect(lines[2]!.startsWith("│  └─ ● grand-c")).toBe(true);
    expect(lines[3]!.startsWith("└─ ● child-d")).toBe(true);
    // 1.5k tok from usage entries, age from updatedAt.
    expect(lines[0]).toContain("1.5ktok");
    expect(lines[0]).toContain("1w");
    expect(lines[0]).toContain("[stale]");
    expect(first).toContain("[idle]");
  });

  it("marks missing parents as orphans and cuts cycles", async () => {
    seedLineage();
    const forest = await loadSessionForest(new SessionStore(tmpDir));

    const orphan = forest.byId.get("orphan-e")!;
    expect(orphan.orphan).toBe(true);
    expect(orphan.parentId).toBe("missing-parent");
    expect(orphan.depth).toBe(0);

    expect(forest.byId.get("cycle-x")!.cycle).toBe(true);
    expect(forest.byId.get("cycle-y")!.cycle).toBe(true);
    const rendered = renderSessionTree(forest, { now: NOW });
    expect(rendered).toContain("!orphan");
    expect(rendered).toContain("!cycle");
  });

  it("treats clones (copied transcript, no branch link) as roots", async () => {
    writeSession("origin", [
      message("original", "2026-12-01T00:00:00.000Z"),
    ]);
    // A clone copies the log without a parent link, so it has no lineage.
    writeSession("clone-of-origin", [
      message("original", "2026-12-02T00:00:00.000Z"),
    ]);
    const forest = await loadSessionForest(new SessionStore(tmpDir));
    expect(forest.byId.get("clone-of-origin")!.parentId).toBeNull();
    expect(forest.roots.map((node) => node.id)).toEqual(["origin", "clone-of-origin"]);
  });

  it("ignores self-referential branch markers written to the parent", () => {
    const metas: SessionTreeMeta[] = [
      {
        id: "parent",
        title: null,
        parentId: "parent",
        branchName: "self",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        entryCount: 1,
        messageCount: 1,
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
        orphan: false,
        cycle: false,
      },
    ];
    const forest = buildSessionForest(metas);
    expect(forest.roots.map((node) => node.id)).toEqual(["parent"]);
    expect(forest.roots[0]!.orphan).toBe(false);
  });

  it("breaks ties on identical creation times by id", () => {
    const meta = (id: string): SessionTreeMeta => ({
      id,
      title: null,
      parentId: null,
      branchName: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      entryCount: 0,
      messageCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
      orphan: false,
      cycle: false,
    });
    const forest = buildSessionForest([meta("zzz"), meta("aaa"), meta("mmm")]);
    expect(forest.roots.map((node) => node.id)).toEqual(["aaa", "mmm", "zzz"]);
  });

  it("resolves #index, exact ids and unambiguous prefixes", async () => {
    seedLineage();
    const forest = await loadSessionForest(new SessionStore(tmpDir));

    const byIndex = resolveSessionRef(forest, "2");
    expect(byIndex.ok && byIndex.node.id).toBe("child-b");

    const exact = resolveSessionRef(forest, "grand-c");
    expect(exact.ok && exact.node.id).toBe("grand-c");

    const prefix = resolveSessionRef(forest, "child-");
    expect(prefix.ok).toBe(false);
    if (!prefix.ok) {
      expect(prefix.reason).toBe("ambiguous");
      expect(prefix.matches.sort()).toEqual(["child-b", "child-d"]);
    }

    expect(resolveSessionRef(forest, "nope").ok).toBe(false);
  });

  it("returns a parent-first subtree id order", async () => {
    seedLineage();
    const forest = await loadSessionForest(new SessionStore(tmpDir));
    expect(subtreeSessionIds(forest, "root-a")).toEqual([
      "root-a",
      "child-b",
      "grand-c",
      "child-d",
    ]);
    expect(subtreeSessionIds(forest, "child-b")).toEqual(["child-b", "grand-c"]);
    expect(subtreeSessionIds(forest, "root-z")).toEqual(["root-z"]);
  });

  it("formats ages, token totals and statuses deterministically", () => {
    expect(formatAge("2026-12-10T11:59:40.000Z", NOW)).toBe("now");
    expect(formatAge("2026-12-10T10:00:00.000Z", NOW)).toBe("2h");
    expect(formatAge("2026-11-30T12:00:00.000Z", NOW)).toBe("1w");
    expect(formatAge("2025-12-10T12:00:00.000Z", NOW)).toBe("1y");
    expect(formatAge("not-a-date", NOW)).toBe("?");
    expect(formatTokenTotal(999)).toBe("999");
    expect(formatTokenTotal(1500)).toBe("1.5k");
    expect(formatTokenTotal(2_000_000)).toBe("2.0M");

    expect(sessionStatus({ messageCount: 0, updatedAt: NOW.toISOString() }, NOW)).toBe("empty");
    expect(sessionStatus({ messageCount: 1, updatedAt: NOW.toISOString() }, NOW)).toBe("active");
    expect(
      sessionStatus({ messageCount: 1, updatedAt: "2026-12-09T12:00:00.000Z" }, NOW),
    ).toBe("idle");
    expect(
      sessionStatus({ messageCount: 1, updatedAt: "2026-11-01T12:00:00.000Z" }, NOW),
    ).toBe("stale");
  });

  it("exposes a JSON view in tree order", async () => {
    seedLineage();
    const forest = await loadSessionForest(new SessionStore(tmpDir));
    const json = sessionForestJson(forest, NOW);
    expect(json).toHaveLength(4);
    expect(json[0]!.id).toBe("root-a");
    const children = json[0]!.children as Array<Record<string, unknown>>;
    expect(children.map((child) => child.id)).toEqual(["child-b", "child-d"]);
    expect(flattenSessionTree(forest)[0]).toMatchObject({ index: 1 });
  });
});
