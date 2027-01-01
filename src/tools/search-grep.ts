/**
 * Code search using ripgrep when available, with a conservative fallback
 * to a Node-native line scan. Always returns file:line:match triples,
 * bounded by result, file, byte and wall-clock caps so a huge tree cannot
 * make the search run unbounded.
 */

import { spawn } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Tool } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { isValidCwdPath } from "../utils/fs.js";
import { safeEnvironment } from "../utils/env.js";

interface Input {
  pattern: string;
  path?: string;
  resultLimit?: number;
  ignoreCase?: boolean;
  filePattern?: string;
  timeLimitMs?: number;
  fileLimit?: number;
  byteLimit?: number;
}

type StopReason = "time" | "files" | "bytes" | "results";

interface SearchData {
  matches: number;
  truncated: boolean;
  engine: "ripgrep" | "node";
  stopReason?: StopReason;
}

interface SearchBudget {
  readonly deadline: number;
  readonly timeLimitMs: number;
  readonly fileLimit: number;
  readonly byteLimit: number;
  readonly resultLimit: number;
  files: number;
  bytes: number;
  stopReason?: StopReason;
}

const DEFAULT_LIMIT = 200;
const DEFAULT_TIME_LIMIT_MS = 10_000;
const DEFAULT_FILE_LIMIT = 10_000;
const DEFAULT_BYTE_LIMIT = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024;
const FILE_LINE = /^(.+?):\d+:/;

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function resolveTimeLimit(value: unknown): number {
  return positiveInteger(value, DEFAULT_TIME_LIMIT_MS);
}

function createBudget(input: Input, resultLimit: number): SearchBudget {
  const timeLimitMs = resolveTimeLimit(input.timeLimitMs);
  return {
    deadline: Date.now() + timeLimitMs,
    timeLimitMs,
    fileLimit: positiveInteger(input.fileLimit, DEFAULT_FILE_LIMIT),
    byteLimit: positiveInteger(input.byteLimit, DEFAULT_BYTE_LIMIT),
    resultLimit,
    files: 0,
    bytes: 0,
  };
}

function budgetStop(budget: SearchBudget): StopReason | undefined {
  if (budget.stopReason) return budget.stopReason;
  if (Date.now() >= budget.deadline) budget.stopReason = "time";
  else if (budget.bytes >= budget.byteLimit) budget.stopReason = "bytes";
  return budget.stopReason;
}

function beginFile(budget: SearchBudget): StopReason | undefined {
  const stopped = budgetStop(budget);
  if (stopped) return stopped;
  if (budget.files >= budget.fileLimit) {
    budget.stopReason = "files";
    return budget.stopReason;
  }
  budget.files += 1;
  return undefined;
}

function partialNotice(budget: SearchBudget, matches: number): string {
  if (!budget.stopReason) return "";
  if (budget.stopReason === "results") {
    return `[partial: search stopped at the result limit (${budget.resultLimit} matches); results may be incomplete]`;
  }
  const reason =
    budget.stopReason === "time"
      ? `the time cap (${budget.timeLimitMs} ms)`
      : budget.stopReason === "files"
        ? `the file cap (${budget.fileLimit} files)`
        : `the byte cap (${budget.byteLimit} bytes)`;
  return `[partial: search stopped at ${reason}; ${matches} match(es) returned, results may be incomplete]`;
}

function finish(
  lines: string[],
  engine: "ripgrep" | "node",
  budget: SearchBudget,
  extra = "",
): ToolResult<SearchData> {
  const body = lines.length > 0 ? lines.join("\n") : "(no matches)";
  const notice = partialNotice(budget, lines.length);
  return {
    content: [body, notice, extra].filter((part) => part.length > 0).join("\n\n"),
    data: {
      matches: lines.length,
      truncated: budget.stopReason !== undefined,
      engine,
      ...(budget.stopReason ? { stopReason: budget.stopReason } : {}),
    },
    isError: false,
  };
}

export const searchGrepTool: Tool = {
  name: "search_grep",
  description:
    "Search for a regex pattern across files under a directory. Prefers ripgrep when installed. Bounded by file, byte and time caps, and returns a [partial: ...] notice when a cap stops the search early.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string" },
      resultLimit: { type: "integer", minimum: 1 },
      ignoreCase: { type: "boolean" },
      filePattern: {
        type: "string",
        description: "Glob to limit files (ripgrep --glob).",
      },
      timeLimitMs: {
        type: "integer",
        minimum: 1,
        description: "Wall-clock budget in milliseconds. Default 10000.",
      },
      fileLimit: {
        type: "integer",
        minimum: 1,
        description: "Maximum files to scan. Default 10000.",
      },
      byteLimit: {
        type: "integer",
        minimum: 1,
        description: "Maximum bytes to read or collect. Default 33554432.",
      },
    },
    required: ["pattern"],
  },
  resolveTimeoutMs: (rawInput) =>
    resolveTimeLimit((rawInput as Input | undefined)?.timeLimitMs) + 5_000,
  async execute(rawInput: unknown, ctx): Promise<ToolResult<SearchData>> {
    const input = rawInput as Input;
    const check = isValidCwdPath(ctx.cwd, input.path ?? ".", { extraRoots: ctx.writableRoots });
    if (!check.valid) return { content: check.error, isError: true };
    const root = check.resolved;
    const limit = positiveInteger(input.resultLimit, DEFAULT_LIMIT);
    const budget = createBudget(input, limit);
    const info = await stat(root).catch(() => undefined);
    const isFile = info?.isFile() === true;

    const rg = await runRipgrep(input, root, limit, isFile, budget);
    if (rg) return rg;
    return nodeScan(input, root, limit, isFile, budget);
  },
};

