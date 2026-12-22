/**
 * Signed decision-log head pin files — create and verify
 * `dirgha.guard.decision-log.head.v1` offline.
 *
 * A bare hash chain cannot detect tail truncation, so a signed pin over
 * `{ count, head }` is the artefact that makes it detectable. This module owns
 * the two operations a CLI/agent needs:
 *
 *   writeGuardDecisionLogHeadPin  — verify the chain first, sign a pin, write
 *                                   it atomically (0600, tmp + rename) so a
 *                                   crash never leaves a half-written pin.
 *   verifyGuardDecisionLogHeadPin — verify the pin's Ed25519 signature through
 *                                   the trust store, and when a log is given
 *                                   bind the pin to that log's count + head
 *                                   (a truncated or rewritten log fails).
 *
 * Both fail closed: a malformed, unsigned or tampered pin is an error, never
 * an implicit pass. Nothing here prints key material.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type { SignatureTrustOptions } from "../../receipts/receipt.js";
import type { TrustLevel } from "../../receipts/schema.js";
import {
  createGuardDecisionLogHead,
  parseDecisionLogText,
  verifyDecisionLogRecords,
  verifyDecisionLogText,
  verifyGuardDecisionLogHead,
  type GuardDecisionLogHead,
  type GuardLogVerifyOptions,
  type GuardLogVerifyResult,
} from "./decision-log.js";
import type { GuardReceiptSigner } from "./decision-receipt.js";

export interface WriteGuardHeadPinInput {
  /** Decision log to pin (read + chain-verified before signing). */
  logPath: string;
  /** Pin destination; defaults to `${logPath}.head.json`. */
  outPath?: string;
  signer: GuardReceiptSigner;
  /** Injectable timestamp for deterministic tests. */
  issuedAt?: string;
  /** Pin/trust options applied while verifying the chain before signing. */
  pin?: GuardLogVerifyOptions;
  /** Fail if the log file is missing (default true, fail closed). */
  requireLog?: boolean;
}

export interface WriteGuardHeadPinResult {
  pin: GuardDecisionLogHead;
  outPath: string;
  log: GuardLogVerifyResult;
}

export interface VerifyGuardHeadPinInput {
  pinPath: string;
  /** Optional decision log to bind the pin to (count + head). */
  logPath?: string;
  /** Trust material used to verify the pin signature (never key material). */
  trust?: SignatureTrustOptions;
}

export interface GuardHeadPinVerification {
  ok: boolean;
  reason: string;
  trust: TrustLevel;
  key_id?: string;
  count?: number;
  head?: string;
  /** Present when a log was supplied and bound. */
  log?: GuardLogVerifyResult;
}

function defaultOutPath(logPath: string): string {
  return `${logPath}.head.json`;
}

/**
 * Atomically write the pin: same-directory temp file, 0600, fsync-free rename.
 * A failure removes the temp file and rethrows (caller exits non-zero).
 */
function writeAtomically(outPath: string, body: string): void {
  const dir = dirname(outPath);
  mkdirSync(dir, { recursive: true });
  const tmp = resolve(
    dir,
    `.${randomBytes(8).toString("hex")}.head-pin.tmp`,
  );
  try {
    writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, outPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Create a signed head pin over the current log. The chain is verified first:
 * signing a pin over an already-broken chain would launder tamper evidence.
 */
export function writeGuardDecisionLogHeadPin(
  input: WriteGuardHeadPinInput,
): WriteGuardHeadPinResult {
  const logPath = resolve(input.logPath);
  const outPath = resolve(input.outPath ?? defaultOutPath(logPath));
  let text: string;
  try {
    text = readFileSync(logPath, "utf8");
  } catch (err) {
    if (input.requireLog === false) {
      text = "";
    } else {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`guard_head_pin_log_unreadable: ${message}`);
    }
  }
  const parsed = parseDecisionLogText(text);
  if (parsed.error) {
    throw new Error(`guard_head_pin_log_invalid: ${parsed.error}`);
  }
  const verification = verifyDecisionLogRecords(parsed.records, input.pin ?? {});
  if (!verification.valid) {
    throw new Error(
      `guard_head_pin_log_invalid: ${verification.reason ?? "invalid_chain"}`,
    );
  }
  const pin = createGuardDecisionLogHead(parsed.records, input.signer.privateKey, {
    keyId: input.signer.keyId,
    ...(input.issuedAt !== undefined ? { issuedAt: input.issuedAt } : {}),
  });
  writeAtomically(outPath, `${JSON.stringify(pin, null, 2)}\n`);
  return { pin, outPath, log: verification };
}

function readPin(pinPath: string): unknown {
  let text: string;
  try {
    text = readFileSync(resolve(pinPath), "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`guard_head_pin_unreadable: ${message}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("guard_head_pin_malformed: invalid_json");
  }
}

/**
 * Verify an existing head pin offline. With `logPath` the pin is additionally
 * bound to the log: a truncated prefix, an extended log or a different chain
 * all fail. Without trust material the signature is untrusted and the result
 * is a failure (fail closed), never a pass.
 */
export function verifyGuardDecisionLogHeadPin(
  input: VerifyGuardHeadPinInput,
): GuardHeadPinVerification {
  const pin = readPin(input.pinPath);
  const trustOptions: SignatureTrustOptions = input.trust ?? {};
  const shape = verifyGuardDecisionLogHead(pin, trustOptions);
  if (!shape.ok) {
    return {
      ok: false,
      reason: `pin_${shape.reason}`,
      trust: shape.trust,
      ...(shape.key_id !== undefined ? { key_id: shape.key_id } : {}),
    };
  }
  const base: GuardHeadPinVerification = {
    ok: true,
    reason: "ok",
    trust: shape.trust,
    ...(shape.key_id !== undefined ? { key_id: shape.key_id } : {}),
    ...(shape.count !== undefined ? { count: shape.count } : {}),
    ...(shape.head !== undefined ? { head: shape.head } : {}),
  };
  if (input.logPath === undefined) return base;

  let text: string;
  try {
    text = readFileSync(resolve(input.logPath), "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`guard_head_pin_log_unreadable: ${message}`);
  }
  const log = verifyDecisionLogText(text, {
    ...trustOptions,
    head: pin,
  });
  if (!log.valid) {
    return {
      ...base,
      ok: false,
      reason: log.reason ?? "log_mismatch",
      ...(log.head !== undefined ? { head: log.head } : {}),
      log,
    };
  }
  return { ...base, ok: true, reason: "ok", count: log.count, head: log.head, log };
}
