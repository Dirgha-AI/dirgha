/**
 * Verify acceptance evidence — machine-verifiable record of `dirgha verify`.
 *
 * Each attempt records the acceptance command, whether it actually ran, its
 * exit code, timeout state, duration, output digests and bounded excerpts,
 * plus the agent's stop reason. The top-level evidence object is the payload
 * of a signed `verify.attempt` receipt when a local Dirgha ID key exists.
 *
 * "No finding" is never "verified": `verified` is true only when an
 * acceptance attempt actually ran to completion and exited 0. A command that
 * could not spawn, timed out, or was never reached leaves `verified: false`
 * with an explicit reason.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  signReceipt,
  verifyReceipt,
  type ReceiptVerifyOptions,
} from "../receipts/receipt.js";
import type {
  CanonicalReceipt,
  ReceiptVerification,
} from "../receipts/schema.js";
import type { GuardReceiptSigner } from "../safety/guard/decision-receipt.js";

/** Schema marker for the top-level evidence object and its receipt payload. */
export const VERIFY_EVIDENCE_SCHEMA = "dirgha.verify-evidence/1" as const;
/** Schema marker for one attempt's evidence. */
export const VERIFY_ATTEMPT_SCHEMA = "dirgha.verify-attempt/1" as const;
/** Receipt kind for signed verify evidence. */
export const VERIFY_ATTEMPT_RECEIPT_KIND = "verify.attempt" as const;

/** Maximum characters kept in each stdout/stderr excerpt. */
export const EVIDENCE_EXCERPT_CHARS = 400;
const EXCERPT_TAIL_CHARS = 100;

export type VerifyAttemptVerdict = "passed" | "failed" | "not_run";
export type VerifyOutcome = "passed" | "failed";

export interface VerifyAttemptEvidence {
  schema: typeof VERIFY_ATTEMPT_SCHEMA;
  /** 1-based attempt index. */
  attempt: number;
  sessionId: string;
  agentStopReason: string;
  agentOk: boolean;
  acceptCommand: string;
  /** Exit code, or null when the command could not run. */
  acceptExit: number | null;
  /** True only when the acceptance process spawned and exited. */
  ran: boolean;
  timedOut: boolean;
  durationMs: number;
  stdoutDigest: string;
  stderrDigest: string;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  passed: boolean;
  verdict: VerifyAttemptVerdict;
  /** Spawn error message when `ran` is false. */
  error?: string;
}

export interface VerifyEvidence {
  schema: typeof VERIFY_EVIDENCE_SCHEMA;
  goal: string;
  acceptCommand: string;
  cwd: string;
  attempts: VerifyAttemptEvidence[];
  outcome: VerifyOutcome;
  /** True only when an acceptance attempt ran to completion and exited 0. */
  verified: boolean;
  verifiedBy?: { attempt: number; exitCode: 0; durationMs: number };
  reason?: string;
}

