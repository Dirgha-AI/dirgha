/**
 * Workspace checkpoints for `/rewind`.
 *
 * Before each interactive turn we take a content snapshot of the
 * workspace (files, directories, symlinks, modes, mtimes) into
 * `~/.dirgha/checkpoints/workspace/<id>/` and append a `checkpoint`
 * entry to the session JSONL. Rewinding restores the workspace tree
 * byte-for-byte and truncates the transcript back to that turn boundary.
 *
 * Snapshots are self-contained (no git repo required). Heavy VCS and
 * dependency directories (`.git`, `node_modules`, `.dirgha`) are excluded
 * by default and are never deleted on restore.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Message } from "../kernel/types.js";
import {
  atomicWriteSessionLog,
  type Session,
  type SessionEntry,
} from "./session.js";

export const DEFAULT_WORKSPACE_EXCLUDES = [".git", "node_modules", ".dirgha"];

export interface WorkspaceManifestEntry {
  path: string;
  type: "file" | "dir" | "symlink";
  mode: number;
  mtimeMs: number;
  size?: number;
  sha256?: string;
  target?: string;
}

export interface WorkspaceCheckpoint {
  id: string;
  sessionId: string;
  turn: number;
  createdAt: string;
  label?: string;
  cwd: string;
  rootDir: string;
  manifestPath: string;
  entries: WorkspaceManifestEntry[];
}

interface ManifestFile extends Omit<WorkspaceCheckpoint, "rootDir" | "manifestPath"> {
  version: 1;
}

export interface CreateWorkspaceCheckpointOptions {
  cwd: string;
  sessionId: string;
  turn: number;
  label?: string;
  id?: string;
  rootDir?: string;
  excludes?: string[];
}

export interface RestoreWorkspaceOptions {
  rootDir?: string;
  cwd?: string;
  excludes?: string[];
}

export type TurnCheckpointEntry = Extract<SessionEntry, { type: "checkpoint" }>;

function workspaceRoot(rootDir?: string): string {
  return rootDir ?? join(homedir(), ".dirgha", "checkpoints", "workspace");
}

function safeId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === ".." || basename(cleaned) !== cleaned) {
    throw new Error(`Invalid workspace checkpoint id: "${raw}"`);
  }
  return cleaned;
}

function checkpointDir(id: string, rootDir?: string): string {
  const root = resolve(workspaceRoot(rootDir));
  const dir = join(root, safeId(id));
  if (dirname(dir) !== root) {
    throw new Error(`Invalid workspace checkpoint id: "${id}"`);
  }
  return dir;
}

function toPosix(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function fromPosix(rel: string): string {
  return sep === "/" ? rel : rel.split("/").join(sep);
}

function isExcluded(name: string, excludes: Set<string>): boolean {
  return excludes.has(name);
}

async function hashFile(path: string): Promise<string> {
  const data = await readFile(path);
  return createHash("sha256").update(data).digest("hex");
}

async function walkWorkspace(
  root: string,
  excludes: Set<string>,
): Promise<WorkspaceManifestEntry[]> {
  const entries: WorkspaceManifestEntry[] = [];

  const walk = async (dir: string): Promise<void> => {
    const names = await readdir(dir).catch(() => [] as string[]);
    names.sort();
    for (const name of names) {
      if (isExcluded(name, excludes)) continue;
      const abs = join(dir, name);
      const rel = toPosix(relative(root, abs));
      const info = await lstat(abs).catch(() => undefined);
      if (!info) continue;
      if (info.isSymbolicLink()) {
        const target = await readlink(abs);
        entries.push({
          path: rel,
          type: "symlink",
          mode: info.mode & 0o777,
          mtimeMs: info.mtimeMs,
          target,
        });
      } else if (info.isDirectory()) {
        entries.push({
          path: rel,
          type: "dir",
          mode: info.mode & 0o777,
          mtimeMs: info.mtimeMs,
        });
        await walk(abs);
      } else if (info.isFile()) {
        entries.push({
          path: rel,
          type: "file",
          mode: info.mode & 0o777,
          mtimeMs: info.mtimeMs,
          size: info.size,
          sha256: await hashFile(abs),
        });
      }
      // Sockets/FIFOs/devices are intentionally skipped.
    }
  };

  await walk(root);
  return entries;
}

async function copySnapshotTree(
  sourceRoot: string,
  destTree: string,
  entries: WorkspaceManifestEntry[],
): Promise<void> {
  await mkdir(destTree, { recursive: true });
  for (const entry of entries) {
    const src = join(sourceRoot, fromPosix(entry.path));
    const dest = join(destTree, fromPosix(entry.path));
    if (entry.type === "dir") {
      await mkdir(dest, { recursive: true });
    } else if (entry.type === "file") {
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(src, dest);
    } else if (entry.type === "symlink" && entry.target !== undefined) {
      await mkdir(dirname(dest), { recursive: true });
      await symlink(entry.target, dest);
    }
  }
}

export async function createWorkspaceCheckpoint(
  opts: CreateWorkspaceCheckpointOptions,
): Promise<WorkspaceCheckpoint> {
  const cwd = resolve(opts.cwd);
  const info = await stat(cwd).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new Error(`Workspace directory not found: ${cwd}`);
  }
  const root = resolve(workspaceRoot(opts.rootDir));
  await mkdir(root, { recursive: true });
  const id = safeId(
    opts.id ?? `${opts.sessionId}-turn-${opts.turn}-${Date.now()}`,
  );
  const finalDir = checkpointDir(id, opts.rootDir);
  const tmpDir = join(root, `.tmp-${id}-${randomUUID()}`);
  const excludes = new Set(opts.excludes ?? DEFAULT_WORKSPACE_EXCLUDES);
  const entries = await walkWorkspace(cwd, excludes);
  const createdAt = new Date().toISOString();

  await copySnapshotTree(cwd, join(tmpDir, "tree"), entries);
  const manifest: ManifestFile = {
    version: 1,
    id,
    sessionId: opts.sessionId,
    turn: opts.turn,
    createdAt,
    label: opts.label,
    cwd,
    entries,
  };
  await writeFile(
    join(tmpDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  await rm(finalDir, { recursive: true, force: true });
  await rename(tmpDir, finalDir);

  return {
    ...manifest,
    rootDir: finalDir,
    manifestPath: join(finalDir, "manifest.json"),
  };
}

async function readManifest(
  id: string,
  rootDir?: string,
): Promise<{ manifest: ManifestFile; rootDir: string; manifestPath: string }> {
  const dir = checkpointDir(id, rootDir);
  const manifestPath = join(dir, "manifest.json");
  const raw = await readFile(manifestPath, "utf8").catch(() => undefined);
  if (!raw) throw new Error(`Workspace checkpoint not found: ${id}`);
  const parsed = JSON.parse(raw) as ManifestFile;
  if (
    !parsed ||
    parsed.version !== 1 ||
    typeof parsed.id !== "string" ||
    typeof parsed.cwd !== "string" ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error(`Invalid workspace checkpoint manifest: ${id}`);
  }
  return { manifest: parsed, rootDir: dir, manifestPath };
}

export async function readWorkspaceCheckpoint(
  id: string,
  rootDir?: string,
): Promise<WorkspaceCheckpoint> {
  const { manifest, rootDir: dir, manifestPath } = await readManifest(id, rootDir);
  return { ...manifest, rootDir: dir, manifestPath };
}

export async function listWorkspaceCheckpoints(
  rootDir?: string,
): Promise<WorkspaceCheckpoint[]> {
  const root = workspaceRoot(rootDir);
  const names = await readdir(root).catch(() => [] as string[]);
  const out: WorkspaceCheckpoint[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    try {
      out.push(await readWorkspaceCheckpoint(name, rootDir));
    } catch {
      /* skip corrupt / partial snapshots */
    }
  }
  out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return out;
}

