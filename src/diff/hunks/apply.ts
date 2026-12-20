/**
 * Safe hunk application against the working tree.
 *
 * Semantics (state-detecting, like a review tool rather than a blind
 * `patch`): each hunk can be in the old state (proposal not applied) or
 * the new state (already applied on disk).
 *
 *   accept  -> ensure the hunk's new lines are present
 *   reject  -> ensure the hunk's old lines are present
 *
 * In a pending patch (old lines on disk) accept applies and reject is a
 * no-op. In a working-tree patch (new lines on disk) accept is a no-op
 * and reject reverts. Both directions are idempotent.
 *
 * Safety contract:
 * - the whole patch is parsed and validated before any write;
 * - every decision is resolved and every target file is checked in memory
 *   before any write (all-or-nothing across the decision set);
 * - a hunk that matches neither side (or matches ambiguously) refuses the
 *   whole operation instead of guessing;
 * - paths are confined to the working directory, symlinks are refused;
 * - writes are temp-file + rename (atomic per file), modes preserved.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { safeEnvironment } from "../../utils/env.js";
import { parseUnifiedPatch } from "./parse.js";
import type {
  HunkDecision,
  PatchFile,
  PatchHunk,
  PatchLine,
} from "./types.js";
import { HunkApplyError } from "./types.js";

export interface ApplyHunkOptions {
  /** Working directory every patch path is resolved against. */
  cwd: string;
  /** Compute the plan and report it, but write nothing. */
  dryRun?: boolean;
}

export type HunkEffect =
  | "applied"
  | "already-applied"
  | "reverted"
  | "unchanged";

export interface AppliedHunkReport {
  path: string;
  hunkIndex: number;
  id: string;
  action: "accept" | "reject";
  effect: HunkEffect;
}

export interface AppliedFileReport {
  path: string;
  action: "write" | "delete" | "unchanged";
  hunks: AppliedHunkReport[];
}

export interface ApplyHunkReport {
  ok: true;
  dryRun: boolean;
  hunks: AppliedHunkReport[];
  files: AppliedFileReport[];
}

interface SideBlocks {
  oldLines: string[];
  newLines: string[];
  oldNoEol: boolean;
  newNoEol: boolean;
}

interface SplitContent {
  lines: string[];
  trailingNewline: boolean;
}

export function splitContent(text: string): SplitContent {
  if (text === "") return { lines: [], trailingNewline: false };
  const parts = text.split("\n");
  const trailingNewline = parts[parts.length - 1] === "";
  if (trailingNewline) parts.pop();
  return { lines: parts, trailingNewline };
}

export function joinContent(parts: SplitContent): string {
  if (parts.lines.length === 0) return "";
  return parts.lines.join("\n") + (parts.trailingNewline ? "\n" : "");
}

export function hunkSides(hunk: PatchHunk): SideBlocks {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let oldNoEol = false;
  let newNoEol = false;
  let previous: PatchLine | undefined;
  for (const line of hunk.lines) {
    if (line.kind === "context") {
      oldLines.push(line.text);
      newLines.push(line.text);
    } else if (line.kind === "del") {
      oldLines.push(line.text);
    } else if (line.kind === "add") {
      newLines.push(line.text);
    } else if (/\\ No newline at end of file/.test(line.text)) {
      if (previous?.kind === "del") oldNoEol = true;
      else if (previous?.kind === "add") newNoEol = true;
      else if (previous?.kind === "context") {
        oldNoEol = true;
        newNoEol = true;
      }
    }
    if (line.kind !== "meta") previous = line;
  }
  return { oldLines, newLines, oldNoEol, newNoEol };
}

function matchesAt(lines: string[], start: number, block: string[]): boolean {
  if (block.length === 0) return false;
  if (start < 0 || start + block.length > lines.length) return false;
  for (let i = 0; i < block.length; i++) {
    if (lines[start + i] !== block[i]) return false;
  }
  return true;
}

function findOccurrences(lines: string[], block: string[]): number[] {
  if (block.length === 0) return [];
  const hits: number[] = [];
  for (let i = 0; i + block.length <= lines.length; i++) {
    if (matchesAt(lines, i, block)) hits.push(i);
  }
  return hits;
}

function hunkLabel(file: PatchFile, hunk: PatchHunk): string {
  return `${file.path} hunk ${hunk.index + 1} (${hunk.id})`;
}

interface MutableState {
  lines: string[];
  trailingNewline: boolean;
  /** Cumulative (new - old) line delta already present in the buffer. */
  shift: number;
  /** Refuse to fall back to the old side (creation over an existing file). */
  requireNewSide?: boolean;
  /** Label used in errors. */
  label?: string;
}

