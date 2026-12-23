/**
 * Stable JSON envelope for machine consumers (`--json`).
 *
 * Predictable machine interface for agents: every migrated verb emits
 * exactly one JSON line, either
 *
 *   success: {"ok":true,"data":<verb payload>}
 *   failure: {"ok":false,"error":{"code":"<CODE>","message":"...","hint":"..."}}
 *
 * Key order is fixed by construction order (object literals preserve
 * insertion order) so output is byte-stable for a given payload:
 * `ok` then `data`, and `code` then `message` then `hint`. `hint` is
 * omitted entirely when not provided — never emitted as null.
 *
 * This module is deliberately dependency-free (Node builtin `process`
 * only) so it loads on the cheap help/version paths and never pulls in
 * the agent-loop module graph.
 *
 * Scope: only the verbs migrated in this change (status, doctor,
 * models list/info, keys list) emit this envelope. Streaming verbs
 * (ask/chat one-shot `--json`) remain NDJSON event streams and must
 * NOT be wrapped in the envelope.
 */
import { stdout } from "node:process";

/** Stable failure codes for envelope errors. */
export type JsonErrorCode =
  | "AUTH_REQUIRED"
  | "FORBIDDEN"
  | "INVALID_ARGUMENT"
  | "NOT_FOUND"
  | "INTERNAL"
  | "ENGINE_UNAVAILABLE"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_DENIED"
  | "CONFLICT"
  | "VERIFICATION_FAILED";

export interface JsonError {
  code: JsonErrorCode;
  message: string;
  hint?: string;
}

export interface JsonOk<T = unknown> {
  ok: true;
  data: T;
}

export interface JsonFail {
  ok: false;
  error: JsonError;
}

export type JsonEnvelope<T = unknown> = JsonOk<T> | JsonFail;

/** Success envelope. `data` is the verb payload, unchanged. */
export function ok<T>(data: T): JsonOk<T> {
  return { ok: true, data };
}

/** Failure envelope. `hint` is omitted when undefined. */
export function fail(
  code: JsonErrorCode,
  message: string,
  hint?: string,
): JsonFail {
  return {
    ok: false,
    error:
      hint === undefined ? { code, message } : { code, message, hint },
  };
}

/** Write one JSON line (`JSON.stringify(value)` + `\n`) to stdout. */
export function emitJson(value: unknown): void {
  stdout.write(`${JSON.stringify(value)}\n`);
}

/**
 * True when the subcommand argv tail carries the bare `--json` flag.
 * Mirrors the `argv.includes('--json')` checks the migrated verbs used
 * before this helper existed; `--json=<value>` forms do not count.
 */
export function isJsonFlag(argv: string[]): boolean {
  return argv.includes("--json");
}
