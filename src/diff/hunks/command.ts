/**
 * Shared `hunks` command implementation.
 *
 * Used by both the `dirgha hunks` subcommand (interactive terminal) and
 * the `/hunks` slash command (inside the REPL / Ink TUI). All output goes
 * through an injected writer, and keyboard input is injected as a
 * `KeyInput`, so the whole surface is testable without a terminal.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { applyHunkDecisions, gitDiffPatch } from "./apply.js";
import { ArrayKeyInput, createStdinKeyInput, keysFromNames, type KeyInput } from "./keys.js";
import { listHunks, parseUnifiedPatch } from "./parse.js";
import { renderApplyReport, renderHunkList } from "./render.js";
import { runHunkReview } from "./review.js";
import { HunkReviewSession } from "./session.js";
import { HunkApplyError, type HunkDecision, type HunkRef } from "./types.js";

export const HUNKS_USAGE = [
  "usage: dirgha hunks [patch-file] [options]",
  "",
  "Review a unified diff hunk by hunk, then apply only the accepted subset.",
  "",
  "sources (pick one; default is the working tree):",
  "  <patch-file>        unified diff file (\"-\" reads stdin)",
  "  --working           git diff (working tree)",
  "  --staged            git diff --cached",
  "  --base <ref>        git diff <ref>",
  "",
  "options:",
  "  --list              list hunks with stable ids and exit",
  "  --accept <sel>      accept hunks (repeatable; e.g. 1,3-5 or 2:ab12cd34ef56)",
  "  --reject <sel>      reject hunks (reverts already-applied hunks)",
  "  --accept-all        accept every hunk",
  "  --reject-all        reject every hunk",
  "  --keys <names>      scripted review keys (comma separated: down,accept,apply)",
  "  --dry-run           print the plan, write nothing",
  "  --json              machine-readable output",
  "",
  "interactive keys: j/k or arrows move · a accept · r reject · u reset",
  "                  A accept all · R reject all · enter apply · q quit",
].join("\n");

export interface HunkCommandIO {
  cwd: string;
  write(text: string): void;
  /**
   * Lazily open a key source for interactive review. Only called when the
   * review actually needs keys (never for --list or explicit selections).
   */
  openKeyInput?: () => KeyInput;
  /** Whether the caller has a terminal; scripted `--keys` works either way. */
  isTTY?: boolean;
}

interface CommandOptions {
  help: boolean;
  list: boolean;
  json: boolean;
  dryRun: boolean;
  staged: boolean;
  working: boolean;
  base?: string;
  accept: string[];
  reject: string[];
  acceptAll: boolean;
  rejectAll: boolean;
  keys?: string;
  patchFile?: string;
}

export type ParsedHunksArgs =
  | { ok: true; value: CommandOptions }
  | { ok: false; error: string };

function parseHunksArgs(argv: string[]): ParsedHunksArgs {
  const value: CommandOptions = {
    help: false,
    list: false,
    json: false,
    dryRun: false,
    staged: false,
    working: false,
    accept: [],
    reject: [],
    acceptAll: false,
    rejectAll: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "-h":
      case "--help":
      case "help":
        value.help = true;
        break;
      case "--list":
        value.list = true;
        break;
      case "--json":
        value.json = true;
        break;
      case "--dry-run":
        value.dryRun = true;
        break;
      case "--staged":
      case "--cached":
        value.staged = true;
        break;
      case "--working":
      case "--worktree":
        value.working = true;
        break;
      case "--accept-all":
        value.acceptAll = true;
        break;
      case "--reject-all":
        value.rejectAll = true;
        break;
      case "--accept":
      case "--reject":
      case "--keys":
      case "--base": {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          return { ok: false, error: `missing value for ${arg}` };
        }
        if (arg === "--accept") value.accept.push(next);
        else if (arg === "--reject") value.reject.push(next);
        else if (arg === "--keys") value.keys = next;
        else value.base = next;
        i++;
        break;
      }
      default: {
        if (arg.startsWith("--accept=")) value.accept.push(arg.slice(9));
        else if (arg.startsWith("--reject=")) value.reject.push(arg.slice(9));
        else if (arg.startsWith("--keys=")) value.keys = arg.slice(7);
        else if (arg.startsWith("--base=")) value.base = arg.slice(7);
        else if (arg.startsWith("-") && arg !== "-") {
          return { ok: false, error: `unknown option: ${arg}` };
        } else if (value.patchFile === undefined) {
          value.patchFile = arg;
        } else {
          return { ok: false, error: `unexpected argument: ${arg}` };
        }
      }
    }
  }
  if (value.staged && value.base !== undefined) {
    return { ok: false, error: "--staged and --base are mutually exclusive" };
  }
  if (value.working && (value.staged || value.base !== undefined)) {
    return { ok: false, error: "--working cannot be combined with --staged or --base" };
  }
  return { ok: true, value };
}

