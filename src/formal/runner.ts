/**
 * Bounded Lean proof runner with honest unavailable/failure states.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeEnvironment } from "../utils/env.js";
import { detectLeanToolchain } from "./toolchain.js";
import { renderLeanTask } from "./task.js";
import {
  FORMAL_RESULT_KIND,
  type FormalCheckResult,
  type FormalStatus,
  type FormalTaskSpec,
  type LeanExecResult,
  type LeanRunner,
  type LeanToolchain,
} from "./types.js";

export const DEFAULT_LEAN_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

function appendCapped(current: string, chunk: Buffer): string {
  if (current.length >= MAX_OUTPUT_BYTES) return current;
  const next = current + chunk.toString("utf8");
  return next.length > MAX_OUTPUT_BYTES ? next.slice(0, MAX_OUTPUT_BYTES) : next;
}

/**
 * Default Lean runner: argv array (no shell), sanitized environment, own
 * process group on POSIX, hard timeout and capped output capture.
 */
export const defaultLeanRunner: LeanRunner = async ({
  binaryPath,
  filePath,
  cwd,
  timeoutMs,
}): Promise<LeanExecResult> => {
  const started = Date.now();
  return new Promise<LeanExecResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let spawnError: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - started,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    let child;
    try {
      child = spawn(binaryPath, [filePath], {
        cwd,
        env: safeEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error);
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: Date.now() - started,
        spawnError,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
      }
      // Do not hang if a detached child's pipes stay open.
      setTimeout(() => finish(null), 250).unref();
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk);
    });
    child.on("error", (error) => {
      spawnError = error instanceof Error ? error.message : String(error);
      finish(null);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
};

function stripLeanComments(source: string): string {
  return source
    .replace(/\/-[\s\S]*?-\//g, " ")
    .replace(/--[^\n]*/g, " ");
}

/** A proof that still contains `sorry` or `admit` is never verified. */
export function hasPlaceholderProof(source: string): boolean {
  return /\b(?:sorry|admit)\b/.test(stripLeanComments(source));
}

function firstDiagnostic(stdout: string, stderr: string): string | undefined {
  const combined = `${stdout}\n${stderr}`;
  const line = combined
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => /error/i.test(entry) || entry.length > 0);
  return line ? line.slice(0, 400) : undefined;
}

export interface RunFormalCheckOptions {
  toolchain?: LeanToolchain;
  runner?: LeanRunner;
  timeoutMs?: number;
  keepFiles?: boolean;
  now?: () => string;
}

/**
 * Run a Lean proof check for `spec`. When no toolchain is available the
 * result is `unavailable` and the runner is never invoked — an unavailable
 * toolchain can never produce `verified: true`.
 */
export async function runFormalCheck(
  spec: FormalTaskSpec,
  options: RunFormalCheckOptions = {},
): Promise<FormalCheckResult> {
  const rendered = renderLeanTask(spec);
  const toolchain = options.toolchain ?? detectLeanToolchain();
  const now = options.now ?? (() => new Date().toISOString());
  const base = {
    kind: FORMAL_RESULT_KIND,
    taskId: spec.id,
    property: spec.property,
    theoremFile: rendered.theoremFile,
    attemptFile: rendered.attemptFile,
    generatedAt: now(),
  } as const;

  if (!toolchain.available || !toolchain.binaryPath) {
    return {
      ...base,
      status: "unavailable" satisfies FormalStatus,
      verified: false,
      reason:
        toolchain.reason ??
        "lean toolchain unavailable; no proof check was run",
      toolchain,
      diagnostics: [],
    };
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_LEAN_TIMEOUT_MS;
  const runner = options.runner ?? defaultLeanRunner;
  const workDir = await mkdtemp(join(tmpdir(), "dirgha-formal-"));
  try {
    await writeFile(join(workDir, rendered.theoremFile), rendered.theoremSource, "utf8");
    const attemptPath = join(workDir, rendered.attemptFile);
    await writeFile(attemptPath, rendered.attemptSource, "utf8");

    let exec: LeanExecResult;
    try {
      exec = await runner({
        binaryPath: toolchain.binaryPath,
        filePath: attemptPath,
        cwd: workDir,
        timeoutMs,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...base,
        status: "unverified",
        verified: false,
        reason: `lean invocation failed: ${message}`,
        toolchain,
        diagnostics: [message],
      };
    }

    const lean = {
      exitCode: exec.exitCode,
      stdout: exec.stdout,
      stderr: exec.stderr,
      timedOut: exec.timedOut,
      durationMs: exec.durationMs,
    };
    const diagnostics = [exec.spawnError, firstDiagnostic(exec.stdout, exec.stderr)].filter(
      (entry): entry is string => Boolean(entry),
    );

    if (exec.spawnError) {
      return {
        ...base,
        status: "unverified",
        verified: false,
        reason: `lean could not be executed: ${exec.spawnError}`,
        toolchain,
        lean,
        diagnostics,
      };
    }
    if (exec.timedOut) {
      return {
        ...base,
        status: "unverified",
        verified: false,
        reason: `lean timed out after ${timeoutMs}ms`,
        toolchain,
        lean,
        diagnostics,
      };
    }
    if (exec.exitCode !== 0) {
      const hasErrorMarker = /(^|\n)\s*error\b|error:/i.test(
        `${exec.stdout}\n${exec.stderr}`,
      );
      return {
        ...base,
        status: "unverified",
        verified: false,
        reason: hasErrorMarker
          ? `lean reported an error (exit ${exec.exitCode ?? "null"})`
          : `lean exited ${exec.exitCode ?? "null"}`,
        toolchain,
        lean,
        diagnostics,
      };
    }
    if (hasPlaceholderProof(rendered.attemptSource)) {
      return {
        ...base,
        status: "unverified",
        verified: false,
        reason: "proof attempt still contains sorry or admit",
        toolchain,
        lean,
        diagnostics,
      };
    }
    if (/(^|\n)\s*error\b|error:/i.test(`${exec.stdout}\n${exec.stderr}`)) {
      return {
        ...base,
        status: "unverified",
        verified: false,
        reason: "lean output reported an error despite exit 0",
        toolchain,
        lean,
        diagnostics,
      };
    }
    return {
      ...base,
      status: "verified",
      verified: true,
      reason: "proof accepted by lean (exit 0)",
      toolchain,
      lean,
      diagnostics,
    };
  } finally {
    if (!options.keepFiles) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