/**
 * Restore a workspace snapshot. Files present now but absent from the
 * snapshot are removed; file bytes, modes, symlink targets and mtimes
 * are restored. Excluded directories (`.git`, `node_modules`, `.dirgha`)
 * are left untouched.
 */
export async function restoreWorkspaceCheckpoint(
  id: string,
  opts: RestoreWorkspaceOptions = {},
): Promise<WorkspaceCheckpoint> {
  const { manifest, rootDir: snapshotDir, manifestPath } = await readManifest(
    id,
    opts.rootDir,
  );
  const target = resolve(opts.cwd ?? manifest.cwd);
  const excludes = new Set(opts.excludes ?? DEFAULT_WORKSPACE_EXCLUDES);
  await mkdir(target, { recursive: true });

  const treeDir = join(snapshotDir, "tree");
  const manifestPaths = new Set(manifest.entries.map((e) => e.path));

  // Remove stray entries that are not part of the snapshot. Walk bottom-up
  // so nested extras are unlinked before their parent directory.
  const current = await walkWorkspace(target, excludes);
  const extras = current
    .filter((e) => !manifestPaths.has(e.path))
    .sort((a, b) => b.path.split("/").length - a.path.split("/").length);
  for (const extra of extras) {
    await rm(join(target, fromPosix(extra.path)), { recursive: true, force: true });
  }

  // Ensure directories exist (shallow first).
  const dirs = manifest.entries
    .filter((e) => e.type === "dir")
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  for (const dir of dirs) {
    const dest = join(target, fromPosix(dir.path));
    const existing = await lstat(dest).catch(() => undefined);
    if (existing && !existing.isDirectory()) {
      await rm(dest, { recursive: true, force: true });
    }
    await mkdir(dest, { recursive: true });
  }

  for (const entry of manifest.entries) {
    const dest = join(target, fromPosix(entry.path));
    if (entry.type === "dir") continue;
    await mkdir(dirname(dest), { recursive: true });
    if (entry.type === "file") {
      const existing = await lstat(dest).catch(() => undefined);
      if (existing) {
        if (existing.isDirectory()) {
          await rm(dest, { recursive: true, force: true });
        } else {
          await unlink(dest);
        }
      }
      await copyFile(join(treeDir, fromPosix(entry.path)), dest);
      await chmod(dest, entry.mode);
      if (Number.isFinite(entry.mtimeMs)) {
        const t = new Date(entry.mtimeMs);
        await utimes(dest, t, t).catch(() => undefined);
      }
    } else if (entry.type === "symlink" && entry.target !== undefined) {
      const existing = await lstat(dest).catch(() => undefined);
      if (existing) await rm(dest, { recursive: true, force: true });
      await symlink(entry.target, dest);
    }
  }

  // Directory modes/mtimes after children have been written.
  for (const dir of [...dirs].reverse()) {
    const dest = join(target, fromPosix(dir.path));
    await chmod(dest, dir.mode).catch(() => undefined);
    if (Number.isFinite(dir.mtimeMs)) {
      const t = new Date(dir.mtimeMs);
      await utimes(dest, t, t).catch(() => undefined);
    }
  }

  return { ...manifest, rootDir: snapshotDir, manifestPath };
}

