/**
 * Guard decision log — versioned, append-only, hash-chained JSONL.
 *
 * Every record carries `seq`, `prevHash` and `hash` (SHA-256 over the RFC
 * 8785 canonical record without `hash`). Inputs, resource, actor and reason
 * pass through the Guard masking pipeline before they are written. Each
 * record is also forwarded as a `permission_decision` entry through the
 * existing decision-audit writer so `dirgha audit` sees Guard decisions.
 *
 * A tampered or malformed log file is refused at construction time rather
 * than extended. A bare hash chain cannot detect tail truncation by itself;
 * pass `expectedHead` / `expectedCount` (or a signed head pin, which carries
 * both) to `verify*` and to the constructor to pin the head.
 *
 * Optional per-record canonical receipts (`receipts.signer`) and Ed25519 head
 * pins (`createGuardDecisionLogHead`) reuse the Dirgha Receipts envelope and
 * trust-store verification path.
 *
 * Appends serialize per resolved path in-process; file-backed appends also
 * take a cross-process sidecar lock (`<resolvedPath>.lock`, see
 * `decision-log-lock.ts`) around the read/verify + chain + write critical
 * section.
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { appendPrivateFile, ensurePrivateDir } from "../../utils/fs.js";
import {
  createDecisionAudit,
  type DecisionAudit,
  type DecisionAuditResolution,
  type DecisionAuditWriter,
} from "../decision-audit.js";
import { canonicalizeJcs, sha256Hex } from "../lokahi-crypto.js";
import {
  decodeBase64Strict,
  encodeBase64,
  isRecord,
  signEd25519,
  type CryptoKeyInput,
} from "../../receipts/canonical.js";
import {
  verifyEd25519WithTrust,
  type SignatureTrustOptions,
} from "../../receipts/receipt.js";
import type { CanonicalReceipt, TrustLevel } from "../../receipts/schema.js";
import {
  emitGuardDecisionReceipt,
  verifyGuardDecisionReceipt,
  type GuardReceiptSigner,
} from "./decision-receipt.js";
import {
  maskGuardRecord,
  maskGuardString,
  type GuardMaskOptions,
} from "./masking.js";
import {
  acquireGuardDecisionLogLock,
  type GuardDecisionLogLockOptions,
} from "./decision-log-lock.js";
import {
  GUARD_DECISION_LOG_SCHEMA,
  type GuardCall,
  type GuardDecision,
  type GuardEffect,
  type GuardMaskingSummary,
} from "./types.js";

export * from "./decision-log-lock.js";

export const GUARD_DECISION_LOG_VERSION = 1 as const;
export const GENESIS_HASH = "GENESIS";
export const GUARD_DECISION_LOG_HEAD_SCHEMA =
  "dirgha.guard.decision-log.head.v1" as const;
export const GUARD_DECISION_LOG_HEAD_VERSION = 1 as const;

/** Signed head pin: commits to the record count and chain head. */
export interface GuardDecisionLogHead {
  schema: typeof GUARD_DECISION_LOG_HEAD_SCHEMA;
  v: typeof GUARD_DECISION_LOG_HEAD_VERSION;
  count: number;
  head: string;
  key_id: string;
  algorithm: "Ed25519";
  issued_at: string;
  /** Base64 Ed25519 over JCS(head without signature). */
  signature: string;
}

export interface GuardDecisionLogHeadVerification {
  ok: boolean;
  reason: string;
  trust: TrustLevel;
  key_id?: string;
  count?: number;
  head?: string;
}

export interface GuardDecisionLogHeadOptions {
  keyId: string;
  /** Injectable timestamp for deterministic tests. */
  issuedAt?: string;
}

/** Per-decision canonical receipt emission. */
export interface GuardReceiptConfig {
  /** Default: true when a signer is configured. */
  enabled?: boolean;
  signer?: GuardReceiptSigner;
  /** Envelope issued_at override; defaults to the log clock. */
  issuedAt?: () => string;
  /** Envelope nonce override; defaults to 16 random bytes hex. */
  nonce?: () => string;
}

