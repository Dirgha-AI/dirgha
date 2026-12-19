/**
 * Host-side relay evaluator.
 *
 * The evaluator is configured by a workspace approver and runs on the control
 * plane host, never inside the leg workspace. Each call gets a fresh throwaway
 * directory under the OS temp directory seeded with only the candidate artifact
 * at the configured relative path, a minimal environment, no shell, a bounded
 * timeout, and a capped output buffer. The last non-empty stdout line must be a
 * JSON object `{ ok: boolean, score?: number }`.
 *
 * Evaluator command and arguments are never returned in the leg brief DTO.
 */

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const RELAY_EVALUATOR_DEFAULT_TIMEOUT_MS = 30_000;
export const RELAY_EVALUATOR_MAX_TIMEOUT_MS = 30_000;
export const RELAY_EVALUATOR_MAX_OUTPUT_BYTES = 65_536;
export const ARTIFACT_MAX_BYTES = 262_144;

const ARTIFACT_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const MAX_ARTIFACT_PATH_LENGTH = 200;
const MAX_ARTIFACT_SEGMENTS = 8;

export interface RelayEvaluatorSpec {
  command: string;
  args?: string[];
  artifactPath?: string;
  timeoutMs?: number;
}

export interface RelayEvaluatorOptions {
  candidate: string;
  /** Override for tests; defaults to `os.tmpdir()`. */
  tmpRoot?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface RelayEvaluatorResult {
  ok: boolean;
  score?: number;
  raw?: string;
  error?: string;
  durationMs: number;
}

/**
 * Validate a configured artifact path: relative, forward-slash separated,
 * bounded, and made of safe filename segments (no drive letters, no `..`).
 */
export function isValidArtifactPath(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_ARTIFACT_PATH_LENGTH) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || isAbsolute(value)) return false;
  const segments = value.split("/");
  if (segments.length > MAX_ARTIFACT_SEGMENTS) return false;
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      ARTIFACT_SEGMENT_RE.test(segment) &&
      !/^[A-Za-z]:/.test(segment),
  );
}