/**
 * Apply one hunk decision to the in-memory buffer. Returns the effect;
 * throws HunkApplyError when the hunk cannot be located safely.
 */
function applyOne(
  file: PatchFile,
  hunk: PatchHunk,
  action: "accept" | "reject",
  state: MutableState,
): HunkEffect {
  const { oldLines, newLines, oldNoEol, newNoEol } = hunkSides(hunk);
  const delta = newLines.length - oldLines.length;
  const label = hunkLabel(file, hunk);

  let pos = Math.max(hunk.oldStart - 1 + state.shift, 0);
  if (oldLines.length === 0) {
    // Pure insertion: `oldStart` is the line after which to insert.
    pos = Math.min(Math.max(hunk.oldStart + state.shift, 0), state.lines.length);
  }

  let stateKind: "old" | "new";
  let foundAt = pos;

  if (oldLines.length === 0) {
    if (matchesAt(state.lines, pos, newLines)) {
      stateKind = "new";
    } else {
      const hits = findOccurrences(state.lines, newLines);
      if (hits.length === 1) {
        stateKind = "new";
        foundAt = hits[0]!;
      } else if (hits.length === 0) {
        stateKind = "old";
      } else {
        throw new HunkApplyError(
          "conflict",
          `${label}: inserted lines appear ${hits.length} times; refusing to guess`,
        );
      }
    }
  } else if (newLines.length === 0) {
    if (matchesAt(state.lines, pos, oldLines)) {
      stateKind = "old";
    } else {
      const hits = findOccurrences(state.lines, oldLines);
      if (hits.length === 1) {
        stateKind = "old";
        foundAt = hits[0]!;
      } else if (hits.length === 0) {
        stateKind = "new";
      } else {
        throw new HunkApplyError(
          "conflict",
          `${label}: deleted lines appear ${hits.length} times; refusing to guess`,
        );
      }
    }
  } else if (matchesAt(state.lines, pos, oldLines)) {
    stateKind = "old";
  } else if (matchesAt(state.lines, pos, newLines)) {
    stateKind = "new";
  } else {
    const oldHits = findOccurrences(state.lines, oldLines);
    const newHits = findOccurrences(state.lines, newLines);
    if (oldHits.length === 1 && newHits.length === 0) {
      stateKind = "old";
      foundAt = oldHits[0]!;
    } else if (newHits.length === 1 && oldHits.length === 0) {
      stateKind = "new";
      foundAt = newHits[0]!;
    } else if (oldHits.length === 0 && newHits.length === 0) {
      throw new HunkApplyError(
        "conflict",
        `${label}: neither side matches the file (was it edited after the patch was generated?)`,
      );
    } else {
      throw new HunkApplyError(
        "conflict",
        `${label}: ambiguous context (${oldHits.length} old-side and ${newHits.length} new-side matches)`,
      );
    }
  }

  let effect: HunkEffect;
  if (state.requireNewSide && stateKind === "old") {
    throw new HunkApplyError(
      "conflict",
      `${label}: target already exists with different content; refusing to insert`,
    );
  }
  if (action === "accept") {
    if (stateKind === "old") {
      state.lines.splice(foundAt, oldLines.length, ...newLines);
      state.shift += delta;
      effect = "applied";
    } else {
      state.shift += delta;
      effect = "already-applied";
    }
  } else if (stateKind === "new") {
    if (newLines.length === 0) {
      throw new HunkApplyError(
        "conflict",
        `${label}: cannot restore deleted lines (reject would guess their position)`,
      );
    }
    state.lines.splice(foundAt, newLines.length, ...oldLines);
    effect = "reverted";
  } else {
    effect = "unchanged";
  }

  // A hunk that reaches EOF settles the trailing-newline convention: the
  // side we ended on decides, and the absence of a marker means "has \n".
  const reachedEof =
    foundAt + Math.max(oldLines.length, newLines.length) >= state.lines.length;
  if (reachedEof && state.lines.length > 0) {
    state.trailingNewline = action === "accept" ? !newNoEol : !oldNoEol;
  }

  return effect;
}

function normalisePatchPath(raw: string): string {
  if (!raw || raw === "(unknown)") {
    throw new HunkApplyError("malformed-patch", "patch file has no usable path");
  }
  if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new HunkApplyError("unsafe-path", `refusing absolute patch path: ${raw}`);
  }
  const segments = raw.split(/[\\/]/);
  if (segments.some((s) => s === "..")) {
    throw new HunkApplyError(
      "unsafe-path",
      `refusing patch path that escapes the working directory: ${raw}`,
    );
  }
  if (segments.every((s) => s === "" || s === ".")) {
    throw new HunkApplyError("unsafe-path", `refusing empty patch path: ${raw}`);
  }
  return segments.filter((s) => s !== "" && s !== ".").join(sep);
}