async function runRipgrep(
  input: Input,
  root: string,
  limit: number,
  isFile: boolean,
  budget: SearchBudget,
): Promise<ToolResult<SearchData> | undefined> {
  const args = [
    "--line-number",
    "--no-heading",
    "--color",
    "never",
    `--max-count=${limit}`,
    `--max-filesize=${MAX_FILE_BYTES}`,
  ];
  if (input.ignoreCase) args.push("--ignore-case");
  if (input.filePattern) args.push("--glob", input.filePattern);
  args.push("--", input.pattern, root);

  let child: ReturnType<typeof spawn>;
  try {
    // `rg` needs a directory as its working directory; a file path in
    // `root` must be searched from its parent directory.
    child = spawn("rg", args, {
      cwd: isFile ? dirname(root) : root,
      env: safeEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return undefined;
  }

  const lines: string[] = [];
  const files = new Set<string>();
  const errChunks: Buffer[] = [];
  let pending = "";

  const stop = (reason: StopReason = "results"): void => {
    budget.stopReason ??= reason;
    child.kill("SIGKILL");
  };

  const handleLine = (line: string): boolean => {
    if (line.length === 0) return true;
    if (lines.length >= limit) {
      budget.stopReason ??= "results";
      return false;
    }
    const match = FILE_LINE.exec(line);
    if (match && !files.has(match[1]) && files.size >= budget.fileLimit) {
      budget.stopReason ??= "files";
      return false;
    }
    if (match) files.add(match[1]);
    lines.push(line);
    if (lines.length >= limit) {
      budget.stopReason ??= "results";
      return false;
    }
    return true;
  };

  const consume = (text: string): boolean => {
    pending += text;
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (!handleLine(line)) return false;
    }
    return true;
  };

  const timer = setTimeout(() => {
    if (!budget.stopReason) stop("time");
  }, Math.max(0, budget.deadline - Date.now()));
  timer.unref?.();

  child.stdout?.on("data", (buf: Buffer) => {
    if (budget.stopReason) return;
    const remaining = Math.max(0, budget.byteLimit - budget.bytes);
    budget.bytes += buf.length;
    if (buf.length > remaining) {
      if (remaining > 0) consume(buf.subarray(0, remaining).toString("utf8"));
      stop("bytes");
      return;
    }
    if (!consume(buf.toString("utf8"))) stop();
  });
  child.stderr?.on("data", (buf: Buffer) => {
    errChunks.push(buf);
  });

  const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
    child.on("error", (err) => rejectExit(err));
    child.on("exit", (code) => resolveExit(code ?? -1));
  }).catch(() => -1);
  clearTimeout(timer);

  if (!budget.stopReason && pending.length > 0) {
    if (!handleLine(pending)) stop();
    pending = "";
  }
  if (!budget.stopReason && (exitCode === -1 || exitCode === 2)) {
    return undefined;
  }

  const stderrText = Buffer.concat(errChunks as readonly Uint8Array[])
    .toString("utf8")
    .trim();
  return finish(
    lines,
    "ripgrep",
    budget,
    stderrText ? `[stderr]\n${stderrText}` : "",
  );
}

async function nodeScan(
  input: Input,
  root: string,
  limit: number,
  isFile: boolean,
  budget: SearchBudget,
): Promise<ToolResult<SearchData>> {
  const flags = input.ignoreCase ? "gi" : "g";
  let regex: RegExp;
  try {
    regex = new RegExp(input.pattern, flags);
  } catch (err) {
    return { content: `Invalid regex: ${String(err)}`, isError: true };
  }

  const matches: string[] = [];

  async function scanFile(abs: string): Promise<void> {
    if (beginFile(budget)) return;
    const buf = await readFile(abs).catch(() => Buffer.alloc(0));
    const remaining = Math.max(0, budget.byteLimit - budget.bytes);
    const slice = buf.subarray(0, Math.min(buf.length, remaining));
    budget.bytes += slice.length;
    const hitByteCap = slice.length < buf.length;
    const lines = slice.toString("utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      if ((i & 1023) === 0 && budgetStop(budget)) return;
      regex.lastIndex = 0; // reset state between tests — global-flag RegExp retains lastIndex
      if (regex.test(lines[i])) {
        matches.push(`${abs}:${i + 1}:${lines[i]}`);
        if (matches.length >= limit) {
          budget.stopReason ??= "results";
          return;
        }
      }
    }
    if (hitByteCap) budget.stopReason ??= "bytes";
  }

  async function walk(dir: string): Promise<void> {
    if (budgetStop(budget)) return;
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (budgetStop(budget)) return;
      if (name === "node_modules" || name === ".git" || name === "dist")
        continue;
      const abs = join(dir, name);
      const info = await stat(abs).catch(() => undefined);
      if (!info) continue;
      if (info.isDirectory()) await walk(abs);
      else if (info.isFile() && info.size < MAX_FILE_BYTES) {
        await scanFile(abs);
        if (budget.stopReason) return;
      }
    }
  }

  if (isFile) await scanFile(root);
  else await walk(root);
  return finish(matches, "node", budget);
}