/** Resolve `artifactPath` inside `root`, refusing any escape from the root. */
export function resolveArtifactPath(root: string, artifactPath: string): string {
  if (!isValidArtifactPath(artifactPath)) throw new Error("invalid_artifact_path");
  const rootResolved = resolve(root);
  const full = resolve(rootResolved, artifactPath);
  const rel = relative(rootResolved, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..\\`) || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error("invalid_artifact_path");
  }
  return full;
}

/** Minimal environment for an evaluator subprocess: no tokens, no runner env. */
function evaluatorEnv(workDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const inherited = [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "WINDIR",
    "LANG",
    "LC_ALL",
  ];
  for (const key of inherited) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = workDir;
  env.USERPROFILE = workDir;
  env.TEMP = workDir;
  env.TMP = workDir;
  env.TMPDIR = workDir;
  return env;
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return RELAY_EVALUATOR_DEFAULT_TIMEOUT_MS;
  return Math.max(50, Math.min(RELAY_EVALUATOR_MAX_TIMEOUT_MS, Math.floor(value)));
}

function result(startedAt: number, fields: Partial<RelayEvaluatorResult>): RelayEvaluatorResult {
  return { ok: false, durationMs: Math.max(0, Date.now() - startedAt), ...fields };
}

function parseEvaluatorOutput(stdout: string): { ok: boolean; score?: number; raw?: string; error?: string } {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  if (last === undefined) return { ok: false, error: "evaluator_no_output" };
  const raw = last.slice(0, 500);
  let parsed: unknown;
  try {
    parsed = JSON.parse(last);
  } catch {
    return { ok: false, raw, error: "evaluator_invalid_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, raw, error: "evaluator_invalid_output" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.ok !== true) {
    const reason = typeof record.error === "string" && record.error.trim().length > 0
      ? record.error.trim().slice(0, 200)
      : "evaluator_rejected";
    return { ok: false, raw, error: reason };
  }
  if (typeof record.score !== "number" || !Number.isFinite(record.score)) {
    return { ok: false, raw, error: "evaluator_invalid_score" };
  }
  return { ok: true, score: record.score, raw };
}

export async function runEvaluator(
  spec: RelayEvaluatorSpec,
  options: RelayEvaluatorOptions,
): Promise<RelayEvaluatorResult> {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const artifactPath = spec.artifactPath ?? "artifact.txt";
  const command = typeof spec.command === "string" ? spec.command.trim() : "";
  if (command.length === 0) return result(startedAt, { ok: false, error: "evaluator_not_configured" });
  if (!isValidArtifactPath(artifactPath)) return result(startedAt, { ok: false, error: "invalid_artifact_path" });
  const args = Array.isArray(spec.args) ? spec.args.filter((arg): arg is string => typeof arg === "string") : [];
  const timeoutMs = clampTimeout(options.timeoutMs ?? spec.timeoutMs);
  const maxOutputBytes = Math.max(
    256,
    Math.min(RELAY_EVALUATOR_MAX_OUTPUT_BYTES, Math.floor(options.maxOutputBytes ?? RELAY_EVALUATOR_MAX_OUTPUT_BYTES)),
  );

  let workDir: string | null = null;
  try {
    const root = options.tmpRoot ?? tmpdir();
    mkdirSync(root, { recursive: true });
    workDir = mkdtempSync(join(root, "dirgha-relay-eval-"));
    const target = resolveArtifactPath(workDir, artifactPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, options.candidate, "utf8");
  } catch (error) {
    if (workDir !== null) {
      try {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      } catch {
        // Best-effort cleanup of the throwaway directory.
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    return result(startedAt, { ok: false, error: `evaluator_setup_failed:${message.slice(0, 120)}` });
  }

  const dir = workDir as string;
  try {
    return await new Promise<RelayEvaluatorResult>((resolvePromise) => {
      let settled = false;
      let stdout = "";
      let stdoutBytes = 0;
      let overflow = false;
      let timedOut = false;
      let child: ReturnType<typeof spawn> | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let killTimer: NodeJS.Timeout | null = null;
      let fallbackTimer: NodeJS.Timeout | null = null;

      const clearTimers = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
      };

      const finish = (fields: Partial<RelayEvaluatorResult>) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolvePromise({ ok: false, durationMs: elapsed(), ...fields });
      };

      // If a killed child does not close promptly, resolve anyway so callers
      // never hang on a stuck subprocess.
      const finishAfterKill = (errorCode: string) => {
        if (settled || fallbackTimer !== null) return;
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          finish({ ok: false, error: errorCode });
        }, 1500);
        fallbackTimer.unref?.();
      };

      const killChild = () => {
        if (!child) return;
        try {
          child.kill();
        } catch {
          // The child may already have exited.
        }
        if (killTimer === null) {
          killTimer = setTimeout(() => {
            killTimer = null;
            try {
              child?.kill("SIGKILL");
            } catch {
              // The child may already have exited.
            }
          }, 500);
          killTimer.unref?.();
        }
      };

      try {
        child = spawn(command, args, {
          cwd: dir,
          env: evaluatorEnv(dir),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finish({ ok: false, error: `evaluator_spawn_failed:${message.slice(0, 120)}` });
        return;
      }

      child.on("error", (error) => {
        const message = error instanceof Error ? error.message : String(error);
        finish({ ok: false, error: `evaluator_spawn_failed:${message.slice(0, 120)}` });
      });

      if (child.stdout) {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (settled || overflow) return;
          const chunkBytes = Buffer.byteLength(chunk, "utf8");
          if (stdoutBytes + chunkBytes > maxOutputBytes) {
            overflow = true;
            const remaining = Math.max(0, maxOutputBytes - stdoutBytes);
            if (remaining > 0) stdout += Buffer.from(chunk, "utf8").subarray(0, remaining).toString("utf8");
            killChild();
            finishAfterKill("evaluator_output_limit_exceeded");
            return;
          }
          stdoutBytes += chunkBytes;
          stdout += chunk;
        });
      }
      // Drain stderr so the child can never block on a full pipe; it is never
      // surfaced in API responses or events.
      if (child.stderr) {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", () => {
          // Discarded: evaluator stderr never enters responses or events.
        });
      }

      child.on("close", (code, signal) => {
        if (settled) return;
        if (timedOut) {
          finish({ ok: false, error: "evaluator_timeout" });
          return;
        }
        if (overflow) {
          finish({ ok: false, error: "evaluator_output_limit_exceeded" });
          return;
        }
        if (signal) {
          finish({ ok: false, error: "evaluator_terminated" });
          return;
        }
        if (code !== 0) {
          finish({ ok: false, error: `evaluator_exit_${code ?? "unknown"}` });
          return;
        }
        const parsed = parseEvaluatorOutput(stdout);
        if (!parsed.ok) {
          finish({
            ok: false,
            ...(parsed.raw !== undefined ? { raw: parsed.raw } : {}),
            error: parsed.error ?? "evaluator_error",
          });
          return;
        }
        finish({ ok: true, score: parsed.score, ...(parsed.raw !== undefined ? { raw: parsed.raw } : {}) });
      });

      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (settled) return;
        timedOut = true;
        killChild();
        // Resolve on child close (so the temp dir is not removed while the
        // process still holds its cwd); fall back if close never arrives.
        finishAfterKill("evaluator_timeout");
      }, timeoutMs);
      timeoutTimer.unref?.();
    });
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    } catch {
      // Best-effort cleanup; the directory is throwaway host state.
    }
  }
}