function readStdinCapped(stream: NodeJS.ReadStream = process.stdin): Promise<string> {
  const MAX = 4 * 1024 * 1024;
  return new Promise((resolvePromise, reject) => {
    const chunks: string[] = [];
    let total = 0;
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      total += Buffer.byteLength(text, "utf8");
      if (total > MAX) {
        stream.pause();
        reject(new Error(`patch on stdin exceeds ${MAX} bytes`));
        return;
      }
      chunks.push(text);
    });
    stream.on("end", () => resolvePromise(chunks.join("")));
    stream.on("error", reject);
  });
}

/** Parse a selection spec (`1,3-5,2:ab12cd34ef56`) into hunk ordinals. */
export function parseHunkSelection(
  spec: string,
  refs: HunkRef[],
): number[] {
  const byOrdinal = new Map(refs.map((ref) => [ref.ordinal, ref]));
  const byId = new Map(refs.map((ref) => [ref.id, ref]));
  const picked = new Set<number>();
  for (const rawToken of spec.split(",")) {
    const token = rawToken.trim();
    if (!token) continue;
    if (token === "all" || token === "*") {
      for (const ref of refs) picked.add(ref.ordinal);
      continue;
    }
    if (token.includes(":")) {
      const ref = byId.get(token);
      if (!ref) {
        throw new HunkApplyError(
          "unknown-hunk",
          `unknown hunk id "${token}" (valid ids: ${refs.map((r) => r.id).join(", ") || "none"})`,
        );
      }
      picked.add(ref.ordinal);
      continue;
    }
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > end) {
        throw new HunkApplyError("unknown-hunk", `empty hunk range "${token}"`);
      }
      for (let n = start; n <= end; n++) {
        if (!byOrdinal.has(n)) {
          throw new HunkApplyError(
            "unknown-hunk",
            `hunk ${n} is out of range (patch has ${refs.length})`,
          );
        }
        picked.add(n);
      }
      continue;
    }
    if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (!byOrdinal.has(n)) {
        throw new HunkApplyError(
          "unknown-hunk",
          `hunk ${n} is out of range (patch has ${refs.length})`,
        );
      }
      picked.add(n);
      continue;
    }
    throw new HunkApplyError("unknown-hunk", `invalid hunk selector "${token}"`);
  }
  if (picked.size === 0 && spec.trim() !== "") {
    throw new HunkApplyError("unknown-hunk", `no hunks matched "${spec}"`);
  }
  return [...picked].sort((a, b) => a - b);
}

async function loadPatch(opts: CommandOptions, cwd: string): Promise<string> {
  if (opts.patchFile !== undefined) {
    if (opts.patchFile === "-") return readStdinCapped();
    return readFile(resolve(cwd, opts.patchFile), "utf8");
  }
  return gitDiffPatch(cwd, { staged: opts.staged, base: opts.base });
}

function decisionsFor(
  refs: HunkRef[],
  ordinals: number[],
  action: "accept" | "reject",
): HunkDecision[] {
  const byOrdinal = new Map(refs.map((ref) => [ref.ordinal, ref]));
  return ordinals.map((ordinal) => {
    const ref = byOrdinal.get(ordinal)!;
    return { path: ref.path, hunkIndex: ref.hunkIndex, action };
  });
}

