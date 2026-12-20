/**
 * git/runner.ts — injectable command runner shared by the git and forge
 * helpers.
 *
 * Every helper in this directory takes a `CommandRunner` instead of calling
 * `child_process` directly, so tests can drive them with a fake runner and
 * the PR helper can run `gh` in dry-run mode without touching the network.
 * The default runner executes argv arrays (never a shell string) with the
 * sanitised environment used elsewhere in the CLI.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { safeEnvironment } from '../utils/env.js';

const pexec = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Maximum bytes captured from stdout/stderr (default 16 MiB). */
  maxBuffer?: number;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

/**
 * Real runner. A non-zero exit is returned as a result (with the captured
 * stderr) instead of thrown, so callers decide what a failure means.
 */
export const execCommandRunner: CommandRunner = async (command, args, options = {}) => {
  try {
    const { stdout, stderr } = await pexec(command, args, {
      cwd: options.cwd,
      env: { ...safeEnvironment(), ...options.env },
      timeout: options.timeoutMs,
      maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const failure = error as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      message?: string;
    };
    return {
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? failure.message ?? String(error),
      exitCode: typeof failure.code === 'number' ? failure.code : 1,
    };
  }
};

/** Throw a readable error when a runner result is a failure. */
export function assertOk(result: CommandResult, what: string): CommandResult {
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`${what} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

/** Split stdout into non-empty trimmed lines. */
export function outputLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
