/**
 * Workspace materialization: files land inside the workspace, escapes
 * (absolute, `..`, symlink) are refused before anything is written, and
 * worktrees must live under an allowed root.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MaterializeError,
  createRunWorkspace,
  materializeFiles,
  removeRunWorkspace,
  resolveInsideRoot,
  resolveWorktree,
} from "../materialize.js";

const tmpDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-materialize-"));
  tmpDirs.push(dir);
  return realpathSync(dir);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("materializeFiles", () => {
  it("writes nested files inside the workspace", () => {
    const root = tempDir();
    const written = materializeFiles(root, [
      { path: "a/b.txt", content: "hello" },
      { path: "c.txt", content: Buffer.from("world") },
    ]);
    expect(written).toEqual(["a/b.txt", "c.txt"]);
    expect(readFileSync(join(root, "a/b.txt"), "utf8")).toBe("hello");
    expect(readFileSync(join(root, "c.txt"), "utf8")).toBe("world");
  });

  it("refuses absolute paths and .. escapes without writing anything", () => {
    const root = tempDir();
    expect(() =>
      materializeFiles(root, [
        { path: "fine.txt", content: "ok" },
        { path: "../escape.txt", content: "no" },
      ]),
    ).toThrow(MaterializeError);
    expect(existsSync(join(root, "fine.txt"))).toBe(false);
    expect(() =>
      materializeFiles(root, [{ path: "/etc/passwd", content: "no" }]),
    ).toThrow(/absolute/);
  });

  it("refuses writes through a symlink that leaves the workspace", () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(root, "link"));
    rmSync(join(root, "link"), { recursive: true });
    symlinkSync(outside, join(root, "link"));
    expect(() =>
      materializeFiles(root, [{ path: "link/evil.txt", content: "no" }]),
    ).toThrow(/symlink/);
    expect(existsSync(join(outside, "evil.txt"))).toBe(false);
  });

  it("rejects NUL bytes and empty paths", () => {
    const root = tempDir();
    expect(() => resolveInsideRoot(root, "a\0b")).toThrow(/NUL/);
    expect(() => resolveInsideRoot(root, "")).toThrow(/non-empty/);
  });
});

describe("workspaces and worktrees", () => {
  it("creates and removes a run workspace idempotently", () => {
    const root = tempDir();
    const dir = createRunWorkspace(root, "run_abc");
    expect(existsSync(dir)).toBe(true);
    removeRunWorkspace(dir);
    expect(existsSync(dir)).toBe(false);
    expect(() => removeRunWorkspace(dir)).not.toThrow();
  });

  it("accepts a worktree under an allowed root and canonicalizes it", () => {
    const root = tempDir();
    const worktree = join(root, "wt");
    mkdirSync(worktree);
    expect(resolveWorktree({ allowedRoots: [root], worktree })).toBe(worktree);
  });

  it("refuses a worktree outside the allowed roots", () => {
    const root = tempDir();
    const outside = tempDir();
    expect(() =>
      resolveWorktree({ allowedRoots: [root], worktree: outside }),
    ).toThrow(/outside the allowed roots/);
  });

  it("refuses a missing or non-directory worktree", () => {
    const root = tempDir();
    expect(() =>
      resolveWorktree({ allowedRoots: [root], worktree: join(root, "nope") }),
    ).toThrow(/does not exist/);
    const file = join(root, "file.txt");
    writeFileSync(file, "x");
    expect(() => resolveWorktree({ allowedRoots: [root], worktree: file })).toThrow(
      /not a directory/,
    );
  });
});