/** Read the turn checkpoints recorded in a session log (in turn order). */
export async function listTurnCheckpoints(
  session: Session,
): Promise<TurnCheckpointEntry[]> {
  // Metadata-only read: checkpoint links carry no prompt content.
  const entries = await session.replayAllTrusted();
  return entries
    .filter((e): e is TurnCheckpointEntry => e.type === "checkpoint")
    .sort((a, b) => a.turn - b.turn);
}

export async function nextTurnNumber(session: Session): Promise<number> {
  const existing = await listTurnCheckpoints(session);
  if (existing.length === 0) return 1;
  return Math.max(...existing.map((c) => c.turn)) + 1;
}

export interface RecordTurnCheckpointOptions {
  cwd: string;
  turn?: number;
  label?: string;
  rootDir?: string;
  excludes?: string[];
}

/**
 * Snapshot the workspace and append a `checkpoint` entry to the session.
 * Returns the snapshot plus the entry written.
 */
export async function recordTurnCheckpoint(
  session: Session,
  opts: RecordTurnCheckpointOptions,
): Promise<{ checkpoint: WorkspaceCheckpoint; entry: TurnCheckpointEntry }> {
  const turn = opts.turn ?? (await nextTurnNumber(session));
  const checkpoint = await createWorkspaceCheckpoint({
    cwd: opts.cwd,
    sessionId: session.id,
    turn,
    label: opts.label,
    rootDir: opts.rootDir,
    excludes: opts.excludes,
  });
  const entry: TurnCheckpointEntry = {
    type: "checkpoint",
    ts: checkpoint.createdAt,
    checkpointId: checkpoint.id,
    turn,
    cwd: checkpoint.cwd,
    ...(checkpoint.label !== undefined ? { label: checkpoint.label } : {}),
  };
  await session.append(entry);
  return { checkpoint, entry };
}

