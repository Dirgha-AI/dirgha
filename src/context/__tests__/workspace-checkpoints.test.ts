import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { SessionStore } from "../session.js";
import {
  createWorkspaceCheckpoint,
  listTurnCheckpoints,
  recordTurnCheckpoint,
  restoreWorkspaceCheckpoint,
  rewindToCheckpoint,
} from "../workspace-checkpoints.js";

type TreeEntry =
  | { type: "dir"; mode: number }
  | { type: "file"; mode: number; bytes: string }
  | { type: "symlink"; target: string };

function snapshotTree(root: string): Record<string, TreeEntry> {
  const out: Record<string, TreeEntry> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git" || name === "node_modules" || name === ".dirgha") continue;
      const abs = join(dir, name);
      const rel = relative(root, abs);
      const info = lstatSync(abs);
      if (info.isSymbolicLink()) {
        out[rel] = { type: "symlink", target: readlinkSync(abs) };
      } else if (info.isDirectory()) {
        out[rel] = { type: "dir", mode: info.mode & 0o777 };
        walk(abs);
      } else if (info.isFile()) {
        out[rel] = {
          type: "file",
          mode: info.mode & 0o777,
          bytes: readFileSync(abs).toString("hex"),
        };
      }
    }
  };
  walk(root);
  return out;
}

describe("workspace checkpoints", () => {
  let root: string;
  let workspace: string;
  let snapshotRoot: string;
  let store: SessionStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ws-ckpt-"));
    workspace = join(root, "workspace");
    snapshotRoot = join(root, "snapshots");
    store = new SessionStore(join(root, "sessions"));
    mkdirSync(join(workspace, "nested", "deep"), { recursive: true });
    mkdirSync(join(workspace, "empty-dir"));
    writeFileSync(join(workspace, "alpha.txt"), "alpha-v1\n", "utf8");
    writeFileSync(join(workspace, "nested", "deep", "binary.bin"), Buffer.from([0, 1, 2, 255, 10]));
    writeFileSync(join(workspace, "run.sh"), "#!/bin/sh\necho hi\n", "utf8");
    chmodSync(join(workspace, "run.sh"), 0o755);
    symlinkSync("alpha.txt", join(workspace, "link-to-alpha"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("restores a workspace tree byte-identically with no stray files", async () => {
    const before = snapshotTree(workspace);
    const checkpoint = await createWorkspaceCheckpoint({
      cwd: workspace,
      sessionId: "sess-1",
      turn: 1,
      rootDir: snapshotRoot,
      id: "ckpt-bytes",
    });
    expect(checkpoint.entries.length).toBeGreaterThan(0);

    // Mutate aggressively: edit, delete, chmod, replace file with dir,
    // add stray files/dirs/symlinks.
    writeFileSync(join(workspace, "alpha.txt"), "corrupted\n", "utf8");
    rmSync(join(workspace, "nested", "deep", "binary.bin"));
    chmodSync(join(workspace, "run.sh"), 0o600);
    rmSync(join(workspace, "link-to-alpha"));
    writeFileSync(join(workspace, "stray.txt"), "stray", "utf8");
    mkdirSync(join(workspace, "stray-dir", "inner"), { recursive: true });
    writeFileSync(join(workspace, "stray-dir", "inner", "x.txt"), "x", "utf8");
    symlinkSync("nowhere", join(workspace, "stray-link"));
    rmSync(join(workspace, "nested", "deep"), { recursive: true, force: true });
    mkdirSync(join(workspace, "nested", "deep"), { recursive: true });
    writeFileSync(join(workspace, "nested", "deep", "wrong.txt"), "wrong", "utf8");

    await restoreWorkspaceCheckpoint("ckpt-bytes", { rootDir: snapshotRoot });

    expect(snapshotTree(workspace)).toEqual(before);
  });

  it("leaves excluded VCS directories untouched on restore", async () => {
    mkdirSync(join(workspace, ".git"), { recursive: true });
    writeFileSync(join(workspace, ".git", "config"), "original", "utf8");
    await createWorkspaceCheckpoint({
      cwd: workspace,
      sessionId: "sess-git",
      turn: 1,
      rootDir: snapshotRoot,
      id: "ckpt-git",
    });
    writeFileSync(join(workspace, ".git", "config"), "changed-after-snapshot", "utf8");
    writeFileSync(join(workspace, "alpha.txt"), "changed", "utf8");
    await restoreWorkspaceCheckpoint("ckpt-git", { rootDir: snapshotRoot });
    expect(readFileSync(join(workspace, ".git", "config"), "utf8")).toBe("changed-after-snapshot");
    expect(readFileSync(join(workspace, "alpha.txt"), "utf8")).toBe("alpha-v1\n");
  });

  it("records turn checkpoints in the session and rewinds workspace + transcript", async () => {
    const session = await store.create("rewind-1");
    const v1 = snapshotTree(workspace);

    const t1 = await recordTurnCheckpoint(session, {
      cwd: workspace,
      turn: 1,
      label: "first turn",
      rootDir: snapshotRoot,
    });
    await session.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "user", content: "first" },
    });
    await session.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "assistant", content: "done first" },
    });

    writeFileSync(join(workspace, "alpha.txt"), "alpha-v2\n", "utf8");
    writeFileSync(join(workspace, "new-v2.txt"), "v2 only", "utf8");
    const v2 = snapshotTree(workspace);

    const t2 = await recordTurnCheckpoint(session, {
      cwd: workspace,
      turn: 2,
      label: "second turn",
      rootDir: snapshotRoot,
    });
    await session.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "user", content: "second" },
    });
    await session.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "assistant", content: "done second" },
    });

    writeFileSync(join(workspace, "alpha.txt"), "alpha-v3\n", "utf8");
    writeFileSync(join(workspace, "stray-v3.txt"), "stray", "utf8");

    expect((await listTurnCheckpoints(session)).map((c) => c.turn)).toEqual([1, 2]);

    const r2 = await rewindToCheckpoint(session, 2, { rootDir: snapshotRoot });
    expect(snapshotTree(workspace)).toEqual(v2);
    expect(r2.messages.map((m) => m.content)).toEqual(["first", "done first"]);
    expect(r2.backupPath).toBeDefined();
    expect(readFileSync(r2.backupPath!, "utf8")).toContain("second");

    const r1 = await rewindToCheckpoint(session, t1.checkpoint.id, { rootDir: snapshotRoot });
    expect(snapshotTree(workspace)).toEqual(v1);
    expect(r1.messages).toEqual([]);
    expect((await listTurnCheckpoints(session)).map((c) => c.turn)).toEqual([1]);
    expect(t2.checkpoint.id).not.toBe(t1.checkpoint.id);
  });
});
