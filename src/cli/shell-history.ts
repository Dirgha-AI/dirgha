/**
 * Command history for `dirgha shell` — one JSON record per `-c` command,
 * the closest CLI analogue of a terminal command block: when it ran, where,
 * what it was, how long it took and how it exited.
 *
 * Stored as NDJSON at `~/.dirgha/shell-history.jsonl` (mode 0600) and turned
 * off with `DIRGHA_SHELL_HISTORY=off` (or `0`). Records are appended, never
 * rewritten, so concurrent shells cannot clobber each other's history.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ShellHistoryRecord {
  at: string;
  cwd: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
  pty: boolean;
}

export function shellHistoryPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DIRGHA_SHELL_HISTORY_FILE?.trim();
  if (override) return override;
  return join(homedir(), ".dirgha", "shell-history.jsonl");
}

export function isShellHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.DIRGHA_SHELL_HISTORY?.trim().toLowerCase();
  return flag !== "off" && flag !== "0" && flag !== "false";
}

export async function appendShellRecord(
  record: ShellHistoryRecord,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isShellHistoryEnabled(env)) return;
  const path = shellHistoryPath(env);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** Most recent records first, capped at `limit` (default 20). Unreadable or malformed lines are skipped. */
export async function readShellHistory(
  limit = 20,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ShellHistoryRecord[]> {
  let raw: string;
  try {
    raw = await readFile(shellHistoryPath(env), "utf8");
  } catch {
    return [];
  }
  const records: ShellHistoryRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as ShellHistoryRecord;
      if (typeof parsed.command === "string") records.push(parsed);
    } catch {
      // Skip a torn or hand-edited line rather than losing the rest of the file.
    }
  }
  return records.slice(-Math.max(limit, 1)).reverse();
}