export interface VerifyAttemptInput {
  attempt: number;
  sessionId: string;
  agentStopReason: string;
  agentOk: boolean;
  acceptCommand: string;
  acceptExit: number | null;
  ran: boolean;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface VerifyEvidenceInput {
  goal: string;
  acceptCommand: string;
  cwd: string;
  attempts: VerifyAttemptEvidence[];
}

/** `sha256:<hex>` digest of one output stream. */
export function sha256Digest(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/**
 * Bound one output excerpt to `maxChars` characters, keeping the head and the
 * tail (where test summaries and compiler errors live) with a single marker
 * between them. The returned string never exceeds `maxChars`.
 */
export function boundedExcerpt(
  text: string,
  maxChars: number = EVIDENCE_EXCERPT_CHARS,
): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const tailBudget = Math.min(EXCERPT_TAIL_CHARS, Math.floor(maxChars / 4));
  const headBudget = Math.max(0, maxChars - tailBudget - 32);
  const omitted = text.length - headBudget - tailBudget;
  const marker = `\n…[${omitted} chars omitted]…\n`;
  const room = maxChars - marker.length;
  if (room < 2) return text.slice(0, maxChars);
  const tail = Math.min(tailBudget, room);
  const head = Math.max(0, room - tail);
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

/** Build one attempt's evidence from the observed acceptance run. */
export function buildVerifyAttemptEvidence(
  input: VerifyAttemptInput,
): VerifyAttemptEvidence {
  const ran = input.ran;
  const timedOut = ran && input.timedOut;
  const acceptExit = ran ? input.acceptExit : null;
  const passed = ran && !timedOut && acceptExit === 0;
  const verdict: VerifyAttemptVerdict = passed
    ? "passed"
    : ran
      ? "failed"
      : "not_run";
  return {
    schema: VERIFY_ATTEMPT_SCHEMA,
    attempt: input.attempt,
    sessionId: input.sessionId,
    agentStopReason: input.agentStopReason,
    agentOk: input.agentOk,
    acceptCommand: input.acceptCommand,
    acceptExit,
    ran,
    timedOut,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    stdoutDigest: sha256Digest(input.stdout),
    stderrDigest: sha256Digest(input.stderr),
    stdoutExcerpt: boundedExcerpt(input.stdout),
    stderrExcerpt: boundedExcerpt(input.stderr),
    passed,
    verdict,
    ...(input.error ? { error: input.error } : {}),
  };
}

/**
 * Build the top-level evidence object. `verified` is true only when an
 * attempt actually ran to completion and exited 0; otherwise `reason` names
 * why the run is not verified.
 */
export function buildVerifyEvidence(input: VerifyEvidenceInput): VerifyEvidence {
  const passing = input.attempts.find((attempt) => attempt.passed);
  const verified = passing !== undefined;
  const last = input.attempts[input.attempts.length - 1];
  const reason = verified
    ? undefined
    : last === undefined
      ? "no_attempts"
      : !last.ran
        ? "acceptance_command_did_not_run"
        : last.timedOut
          ? "acceptance_command_timed_out"
          : "acceptance_command_failed";
  return {
    schema: VERIFY_EVIDENCE_SCHEMA,
    goal: input.goal,
    acceptCommand: input.acceptCommand,
    cwd: input.cwd,
    attempts: input.attempts,
    outcome: verified ? "passed" : "failed",
    verified,
    ...(passing
      ? {
          verifiedBy: {
            attempt: passing.attempt,
            exitCode: 0 as const,
            durationMs: passing.durationMs,
          },
        }
      : {}),
    ...(reason ? { reason } : {}),
  };
}

/** Deterministic receipt payload for one verify evidence object. */
export function buildVerifyEvidenceReceiptPayload(
  evidence: VerifyEvidence,
): Record<string, unknown> {
  return {
    source_schema: VERIFY_EVIDENCE_SCHEMA,
    goal: evidence.goal,
    accept_command: evidence.acceptCommand,
    cwd: evidence.cwd,
    outcome: evidence.outcome,
    verified: evidence.verified,
    ...(evidence.verifiedBy ? { verified_by: evidence.verifiedBy } : {}),
    ...(evidence.reason ? { reason: evidence.reason } : {}),
    attempts: evidence.attempts,
  };
}

/** Emit a canonical `dirgha.receipt/v1` receipt for one verify evidence object. */
export function emitVerifyEvidenceReceipt(input: {
  evidence: VerifyEvidence;
  signer: GuardReceiptSigner;
  issuedAt?: string;
  nonce?: string;
}): CanonicalReceipt {
  return signReceipt(
    buildVerifyEvidenceReceiptPayload(input.evidence),
    input.signer.privateKey,
    {
      keyId: input.signer.keyId,
      kind: VERIFY_ATTEMPT_RECEIPT_KIND,
      ...(input.issuedAt !== undefined ? { issuedAt: input.issuedAt } : {}),
      ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
    },
  );
}

/** Offline-verify a `verify.attempt` receipt. */
export function verifyVerifyEvidenceReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  const result = verifyReceipt(receipt, options);
  if (!result.ok) return result;
  if (
    typeof receipt === "object" &&
    receipt !== null &&
    !Array.isArray(receipt) &&
    (receipt as Record<string, unknown>).kind !== VERIFY_ATTEMPT_RECEIPT_KIND
  ) {
    return { ...result, ok: false, reason: "unexpected_kind", state: "failed" };
  }
  return result;
}