/** Run the `hunks` command. Returns a process exit code. */
export async function runHunksCommand(
  argv: string[],
  io: HunkCommandIO,
): Promise<number> {
  const parsed = parseHunksArgs(argv);
  if (!parsed.ok) {
    io.write(`hunks: ${parsed.error}\n\n${HUNKS_USAGE}\n`);
    return 2;
  }
  const opts = parsed.value;
  if (opts.help) {
    io.write(`${HUNKS_USAGE}\n`);
    return 0;
  }

  let patchText: string;
  try {
    patchText = await loadPatch(opts, io.cwd);
  } catch (err) {
    io.write(`hunks: cannot read patch: ${(err as Error).message}\n`);
    return 1;
  }
  if (patchText.trim() === "") {
    io.write("hunks: no changes to review.\n");
    return 0;
  }

  const patch = parseUnifiedPatch(patchText);
  const refs = listHunks(patch);
  if (patch.errors.length > 0) {
    io.write(renderHunkList(refs, patch.errors));
    io.write("hunks: refusing to use a malformed patch.\n");
    return 1;
  }
  if (refs.length === 0) {
    io.write("hunks: no hunks in patch.\n");
    return 0;
  }

  if (opts.list) {
    io.write(renderHunkList(refs));
    return 0;
  }

  const wantsSelection =
    opts.accept.length > 0 ||
    opts.reject.length > 0 ||
    opts.acceptAll ||
    opts.rejectAll;

  // Scripted or interactive review when no explicit selection was given.
  if (!wantsSelection && (opts.keys !== undefined || io.openKeyInput)) {
    if (opts.patchFile === "-" && io.openKeyInput) {
      io.write(
        "hunks: cannot read the patch and the keys from the same stdin; pipe the patch and pass --keys.\n",
      );
      return 2;
    }
    let input: KeyInput;
    let owned: KeyInput | undefined;
    try {
      if (opts.keys !== undefined) {
        input = new ArrayKeyInput(keysFromNames(opts.keys));
      } else {
        input = io.openKeyInput!();
        owned = input;
      }
    } catch (err) {
      io.write(`hunks: ${(err as Error).message}\n`);
      return 2;
    }
    const session = new HunkReviewSession(patch);
    let result: Awaited<ReturnType<typeof runHunkReview>>;
    try {
      result = await runHunkReview(session, input, {
        write: (text) => io.write(text),
      });
    } finally {
      owned?.close();
    }
    if (result.status === "quit") {
      io.write("hunks: cancelled; nothing written.\n");
      return 0;
    }
    const decisions = session.decisions();
    if (decisions.length === 0) {
      io.write("hunks: no hunks accepted or rejected; nothing written.\n");
      return 0;
    }
    return applyAndReport(patchText, decisions, opts, io);
  }

  if (!wantsSelection) {
    io.write(renderHunkList(refs));
    io.write(
      "hunks: pass --accept/--reject/--accept-all/--reject-all to apply, --keys for a scripted review, or run `dirgha hunks` in a terminal for the interactive review.\n",
    );
    return 0;
  }

  let decisions: HunkDecision[] = [];
  try {
    const accepted = new Set<number>();
    if (opts.acceptAll) for (const ref of refs) accepted.add(ref.ordinal);
    for (const spec of opts.accept) {
      for (const n of parseHunkSelection(spec, refs)) accepted.add(n);
    }
    const rejected = new Set<number>();
    if (opts.rejectAll) for (const ref of refs) rejected.add(ref.ordinal);
    for (const spec of opts.reject) {
      for (const n of parseHunkSelection(spec, refs)) rejected.add(n);
    }
    for (const n of rejected) {
      if (accepted.has(n)) {
        throw new HunkApplyError(
          "ambiguous-selection",
          `hunk ${n} is both accepted and rejected`,
        );
      }
    }
    decisions = [
      ...decisionsFor(refs, [...accepted].sort((a, b) => a - b), "accept"),
      ...decisionsFor(refs, [...rejected].sort((a, b) => a - b), "reject"),
    ];
  } catch (err) {
    io.write(`hunks: ${(err as Error).message}\n`);
    return 2;
  }

  return applyAndReport(patchText, decisions, opts, io);
}

async function applyAndReport(
  patchText: string,
  decisions: HunkDecision[],
  opts: CommandOptions,
  io: HunkCommandIO,
): Promise<number> {
  try {
    const report = await applyHunkDecisions(patchText, decisions, {
      cwd: io.cwd,
      dryRun: opts.dryRun,
    });
    io.write(
      opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderApplyReport(report),
    );
    return 0;
  } catch (err) {
    if (err instanceof HunkApplyError) {
      io.write(`hunks: refused: ${err.message}\n`);
      return 1;
    }
    io.write(`hunks: failed: ${(err as Error).message}\n`);
    return 1;
  }
}

/** Convenience for slash commands: run and capture all output. */
export async function runHunksCommandCaptured(
  argv: string[],
  cwd: string,
): Promise<string> {
  const chunks: string[] = [];
  await runHunksCommand(argv, {
    cwd,
    write: (text) => chunks.push(text),
    isTTY: false,
  });
  return chunks.join("");
}

/** Interactive entry used by the subcommand when stdin is a terminal. */
export function stdinKeyInputFactory(
  stdin: NodeJS.ReadStream = process.stdin,
): (() => KeyInput) | undefined {
  return stdin.isTTY ? () => createStdinKeyInput(stdin) : undefined;
}
