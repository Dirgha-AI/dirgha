/**
 * `!` shell mode for the interactive prompt.
 *
 * A prompt line that starts with `!` runs that command in a PTY instead of
 * being sent to the model — the shell escape opencode and Warp both offer.
 * The command runs through the same `planPty`/`runPty` pair as `dirgha shell`
 * and is recorded in the shell history like a `dirgha shell -c` run.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { planPty, runPty } from "./pty.js";
import { appendShellRecord } from "./shell-history.js";

export interface BangResult {
  command: string;
  exitCode: number | null;
  output: string;
  pty: boolean;
}

/** The command inside a `!<command>` line, or null when the line is not a shell escape. */
export function parseBangCommand(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("!")) return null;
  const command = trimmed.slice(1).trim();
  return command.length > 0 ? command : null;
}

export async function runBangCommand(
  command: string,
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<BangResult> {
  const startedAt = Date.now();
  const plan = planPty(command, opts.env ? { env: opts.env } : {});
  const result = await runPty(plan, { cwd: opts.cwd, capture: true, ...(opts.env ? { env: opts.env } : {}) });
  await appendShellRecord(
    {
      at: new Date(startedAt).toISOString(),
      cwd: opts.cwd,
      command,
      exitCode: result.exitCode,
      durationMs: Date.now() - startedAt,
      pty: result.pty,
    },
    opts.env,
  ).catch(() => {
    // History is a convenience; a read-only home must not fail the command.
  });
  return { command, exitCode: result.exitCode, output: result.output, pty: result.pty };
}