export interface GuardDecisionLogRecord {
  schema: typeof GUARD_DECISION_LOG_SCHEMA;
  v: typeof GUARD_DECISION_LOG_VERSION;
  seq: number;
  prevHash: string;
  hash: string;
  ts: string;
  decisionId: string;
  policyVersion: string;
  module: string;
  tool: string;
  action: string;
  resource: string;
  effect: GuardEffect;
  ruleIds: string[];
  reason: string;
  inputs: Record<string, unknown>;
  traceId: string;
  traceHash: string;
  masking: GuardMaskingSummary;
  /** Canonical `dirgha.receipt/v1` receipt for this decision (optional). */
  receipt?: CanonicalReceipt;
  sessionId?: string;
  callId?: string;
  actor?: string;
}

export interface GuardLogAppendInput {
  decision: GuardDecision;
  call: GuardCall;
  module: string;
  sessionId?: string;
  callId?: string;
  latencyMs?: number;
  mode?: string;
  approvalMode?: string;
  sandbox?: { mode: string; networkAllowed: boolean };
  writableRoots?: string[];
  resolution?: DecisionAuditResolution;
  /** Override generated id (tests / replay). */
  decisionId?: string;
}

export interface GuardDecisionLogOptions {
  /** Append-only JSONL file. Ignored when `writer` is provided. */
  path?: string;
  /** Injectable line sink (receives one JSON line with trailing newline). */
  writer?: (line: string) => Promise<void>;
  /** Existing decision-audit instance; defaults to strict audit writer. */
  audit?: DecisionAudit;
  /** Existing decision-audit writer; ignored when `audit` is provided. */
  auditWriter?: DecisionAuditWriter;
  now?: () => Date;
  decisionId?: () => string;
  maskKeys?: Array<string | RegExp>;
  maxResourceLength?: number;
  /** Per-decision canonical receipts; off unless a signer is configured. */
  receipts?: GuardReceiptConfig;
  /** Pin applied when opening an existing log and as defaults for verify(). */
  pin?: GuardLogVerifyOptions;
  /** Cross-process append-lock timing and test overrides. */
  lock?: GuardDecisionLogLockOptions;
}

export interface GuardLogVerifyOptions extends SignatureTrustOptions {
  expectedHead?: string;
  expectedCount?: number;
  /** Signed head pin (JSON or `GuardDecisionLogHead`); implies both pins. */
  head?: unknown;
}

export interface GuardLogVerifyResult {
  valid: boolean;
  schema: typeof GUARD_DECISION_LOG_SCHEMA;
  count: number;
  head: string;
  brokenAtSeq?: number;
  reason?: string;
  /** True when no head pin / expected count was supplied, so truncation is unchecked. */
  truncation_unchecked?: boolean;
}

export interface GuardDecisionLog {
  readonly path: string | null;
  append(input: GuardLogAppendInput): Promise<GuardDecisionLogRecord>;
  records(): GuardDecisionLogRecord[];
  head(): string;
  /** Signed head pin with the configured receipt signer; null without one. */
  headPin(opts?: { issuedAt?: string }): GuardDecisionLogHead | null;
  verify(opts?: GuardLogVerifyOptions): Promise<GuardLogVerifyResult>;
}

/**
 * Per-key append queues. Keys are resolved file paths so separate log
 * instances (and the default log shared by product entry points) serialize
 * their read-modify-write appends within this process; custom `writer` logs
 * use a per-instance symbol. Entries are removed once the tail settles, so
 * there is no `close()` to call or leak to clean up.
 */
const appendQueues = new Map<unknown, Promise<void>>();

function runSerialized<T>(key: unknown, task: () => Promise<T>): Promise<T> {
  const previous = appendQueues.get(key) ?? Promise.resolve();
  const result = previous.then(task);
  // The queue tail never rejects: a failed append must not poison later ones.
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  appendQueues.set(key, tail);
  void tail.then(() => {
    if (appendQueues.get(key) === tail) appendQueues.delete(key);
  });
  return result;
}

