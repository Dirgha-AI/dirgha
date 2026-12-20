/**
 * Session tab state machine: open/focus/close, unique names, snapshot
 * round-trip and file persistence. Clock and id factory are injected.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_TABS,
  SessionTabs,
  loadSessionTabs,
  parseSessionTabsSnapshot,
  renderSessionTabs,
  saveSessionTabs,
} from "../session-tabs.js";

function makeTabs(opts: { maxTabs?: number } = {}): SessionTabs {
  let time = 1000;
  let id = 0;
  return new SessionTabs({
    clock: () => (time += 1),
    idFactory: () => `tab-${++id}`,
    ...opts,
  });
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SessionTabs", () => {
  it("opens tabs, focuses the newest and switches by id/name/index", () => {
    const tabs = makeTabs();
    const a = tabs.open("main", "s1");
    const b = tabs.open("review", "s2");
    expect(tabs.size).toBe(2);
    expect(tabs.active()?.id).toBe(b.id);

    expect(tabs.switchTo(a.id).name).toBe("main");
    expect(tabs.switchTo("review").id).toBe(b.id);
    expect(tabs.switchTo("1").id).toBe(a.id);
    expect(() => tabs.switchTo("missing")).toThrow(/No session tab/);
  });

  it("focuses an already tabbed session instead of duplicating it", () => {
    const tabs = makeTabs();
    const a = tabs.open("main", "s1");
    tabs.open("review", "s2");
    const again = tabs.open("main renamed", "s1");
    expect(again.id).toBe(a.id);
    expect(again.name).toBe("main");
    expect(tabs.size).toBe(2);
    expect(tabs.active()?.id).toBe(a.id);
  });

  it("auto-suffixes duplicate names", () => {
    const tabs = makeTabs();
    tabs.open("main", "s1");
    tabs.open("main", "s2");
    tabs.open("main", "s3");
    expect(tabs.list().map((t) => t.name)).toEqual(["main", "main (2)", "main (3)"]);
  });

  it("closing the active tab activates the right neighbour, then the left", () => {
    const tabs = makeTabs();
    const a = tabs.open("a", "s1");
    const b = tabs.open("b", "s2");
    const c = tabs.open("c", "s3");
    tabs.switchTo(b.id);

    const first = tabs.close(b.id);
    expect(first.closed.name).toBe("b");
    expect(first.active?.id).toBe(c.id);

    const second = tabs.close(c.id);
    expect(second.active?.id).toBe(a.id);

    const third = tabs.close(a.id);
    expect(third.active).toBeNull();
    expect(tabs.size).toBe(0);
  });

  it("closing a background tab leaves the active one alone", () => {
    const tabs = makeTabs();
    const a = tabs.open("a", "s1");
    const b = tabs.open("b", "s2");
    tabs.switchTo(b.id);
    expect(tabs.close(a.id).active?.id).toBe(b.id);
  });

  it("renames with uniqueness and rejects empty names", () => {
    const tabs = makeTabs();
    tabs.open("a", "s1");
    tabs.open("b", "s2");
    expect(tabs.rename("a", "main").name).toBe("main");
    expect(() => tabs.rename("b", "main")).toThrow(/already in use/);
    expect(() => tabs.rename("main", "  ")).toThrow(/empty/);
  });

  it("enforces the tab cap", () => {
    const tabs = makeTabs({ maxTabs: 2 });
    tabs.open("a", "s1");
    tabs.open("b", "s2");
    expect(() => tabs.open("c", "s3")).toThrow(/limit reached/);
    expect(DEFAULT_MAX_TABS).toBeGreaterThan(2);
  });

  it("renders a one-line tab strip with the active marker", () => {
    const tabs = makeTabs();
    tabs.open("main", "s1");
    tabs.open("review", "s2");
    expect(renderSessionTabs(tabs)).toBe("1:main  2:review*");
  });

  it("round-trips through serialize/restore", () => {
    const tabs = makeTabs();
    tabs.open("main", "s1");
    const review = tabs.open("review", "s2");
    tabs.switchTo(review.id);

    const snapshot = JSON.parse(JSON.stringify(tabs.serialize()));
    const restored = SessionTabs.restore(snapshot, { idFactory: () => "tab-x" });
    expect(restored.list()).toEqual(tabs.list());
    expect(restored.active()?.name).toBe("review");
  });

  it("drops malformed and duplicate entries when restoring", () => {
    const restored = SessionTabs.restore({
      version: 1,
      activeId: "nope",
      tabs: [
        { id: "t1", name: "ok", sessionId: "s1", createdAt: 1 },
        { id: "t1", name: "dup id", sessionId: "s2", createdAt: 2 },
        { id: "t2", name: "dup session", sessionId: "s1", createdAt: 3 },
        { id: "t3", name: "", sessionId: "s3", createdAt: 4 },
        { id: "t4", name: "bad time", sessionId: "s4", createdAt: "now" },
      ],
    });
    expect(restored.list().map((t) => t.name)).toEqual(["ok"]);
    expect(restored.active()?.id).toBe("t1");
  });

  it("rejects an unsupported snapshot version", () => {
    expect(() => parseSessionTabsSnapshot({ version: 99, tabs: [] })).toThrow(
      /Unsupported/,
    );
    expect(() => parseSessionTabsSnapshot(null)).toThrow(/must be an object/);
  });

  it("persists to disk and reloads, tolerating a missing file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-tabs-"));
    dirs.push(dir);
    const path = join(dir, "session-tabs.json");

    const tabs = makeTabs();
    tabs.open("main", "s1");
    tabs.open("review", "s2");
    await saveSessionTabs(tabs, path);
    expect(JSON.parse(await readFile(path, "utf8")).tabs).toHaveLength(2);

    const loaded = await loadSessionTabs(path, { idFactory: () => "tab-y" });
    expect(loaded.list().map((t) => t.name)).toEqual(["main", "review"]);

    const missing = await loadSessionTabs(join(dir, "missing.json"));
    expect(missing.size).toBe(0);
  });
});