function confine(root: string, rel: string): string {
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new HunkApplyError(
      "unsafe-path",
      `refusing patch path outside the working directory: ${rel}`,
    );
  }
  return abs;
}

interface TargetInfo {
  content: string | null;
  mode: number;
}

async function readTarget(abs: string): Promise<TargetInfo> {
  let info;
  try {
    info = await lstat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { content: null, mode: 0o644 };
    }
    throw new HunkApplyError(
      "io",
      `cannot inspect ${abs}: ${(err as Error).message}`,
    );
  }
  if (info.isSymbolicLink()) {
    throw new HunkApplyError("unsafe-path", `refusing to write through symlink: ${abs}`);
  }
  if (!info.isFile()) {
    throw new HunkApplyError("unsupported", `not a regular file: ${abs}`);
  }
  try {
    return { content: await readFile(abs, "utf8"), mode: info.mode & 0o777 };
  } catch (err) {
    throw new HunkApplyError("io", `cannot read ${abs}: ${(err as Error).message}`);
  }
}

interface StagedWrite {
  abs: string;
  rel: string;
  content: string | null;
  mode: number;
  action: "write" | "delete" | "unchanged";
  hunks: AppliedHunkReport[];
}

/**
 * Apply a set of hunk decisions. All decisions are validated and every
 * target file is computed in memory first; nothing is written when any
 * hunk conflicts or the patch is malformed.
 */