export function defaultGuardLogPath(): string {
  return (
    process.env.DIRGHA_GUARD_LOG ||
    join(homedir(), ".dirgha", "audit", "guard-decisions.jsonl")
  );
}

export function computeDecisionLogRecordHash(
  record: Omit<GuardDecisionLogRecord, "hash"> | GuardDecisionLogRecord,
): string {
  const body: Record<string, unknown> = {
    ...(record as Record<string, unknown>),
  };
  delete body.hash;
  return sha256Hex(canonicalizeJcs(body));
}

/**
 * Sign a head pin over the current chain: record count + head hash. Because a
 * truncated log is still a valid prefix of the hash chain, the signed pin is
 * what makes prefix truncation detectable (verify with the pin, keep it
 * outside the log's own write scope).
 */
export function createGuardDecisionLogHead(
  records: readonly GuardDecisionLogRecord[],
  privateKey: CryptoKeyInput,
  options: GuardDecisionLogHeadOptions,
): GuardDecisionLogHead {
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  if (typeof options.keyId !== "string" || options.keyId.trim().length === 0) {
    throw new Error("keyId must be a non-empty string");
  }
  const body = {
    schema: GUARD_DECISION_LOG_HEAD_SCHEMA,
    v: GUARD_DECISION_LOG_HEAD_VERSION,
    count: records.length,
    head:
      records.length === 0
        ? GENESIS_HASH
        : (records[records.length - 1] as GuardDecisionLogRecord).hash,
    key_id: options.keyId,
    algorithm: "Ed25519" as const,
    issued_at: options.issuedAt ?? new Date().toISOString(),
  };
  const signature = encodeBase64(
    signEd25519(Buffer.from(canonicalizeJcs(body), "utf8"), privateKey),
  );
  return { ...body, signature };
}

const GUARD_HEAD_FIELDS = new Set([
  "schema",
  "v",
  "count",
  "head",
  "key_id",
  "algorithm",
  "issued_at",
  "signature",
]);

/** Verify a head pin's shape and Ed25519 signature through the trust store. */
export function verifyGuardDecisionLogHead(
  head: unknown,
  options: SignatureTrustOptions = {},
): GuardDecisionLogHeadVerification {
  const fail = (
    reason: string,
    extra: Partial<GuardDecisionLogHeadVerification> = {},
  ): GuardDecisionLogHeadVerification => ({
    ok: false,
    reason,
    trust: "untrusted",
    ...extra,
  });
  if (!isRecord(head)) return fail("malformed_head");
  if (Object.keys(head).some((key) => !GUARD_HEAD_FIELDS.has(key))) {
    return fail("malformed_head");
  }
  if (head.schema !== GUARD_DECISION_LOG_HEAD_SCHEMA) return fail("unsupported_schema");
  if (head.v !== GUARD_DECISION_LOG_HEAD_VERSION) return fail("unsupported_version");
  if (
    typeof head.count !== "number" ||
    !Number.isSafeInteger(head.count) ||
    head.count < 0
  ) {
    return fail("malformed_head");
  }
  if (
    typeof head.head !== "string" ||
    (head.head !== GENESIS_HASH && !/^[0-9a-f]{64}$/.test(head.head))
  ) {
    return fail("malformed_head");
  }
  if (typeof head.key_id !== "string" || head.key_id.trim().length === 0) {
    return fail("malformed_head");
  }
  if (head.algorithm !== "Ed25519") return fail("unsupported_algorithm");
  if (typeof head.issued_at !== "string" || head.issued_at.length === 0) {
    return fail("malformed_head");
  }
  if (typeof head.signature !== "string") return fail("signature_invalid");
  const signature = decodeBase64Strict(head.signature);
  if (signature === null || signature.length !== 64) {
    return fail("signature_invalid");
  }
  const { signature: _signature, ...body } = head;
  const trust = verifyEd25519WithTrust(
    Buffer.from(canonicalizeJcs(body), "utf8"),
    signature,
    head.key_id,
    options,
  );
  if (!trust.ok) {
    return fail(trust.reason, {
      ...(trust.keyId !== undefined ? { key_id: trust.keyId } : { key_id: head.key_id }),
    });
  }
  return {
    ok: true,
    reason: "ok",
    trust: trust.trust,
    key_id: trust.keyId ?? head.key_id,
    count: head.count,
    head: head.head,
  };
}

