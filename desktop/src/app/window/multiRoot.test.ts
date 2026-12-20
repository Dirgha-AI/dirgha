import { describe, expect, it } from "vitest";

import {
  activeRootSettings,
  addWorkspaceRoot,
  emptyMultiRootState,
  groupEntriesByRoot,
  normalizeRootPath,
  removeWorkspaceRoot,
  resolveRootSettings,
  rootName,
  selectWorkspaceRoot,
  updateRootSettings,
  type MultiRootState,
} from "./multiRoot";

function twoRoots(): MultiRootState {
  return addWorkspaceRoot(
    addWorkspaceRoot(emptyMultiRootState, "/work/repo", { theme: "dark" }),
    "/work/docs",
  );
}

describe("workspace roots", () => {
  it("opens several roots and keeps the newest active", () => {
    const state = twoRoots();
    expect(state.roots.map((root) => root.name)).toEqual(["repo", "docs"]);
    expect(state.activeRootId).toBe("/work/docs");
  });

  it("treats a trailing separator as the same root", () => {
    const state = twoRoots();
    const again = addWorkspaceRoot(state, "/work/repo/", { model: "local" });
    expect(again.roots).toHaveLength(2);
    expect(again.activeRootId).toBe("/work/repo");
    expect(again.roots[0].settings).toEqual({ theme: "dark", model: "local" });
    expect(normalizeRootPath("/work/repo/")).toBe("/work/repo");
    expect(rootName("/work/repo/")).toBe("repo");
  });

  it("removing the active root keeps the others and activates a neighbor", () => {
    const state = twoRoots();
    const next = removeWorkspaceRoot(state, "/work/docs");
    expect(next.roots.map((root) => root.id)).toEqual(["/work/repo"]);
    expect(next.activeRootId).toBe("/work/repo");
  });

  it("removing an inactive root leaves the active one alone", () => {
    const state = selectWorkspaceRoot(twoRoots(), "/work/repo");
    const next = removeWorkspaceRoot(state, "/work/docs");
    expect(next.activeRootId).toBe("/work/repo");
    expect(next.roots).toHaveLength(1);
  });

  it("removing the last root leaves no active root", () => {
    const next = removeWorkspaceRoot(
      removeWorkspaceRoot(twoRoots(), "/work/docs"),
      "/work/repo",
    );
    expect(next).toEqual({ roots: [], activeRootId: null });
  });

  it("ignores an unknown root", () => {
    const state = twoRoots();
    expect(removeWorkspaceRoot(state, "/nope")).toBe(state);
    expect(selectWorkspaceRoot(state, "/nope")).toBe(state);
  });
});

describe("grouping the file tree by root", () => {
  it("groups entries in root order and sorts each group", () => {
    const state = twoRoots();
    const groups = groupEntriesByRoot(state.roots, [
      { rootId: "/work/docs", path: "b.md", kind: "file" },
      { rootId: "/work/repo", path: "src", kind: "directory" },
      { rootId: "/work/repo", path: "alpha.md", kind: "file" },
      { rootId: "/work/docs", path: "a.md", kind: "file" },
      { rootId: "/work/repo", path: "src", kind: "directory" },
    ]);
    expect(groups.map((group) => group.root.id)).toEqual([
      "/work/repo",
      "/work/docs",
    ]);
    expect(groups[0].entries.map((entry) => entry.path)).toEqual([
      "alpha.md",
      "src",
    ]);
    expect(groups[1].entries.map((entry) => entry.path)).toEqual([
      "a.md",
      "b.md",
    ]);
  });

  it("drops entries of roots that are not open", () => {
    const state = twoRoots();
    const groups = groupEntriesByRoot(state.roots, [
      { rootId: "/work/closed", path: "x.ts", kind: "file" },
    ]);
    expect(groups.every((group) => group.entries.length === 0)).toBe(true);
  });

  it("orders a directory before a file with the same path", () => {
    const state = addWorkspaceRoot(emptyMultiRootState, "/work/repo");
    const groups = groupEntriesByRoot(state.roots, [
      { rootId: "/work/repo", path: "same", kind: "file" },
      { rootId: "/work/repo", path: "same", kind: "directory" },
    ]);
    expect(groups[0].entries.map((entry) => entry.kind)).toEqual([
      "directory",
      "file",
    ]);
  });
});

describe("per-root settings", () => {
  it("resolves user settings under each root's own overrides", () => {
    const state = twoRoots();
    const resolved = resolveRootSettings({ theme: "light", model: "cloud" }, state.roots);
    expect(resolved["/work/repo"]).toEqual({ theme: "dark", model: "cloud" });
    expect(resolved["/work/docs"]).toEqual({ theme: "light", model: "cloud" });
    expect(activeRootSettings(state, { theme: "light" })).toEqual({
      theme: "light",
    });
  });

  it("keeps one root's override out of another", () => {
    let state = twoRoots();
    state = updateRootSettings(state, "/work/repo", { model: "local" });
    expect(resolveRootSettings({}, state.roots)).toEqual({
      "/work/repo": { theme: "dark", model: "local" },
      "/work/docs": {},
    });
  });

  it("uses the user settings when no root is open", () => {
    expect(activeRootSettings(emptyMultiRootState, { theme: "light" })).toEqual({
      theme: "light",
    });
  });
});