export async function applyHunkDecisions(
  patchText: string,
  decisions: HunkDecision[],
  opts: ApplyHunkOptions,
): Promise<ApplyHunkReport> {
  const patch = parseUnifiedPatch(patchText);
  if (patch.errors.length > 0) {
    throw new HunkApplyError(
      "malformed-patch",
      `refusing malformed patch: ${patch.errors[0]}`,
    );
  }

  const byPath = new Map<string, HunkDecision[]>();
  for (const decision of decisions) {
    const list = byPath.get(decision.path) ?? [];
    list.push(decision);
    byPath.set(decision.path, list);
  }
  const consumed = new Set<HunkDecision>();

  const root = resolve(opts.cwd);
  const seen = new Set<string>();
  const staged: StagedWrite[] = [];
  const allHunkReports: AppliedHunkReport[] = [];

  for (const file of patch.files) {
    const rel = normalisePatchPath(file.path);
    if (seen.has(rel)) {
      throw new HunkApplyError(
        "unsupported",
        `patch contains multiple file entries for ${rel}`,
      );
    }
    seen.add(rel);

    const fileDecisions = [
      ...(byPath.get(file.path) ?? []),
      ...(file.path === rel ? [] : (byPath.get(rel) ?? [])),
    ].filter((d) => !consumed.has(d));
    if (fileDecisions.length === 0) continue;
    if (file.binary) {
      throw new HunkApplyError(
        "unsupported",
        `refusing to apply hunks to binary file ${rel}`,
      );
    }
    if (file.status === "renamed") {
      throw new HunkApplyError(
        "unsupported",
        `rename patches are not supported (${file.oldPath ?? "?"} → ${rel}); regenerate with --no-renames`,
      );
    }

    const sorted = [...fileDecisions].sort((a, b) => a.hunkIndex - b.hunkIndex);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]!.hunkIndex === sorted[i - 1]!.hunkIndex) {
        throw new HunkApplyError(
          "ambiguous-selection",
          `duplicate decision for ${rel} hunk ${sorted[i]!.hunkIndex + 1}`,
        );
      }
    }
    const decisionAt = new Map<number, "accept" | "reject">();
    for (const d of sorted) {
      const hunk = file.hunks[d.hunkIndex];
      if (!hunk) {
        throw new HunkApplyError(
          "unknown-hunk",
          `unknown hunk ${d.hunkIndex + 1} for ${rel} (file has ${file.hunks.length})`,
        );
      }
      decisionAt.set(d.hunkIndex, d.action);
      consumed.add(d);
    }

    const abs = confine(root, rel);
    const target = await readTarget(abs);
    const original = target.content;

    if (original === null && file.status === "deleted") {
      // File is already gone: accepting is a no-op, rejecting cannot
      // restore it without guessing.
      const reports: AppliedHunkReport[] = [];
      for (const [hunkIndex, action] of [...decisionAt.entries()].sort(
        (a, b) => a[0] - b[0],
      )) {
        if (action === "reject") {
          throw new HunkApplyError(
            "conflict",
            `${rel} hunk ${hunkIndex + 1}: file is already deleted; cannot restore it by guessing`,
          );
        }
        reports.push({
          path: rel,
          hunkIndex,
          id: file.hunks[hunkIndex]!.id,
          action,
          effect: "already-applied",
        });
      }
      staged.push({
        abs,
        rel,
        content: null,
        mode: target.mode,
        action: "unchanged",
        hunks: reports,
      });
      allHunkReports.push(...reports);
      continue;
    }

    if (original === null && file.status !== "added") {
      throw new HunkApplyError(
        "conflict",
        `cannot apply hunks to ${rel}: file does not exist`,
      );
    }

    const state: MutableState = {
      ...splitContent(original ?? ""),
      shift: 0,
      requireNewSide: file.status === "added" && original !== null && original !== "",
    };
    const hunkReports: AppliedHunkReport[] = [];
    for (const hunk of file.hunks) {
      const action = decisionAt.get(hunk.index);
      if (!action) {
        // Pending hunk: track its on-disk state so later line numbers stay
        // correct, but never change it.
        const sides = hunkSides(hunk);
        let pos = Math.max(hunk.oldStart - 1 + state.shift, 0);
        if (sides.oldLines.length === 0) {
          pos = Math.min(
            Math.max(hunk.oldStart + state.shift, 0),
            state.lines.length,
          );
        }
        if (matchesAt(state.lines, pos, sides.newLines)) {
          state.shift += sides.newLines.length - sides.oldLines.length;
        }
        continue;
      }
      const effect = applyOne(file, hunk, action, state);
      hunkReports.push({
        path: rel,
        hunkIndex: hunk.index,
        id: hunk.id,
        action,
        effect,
      });
    }

    const nextContent = joinContent(state);
    let action: StagedWrite["action"] = "write";
    if (
      file.status === "deleted" &&
      state.lines.length === 0 &&
      hunkReports.every((h) => h.action === "accept")
    ) {
      action = "delete";
    } else if (
      file.status === "added" &&
      state.lines.length === 0 &&
      hunkReports.every((h) => h.action === "reject")
    ) {
      action = "delete";
    } else if (original !== null && nextContent === original) {
      action = "unchanged";
    }
    staged.push({
      abs,
      rel,
      content: action === "delete" ? null : nextContent,
      mode: target.mode,
      action,
      hunks: hunkReports,
    });
    allHunkReports.push(...hunkReports);
  }

  for (const decision of decisions) {
    if (!consumed.has(decision)) {
      throw new HunkApplyError(
        "unknown-hunk",
        `decision references a hunk that is not in the patch: ${decision.path} hunk ${decision.hunkIndex + 1}`,
      );
    }
  }

  const changed = staged.filter((s) => s.action !== "unchanged");
  if (!opts.dryRun) {
    const temps: Array<{ tmp: string; target: StagedWrite }> = [];
    try {
      for (const item of changed) {
        if (item.action === "delete") continue;
        const dir = dirname(item.abs);
        await mkdir(dir, { recursive: true });
        const tmp = resolve(
          dir,
          `.${basename(item.abs)}.hunk-${process.pid}-${randomBytes(4).toString("hex")}.tmp`,
        );
        await writeFile(tmp, item.content ?? "", { mode: item.mode });
        await chmod(tmp, item.mode);
        temps.push({ tmp, target: item });
      }
      for (const { tmp, target } of temps) {
        await rename(tmp, target.abs);
      }
      for (const item of changed) {
        if (item.action === "delete") await unlink(item.abs);
      }
    } catch (err) {
      for (const { tmp } of temps) {
        await unlink(tmp).catch(() => {});
      }
      throw new HunkApplyError(
        "io",
        `failed while writing hunks: ${(err as Error).message}`,
      );
    }
  }

  return {
    ok: true,
    dryRun: opts.dryRun === true,
    hunks: allHunkReports,
    files: staged.map((s) => ({
      path: s.rel,
      action: s.action,
      hunks: s.hunks,
    })),
  };
}

/** Read a patch from `git diff` (working tree by default, or staged/base). */
export function gitDiffPatch(
  cwd: string,
  opts: { staged?: boolean; base?: string } = {},
): Promise<string> {
  const args = [
    "--no-optional-locks",
    "-c",
    "core.quotepath=false",
    "--no-pager",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--unified=3",
  ];
  if (opts.staged) args.push("--cached");
  if (opts.base) args.push(opts.base);
  const env = {
    ...safeEnvironment(),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    LC_ALL: "C",
  };
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      args,
      { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new HunkApplyError(
              "io",
              `git diff failed: ${(stderr || error.message).trim()}`,
            ),
          );
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}