export interface ParsedDecisionLog {
  records: GuardDecisionLogRecord[];
  error?: string;
  errorLine?: number;
}

export function parseDecisionLogText(text: string): ParsedDecisionLog {
  const records: GuardDecisionLogRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { records, error: `malformed_json_at_line_${i + 1}`, errorLine: i + 1 };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        records,
        error: `non_object_record_at_line_${i + 1}`,
        errorLine: i + 1,
      };
    }
    records.push(parsed as GuardDecisionLogRecord);
  }
  return { records };
}

export function verifyDecisionLogRecords(
  records: GuardDecisionLogRecord[],
  opts: GuardLogVerifyOptions = {},
): GuardLogVerifyResult {
  const schema = GUARD_DECISION_LOG_SCHEMA;
  if (!Array.isArray(records)) {
    return { valid: false, schema, count: 0, head: GENESIS_HASH, reason: "records_not_array" };
  }
  const fail = (seq: number, reason: string): GuardLogVerifyResult => ({
    valid: false,
    schema,
    count: records.length,
    head:
      records.length > 0 && typeof records[records.length - 1]?.hash === "string"
        ? records[records.length - 1]!.hash
        : GENESIS_HASH,
    brokenAtSeq: seq,
    reason,
  });

  let prev = GENESIS_HASH;
  for (let i = 0; i < records.length; i++) {
    const raw: unknown = records[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return fail(i, `non_object_record_at_seq_${i}`);
    }
    const r = raw as Partial<GuardDecisionLogRecord>;
    if (r.schema !== GUARD_DECISION_LOG_SCHEMA) {
      return fail(i, `unsupported_schema_at_seq_${i}`);
    }
    if (r.v !== GUARD_DECISION_LOG_VERSION) {
      return fail(i, `unsupported_version_at_seq_${i}`);
    }
    if (r.seq !== i) {
      return fail(i, `seq_gap_at_seq_${i}`);
    }
    if (r.prevHash !== prev) {
      return fail(i, `prev_hash_mismatch_at_seq_${i}`);
    }
    if (typeof r.hash !== "string" || !/^[0-9a-f]{64}$/.test(r.hash)) {
      return fail(i, `malformed_hash_at_seq_${i}`);
    }
    let expected: string;
    try {
      expected = computeDecisionLogRecordHash(r as GuardDecisionLogRecord);
    } catch {
      return fail(i, `unhashable_record_at_seq_${i}`);
    }
    if (expected !== r.hash) {
      return fail(i, `hash_mismatch_at_seq_${i}`);
    }
    // With trust material, verify the embedded receipt and bind its payload
    // to this record so a valid receipt cannot be replayed on another entry.
    if (r.receipt !== undefined) {
      const hasTrust =
        opts.keyResolver !== undefined ||
        opts.publicKey !== undefined ||
        opts.signatureVerifier !== undefined;
      if (hasTrust) {
        const verified = verifyGuardDecisionReceipt(r.receipt, {
          ...(opts.keyResolver !== undefined ? { keyResolver: opts.keyResolver } : {}),
          ...(opts.publicKey !== undefined ? { publicKey: opts.publicKey } : {}),
          ...(opts.signatureVerifier !== undefined
            ? { signatureVerifier: opts.signatureVerifier }
            : {}),
        });
        if (!verified.ok) {
          return fail(i, `receipt_${verified.reason}_at_seq_${i}`);
        }
        const payload = verified.payload ?? {};
        const bound: Array<[string, unknown]> = [
          ["verdict", r.effect],
          ["rule_ids", r.ruleIds],
          ["trace_id", r.traceId],
          ["trace_hash", r.traceHash],
          ["module", r.module],
        ];
        for (const [field, value] of bound) {
          let matches: boolean;
          try {
            matches =
              canonicalizeJcs(payload[field] ?? null) ===
              canonicalizeJcs(value ?? null);
          } catch {
            return fail(i, `receipt_binding_unhashable_at_seq_${i}`);
          }
          if (!matches) {
            return fail(i, `receipt_binding_mismatch_at_seq_${i}`);
          }
        }
      }
    }
    prev = r.hash;
  }

  const head =
    records.length === 0
      ? GENESIS_HASH
      : (records[records.length - 1] as GuardDecisionLogRecord).hash;
  const pinMismatch = (reason: string): GuardLogVerifyResult => ({
    valid: false,
    schema,
    count: records.length,
    head,
    brokenAtSeq: records.length > 0 ? records.length - 1 : 0,
    reason,
  });

  let expectedHead = opts.expectedHead;
  let expectedCount = opts.expectedCount;
  if (opts.head !== undefined) {
    const pin = verifyGuardDecisionLogHead(opts.head, opts);
    if (!pin.ok) return pinMismatch(`head_${pin.reason}`);
    if (expectedHead !== undefined && expectedHead !== pin.head) {
      return pinMismatch("head_pin_conflict");
    }
    if (expectedCount !== undefined && expectedCount !== pin.count) {
      return pinMismatch("head_pin_conflict");
    }
    expectedHead = pin.head;
    expectedCount = pin.count;
  }
  if (expectedHead !== undefined && expectedHead !== head) {
    return pinMismatch("head_mismatch");
  }
  if (expectedCount !== undefined && expectedCount !== records.length) {
    return pinMismatch("count_mismatch");
  }
  return {
    valid: true,
    schema,
    count: records.length,
    head,
    truncation_unchecked: expectedHead === undefined && expectedCount === undefined,
  };
}

