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
 * pass `expectedHead` / `expectedCount` to `verify*` to pin the head.
 */

import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createDecisionAudit,
  type DecisionAudit,
  type DecisionAuditResolution,
  type DecisionAuditWriter,
} from "../decision-audit.js";
import { canonicalizeJcs, sha256Hex } from "../lokahi-crypto.js";
import {
  maskGuardRecord,
  maskGuardString,
  type GuardMaskOptions,
} from "./masking.js";
import {
  GUARD_DECISION_LOG_SCHEMA,
  type GuardCall,
  type GuardDecision,
  type GuardEffect,
  type GuardMaskingSummary,
} from "./types.js";

export const GUARD_DECISION_LOG_VERSION = 1 as const;
export const GENESIS_HASH = "GENESIS";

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
}

export interface GuardLogVerifyOptions {
  expectedHead?: string;
  expectedCount?: number;
}

export interface GuardLogVerifyResult {
  valid: boolean;
  schema: typeof GUARD_DECISION_LOG_SCHEMA;
  count: number;
  head: string;
  brokenAtSeq?: number;
  reason?: string;
}

export interface GuardDecisionLog {
  readonly path: string | null;
  append(input: GuardLogAppendInput): Promise<GuardDecisionLogRecord>;
  records(): GuardDecisionLogRecord[];
  head(): string;
  verify(opts?: GuardLogVerifyOptions): Promise<GuardLogVerifyResult>;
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
    prev = r.hash;
  }

  const head =
    records.length === 0
      ? GENESIS_HASH
      : (records[records.length - 1] as GuardDecisionLogRecord).hash;
  if (opts.expectedHead !== undefined && opts.expectedHead !== head) {
    return {
      valid: false,
      schema,
      count: records.length,
      head,
      brokenAtSeq: records.length > 0 ? records.length - 1 : 0,
      reason: "head_mismatch",
    };
  }
  if (opts.expectedCount !== undefined && opts.expectedCount !== records.length) {
    return {
      valid: false,
      schema,
      count: records.length,
      head,
      brokenAtSeq: records.length > 0 ? records.length - 1 : 0,
      reason: "count_mismatch",
    };
  }
  return { valid: true, schema, count: records.length, head };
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
    const verification = verifyDecisionLogRecords(parsed.records);
    if (!verification.valid) {
      throw new Error(
        `guard_decision_log_invalid: ${verification.reason ?? "invalid_chain"}`,
      );
    }
    records.push(...parsed.records);
  }

  const now = opts.now ?? (() => new Date());
  const newId = opts.decisionId ?? (() => randomUUID());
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

  const writeLine = async (line: string): Promise<void> => {
    if (opts.writer) {
      await opts.writer(line);
      return;
    }
    const target = filePath ?? defaultGuardLogPath();
    await mkdir(dirname(target), { recursive: true });
    await appendFile(target, line, "utf8");
  };

  const currentHead = (): string =>
    records.length === 0
      ? GENESIS_HASH
      : (records[records.length - 1] as GuardDecisionLogRecord).hash;

  const append = async (
    input: GuardLogAppendInput,
  ): Promise<GuardDecisionLogRecord> => {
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
    const base: Omit<GuardDecisionLogRecord, "hash"> = {
      schema: GUARD_DECISION_LOG_SCHEMA,
      v: GUARD_DECISION_LOG_VERSION,
      seq,
      prevHash,
      ts: now().toISOString(),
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
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.callId !== undefined
        ? { callId: input.callId }
        : call.id !== undefined
          ? { callId: call.id }
          : {}),
      ...(actorMask !== undefined ? { actor: actorMask.value } : {}),
    };
    const hash = computeDecisionLogRecordHash(base);
    const record: GuardDecisionLogRecord = { ...base, hash };

    await writeLine(`${JSON.stringify(record)}\n`);
    records.push(record);

    await audit.record({
      ts: record.ts,
      kind: "permission_decision",
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(record.callId !== undefined ? { callId: record.callId } : {}),
      tool: toolMask.value,
      action: actionMask.value,
      resource: resourceMask.value,
      decision: decision.effect,
      resolution:
        input.resolution ??
        (decision.effect === "deny" ? "hard_deny" : "policy"),
      ruleIds: [...decision.ruleIds].sort(),
      mode: input.mode ?? "act",
      approvalMode: input.approvalMode ?? "ask",
      sandbox: input.sandbox ?? { mode: "off", networkAllowed: false },
      writableRoots: input.writableRoots ?? [],
      latencyMs: input.latencyMs ?? 0,
      reason: reasonMask.value,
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
  };

  const verify = async (
    verifyOpts: GuardLogVerifyOptions = {},
  ): Promise<GuardLogVerifyResult> => {
    if (filePath) {
      const text = await readFile(filePath, "utf8").catch(() => "");
      return verifyDecisionLogText(text, verifyOpts);
    }
    return verifyDecisionLogRecords(records, verifyOpts);
  };

  return {
    path: filePath,
    append,
    records: () => [...records],
    head: currentHead,
    verify,
  };
}