export interface RewindResult {
  checkpoint: WorkspaceCheckpoint;
  turnCheckpoint: TurnCheckpointEntry;
  keptEntries: SessionEntry[];
  messages: Message[];
  backupPath?: string;
}

function resolveTarget(
  checkpoints: TurnCheckpointEntry[],
  target: string | number,
): TurnCheckpointEntry {
  if (checkpoints.length === 0) {
    throw new Error("No turn checkpoints recorded for this session.");
  }
  if (typeof target === "number" || /^\d+$/.test(String(target))) {
    const turn = Number(target);
    const found = checkpoints.find((c) => c.turn === turn);
    if (!found) throw new Error(`No checkpoint for turn ${turn}.`);
    return found;
  }
  if (target === "last" || target === "latest") {
    return checkpoints[checkpoints.length - 1]!;
  }
  const needle = String(target);
  const found = checkpoints.find(
    (c) => c.checkpointId === needle || c.checkpointId.startsWith(needle),
  );
  if (!found) throw new Error(`No checkpoint matching "${needle}".`);
  return found;
}

/**
 * Restore the workspace to a turn checkpoint and truncate the session log
 * to that turn boundary. The original log is copied to `<path>.rewind.bak`.
 */
export async function rewindToCheckpoint(
  session: Session,
  target: string | number,
  opts: { rootDir?: string; cwd?: string; excludes?: string[] } = {},
): Promise<RewindResult> {
  // Raw on purpose: the kept prefix is computed by index and written back over
  // the log. A gated view could omit entries and silently delete them.
  const entries = await session.replayAllTrusted();
  const checkpoints = entries.filter(
    (e): e is TurnCheckpointEntry => e.type === "checkpoint",
  );
  const chosen = resolveTarget(checkpoints, target);
  const index = entries.indexOf(chosen);
  const checkpoint = await restoreWorkspaceCheckpoint(chosen.checkpointId, {
    rootDir: opts.rootDir,
    cwd: opts.cwd,
    excludes: opts.excludes,
  });

  const keptEntries = entries.slice(0, index + 1);
  const backupPath = `${session.path}.rewind.bak`;
  const original = await readFile(session.path, "utf8").catch(() => "");
  if (original) await writeFile(backupPath, original, "utf8");
  await atomicWriteSessionLog(session.path, keptEntries);

  return {
    checkpoint,
    turnCheckpoint: chosen,
    keptEntries,
    messages: keptEntries
      .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
      .map((e) => e.message),
    backupPath,
  };
}