export function verifyDecisionLogText(
  text: string,
  opts: GuardLogVerifyOptions = {},
): GuardLogVerifyResult {
  const parsed = parseDecisionLogText(text);
  if (parsed.error) {
    const last = parsed.records[parsed.records.length - 1];
    return {
      valid: false,
      schema: GUARD_DECISION_LOG_SCHEMA,
      count: parsed.records.length,
      head: last?.hash ?? GENESIS_HASH,
      ...(parsed.errorLine !== undefined ? { brokenAtSeq: parsed.errorLine - 1 } : {}),
      reason: parsed.error,
    };
  }
  return verifyDecisionLogRecords(parsed.records, opts);
}

export function verifyDecisionLogFile(
  path: string,
  opts: GuardLogVerifyOptions = {},
): GuardLogVerifyResult {
  const text = readFileSync(path, "utf8");
  return verifyDecisionLogText(text, opts);
}

export function createGuardDecisionLog(
  opts: GuardDecisionLogOptions = {},
): GuardDecisionLog {
  const filePath = opts.writer ? null : (opts.path ?? defaultGuardLogPath());
  const records: GuardDecisionLogRecord[] = [];
  if (filePath && existsSync(filePath)) {
    const text = readFileSync(filePath, "utf8");
    const parsed = parseDecisionLogText(text);
    if (parsed.error) {
      throw new Error(`guard_decision_log_invalid: ${parsed.error}`);
    }
    const verification = verifyDecisionLogRecords(parsed.records, opts.pin ?? {});
    if (!verification.valid) {
      throw new Error(
        `guard_decision_log_invalid: ${verification.reason ?? "invalid_chain"}`,
      );
    }
    records.push(...parsed.records);
  }

  const now = opts.now ?? (() => new Date());
  const newId = opts.decisionId ?? (() => randomUUID());
  const receiptConfig = opts.receipts;
  const receiptsEnabled =
    receiptConfig !== undefined &&
    (receiptConfig.enabled ?? receiptConfig.signer !== undefined);
  if (receiptsEnabled && !receiptConfig?.signer) {
    throw new Error("guard_receipts_requires_signer");
  }
  const receiptNonce =
    receiptConfig?.nonce ?? (() => randomBytes(16).toString("hex"));
  const maskOptions: GuardMaskOptions = {
    ...(opts.maskKeys ? { maskKeys: opts.maskKeys } : {}),
    ...(opts.maxResourceLength !== undefined
      ? { maxStringLength: opts.maxResourceLength }
      : {}),
  };
  const audit =
    opts.audit ??
    createDecisionAudit({
      ...(opts.auditWriter ? { writer: opts.auditWriter } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });

  const resolvedFilePath = filePath ? resolve(filePath) : null;

  const writeLine = async (line: string): Promise<void> => {
    if (opts.writer) {
      await opts.writer(line);
      return;
    }
    const target = resolvedFilePath ?? resolve(defaultGuardLogPath());
    await ensurePrivateDir(dirname(target));
    await appendPrivateFile(target, line);
  };

  const currentHead = (): string =>
    records.length === 0
      ? GENESIS_HASH
      : (records[records.length - 1] as GuardDecisionLogRecord).hash;

  const appendQueueKey: unknown =
    resolvedFilePath ?? Symbol("guard-decision-log-writer");

  const append = (
    input: GuardLogAppendInput,
  ): Promise<GuardDecisionLogRecord> =>
    runSerialized(appendQueueKey, async () => {
      let releaseLock: (() => Promise<void>) | undefined;
      let primaryError: unknown;
      let record!: GuardDecisionLogRecord;
      try {
        // File-backed logs are serialized within this process by the queue
        // above, then take a cross-process sidecar lock before re-reading and
        // verifying the file so separate OS processes on the same resolved path
        // chain from the latest record instead of forking the chain.
        if (resolvedFilePath !== null) {
          const lock = await acquireGuardDecisionLogLock(
            resolvedFilePath,
            opts.lock,
          );
          releaseLock = lock.release;
          let text = "";
          try {
            text = await readFile(resolvedFilePath, "utf8");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          const parsed = parseDecisionLogText(text);
          if (parsed.error) {
            throw new Error(`guard_decision_log_invalid: ${parsed.error}`);
          }
          const verification = verifyDecisionLogRecords(parsed.records);
          if (!verification.valid) {
            throw new Error(
              `guard_decision_log_invalid: ${verification.reason ?? "invalid_chain"}`,
            );
          }
          records.length = 0;
          records.push(...parsed.records);
        }

        const decision = input.decision;
        const call = input.call;
        const toolMask = maskGuardString(call.tool ?? "", maskOptions);
        const actionMask = maskGuardString(String(call.action ?? ""), maskOptions);
        const resourceMask = maskGuardString(call.target ?? "", maskOptions);
        const reasonMask = maskGuardString(decision.reason ?? "", maskOptions);
        const actorMask =
          call.actor !== undefined
            ? maskGuardString(call.actor, maskOptions)
            : undefined;
        const inputsMask = maskGuardRecord(decision.trace.inputs ?? {}, maskOptions);

        const totalRedactions =
          decision.trace.masking.redactions +
          inputsMask.redactions +
          toolMask.redactions +
          actionMask.redactions +
          resourceMask.redactions +
          reasonMask.redactions +
          (actorMask?.redactions ?? 0);
        const masking: GuardMaskingSummary = {
          applied: totalRedactions > 0,
          redactions: totalRedactions,
        };

        const seq = records.length;
        const prevHash = currentHead();
        const ts = now().toISOString();
        // Built before anything is written: a signing failure rejects the append
        // and the adapter then downgrades allow/ask to deny (fail closed).
        const receipt = receiptsEnabled
          ? emitGuardDecisionReceipt({
              decision,
              module: input.module,
              signer: receiptConfig!.signer!,
              issuedAt: receiptConfig!.issuedAt?.() ?? ts,
              nonce: receiptNonce(),
            })
          : undefined;
        const base: Omit<GuardDecisionLogRecord, "hash"> = {
          schema: GUARD_DECISION_LOG_SCHEMA,
          v: GUARD_DECISION_LOG_VERSION,
          seq,
          prevHash,
          ts,
          decisionId: input.decisionId ?? newId(),
          policyVersion: decision.policyVersion,
          module: input.module,
          tool: toolMask.value,
          action: actionMask.value,
          resource: resourceMask.value,
          effect: decision.effect,
          ruleIds: [...decision.ruleIds].sort(),
          reason: reasonMask.value,
          inputs: inputsMask.value,
          traceId: decision.trace.traceId,
          traceHash: decision.trace.traceHash,
          masking,
          ...(receipt !== undefined ? { receipt } : {}),
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(input.callId !== undefined
            ? { callId: input.callId }
            : call.id !== undefined
              ? { callId: call.id }
              : {}),
          ...(actorMask !== undefined ? { actor: actorMask.value } : {}),
        };
        const hash = computeDecisionLogRecordHash(base);
        record = { ...base, hash };

        await writeLine(`${JSON.stringify(record)}\n`);
        records.push(record);
      } catch (err) {
        primaryError = err;
        throw err;
      } finally {
        // Release only the lock we acquired, on both success and failure. A
        // release error must not mask the append's own error.
        if (releaseLock !== undefined) {
          try {
            await releaseLock();
          } catch (releaseErr) {
            if (primaryError === undefined) throw releaseErr;
          }
        }
      }

      await audit.record({
        ts: record.ts,
        kind: "permission_decision",
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(record.callId !== undefined ? { callId: record.callId } : {}),
        tool: record.tool,
        action: record.action,
        resource: record.resource,
        decision: input.decision.effect,
        resolution:
          input.resolution ??
          (input.decision.effect === "deny" ? "hard_deny" : "policy"),
        ruleIds: [...input.decision.ruleIds].sort(),
        mode: input.mode ?? "act",
        approvalMode: input.approvalMode ?? "ask",
        sandbox: input.sandbox ?? { mode: "off", networkAllowed: false },
        writableRoots: input.writableRoots ?? [],
        latencyMs: input.latencyMs ?? 0,
        reason: record.reason,
        guard: {
          schema: GUARD_DECISION_LOG_SCHEMA,
          seq: record.seq,
          hash: record.hash,
          prevHash: record.prevHash,
          traceId: record.traceId,
          traceHash: record.traceHash,
          masking: record.masking,
        },
      });

      return record;
    });

  const verify = async (
    verifyOpts: GuardLogVerifyOptions = {},
  ): Promise<GuardLogVerifyResult> => {
    const merged: GuardLogVerifyOptions = { ...(opts.pin ?? {}), ...verifyOpts };
    if (resolvedFilePath !== null) {
      const text = await readFile(resolvedFilePath, "utf8").catch(() => "");
      return verifyDecisionLogText(text, merged);
    }
    return verifyDecisionLogRecords(records, merged);
  };

  const headPin = (
    pinOpts: { issuedAt?: string } = {},
  ): GuardDecisionLogHead | null => {
    const signer = receiptConfig?.signer;
    if (signer === undefined) return null;
    return createGuardDecisionLogHead(records, signer.privateKey, {
      keyId: signer.keyId,
      ...(pinOpts.issuedAt !== undefined ? { issuedAt: pinOpts.issuedAt } : {}),
    });
  };

  return {
    path: filePath,
    append,
    records: () => [...records],
    head: currentHead,
    headPin,
    verify,
  };
}
