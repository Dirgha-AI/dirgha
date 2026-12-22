/**
 * Local, durable, hash-chained approval store (UN4).
 *
 * The queue is an append-only JSONL log at `~/.dirgha/approvals/queue.jsonl`.
 * Each line carries `seq`, `prevHash` and `hash`; `verify()` walks the chain
 * and reports the first broken entry, so an edited or deleted line is detected
 * offline without a database. Every decision (approve, deny, cancel, expire)
 * writes an append-only audit entry through the existing CLI audit writer with
 * secrets redacted.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendAuditStrict } from "../audit/writer.js";
import {
  applyCancellation,
  applyDecision,
  buildApprovalRecord,
  canonicalJson,
  redactSecrets,
  sha256Hex,
  withExpiry,
  type ApprovalKind,
  type ApprovalRecord,
  type ApprovalStatus,
  type CancelApprovalInput,
  type CancelResult,
  type DecideApprovalInput,
  type DecisionResult,
  type QuorumVerifier,
  type RequestApprovalInput,
  type StepUpVerifier,
} from "./model.js";

export interface ApprovalAuditWriter {
  (entry: { kind: string; actor?: string; summary?: string; [key: string]: unknown }): Promise<void>;
}

export interface ApprovalStoreOptions {
  /** Directory holding `queue.jsonl`; defaults to `~/.dirgha/approvals`. */
  dir?: string;
  now?: () => Date;
  verifyStepUp?: StepUpVerifier;
  /**
   * m-of-n quorum verifier. Records with a `quorum` config only approve when
   * this accepts the collected votes; without it they stay pending (fail
   * closed). The historic single-approver path does not call it.
   */
  quorumVerifier?: QuorumVerifier;
  /** Override for tests; defaults to the CLI append-only audit writer. */
  auditWriter?: ApprovalAuditWriter;
}

export interface ListApprovalsFilter {
  workspaceId?: string;
  status?: ApprovalStatus;
  kind?: ApprovalKind;
  requesterId?: string;
}

export interface ApprovalVerifyResult {
  valid: boolean;
  entries: number;
  brokenAt?: string;
  reason?: string;
}

interface StoreEvent {
  seq: number;
  ts: string;
  type: "requested" | "decision" | "cancelled" | "expired";
  payload: ApprovalRecord;
  prevHash: string;
  hash: string;
}

export function defaultApprovalsDir(): string {
  return join(homedir(), ".dirgha", "approvals");
}

function eventHash(prevHash: string, event: Omit<StoreEvent, "hash">): string {
  return sha256Hex(
    canonicalJson({
      seq: event.seq,
      ts: event.ts,
      type: event.type,
      payload: event.payload,
      prevHash,
    }),
  );
}

export class LocalApprovalStore {
  readonly dir: string;
  readonly logPath: string;
  private readonly now: () => Date;
  private readonly verifyStepUp?: StepUpVerifier;
  private readonly quorumVerifier?: QuorumVerifier;
  private readonly auditWriter: ApprovalAuditWriter;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: ApprovalStoreOptions = {}) {
    this.dir = opts.dir ?? defaultApprovalsDir();
    this.logPath = join(this.dir, "queue.jsonl");
    this.now = opts.now ?? (() => new Date());
    this.verifyStepUp = opts.verifyStepUp;
    this.quorumVerifier = opts.quorumVerifier;
    this.auditWriter = opts.auditWriter ?? (appendAuditStrict as ApprovalAuditWriter);
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readEvents(): Promise<StoreEvent[]> {
    const text = await readFile(this.logPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const events: StoreEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      events.push(JSON.parse(line) as StoreEvent);
    }
    return events;
  }

  private replay(events: StoreEvent[]): Map<string, ApprovalRecord> {
    const records = new Map<string, ApprovalRecord>();
    for (const event of events) {
      if (event?.payload && typeof event.payload.id === "string") {
        records.set(event.payload.id, event.payload);
      }
    }
    return records;
  }

  private async appendEvent(
    events: StoreEvent[],
    type: StoreEvent["type"],
    payload: ApprovalRecord,
    ts: string,
  ): Promise<StoreEvent> {
    await mkdir(this.dir, { recursive: true });
    const prevHash = events.length > 0 ? events[events.length - 1]!.hash : "GENESIS";
    const base: Omit<StoreEvent, "hash"> = {
      seq: events.length + 1,
      ts,
      type,
      payload,
      prevHash,
    };
    const event: StoreEvent = { ...base, hash: eventHash(prevHash, base) };
    await appendFile(this.logPath, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  async request(input: RequestApprovalInput): Promise<ApprovalRecord> {
    return this.enqueue(async () => {
      const now = input.now ?? this.now();
      const record = buildApprovalRecord(input, now);
      const events = await this.readEvents();
      if (events.some((event) => event.payload?.id === record.id)) {
        throw new Error(`approval ${record.id} already exists`);
      }
      await this.appendEvent(events, "requested", record, now.toISOString());
      return record;
    });
  }

  async get(id: string): Promise<ApprovalRecord | null> {
    const records = this.replay(await this.readEvents());
    const record = records.get(id);
    if (!record) return null;
    return withExpiry(record, this.now());
  }

  async list(filter: ListApprovalsFilter = {}): Promise<ApprovalRecord[]> {
    const now = this.now();
    const records = [...this.replay(await this.readEvents()).values()]
      .map((record) => withExpiry(record, now))
      .filter((record) => {
        if (filter.workspaceId && record.workspaceId !== filter.workspaceId) return false;
        if (filter.status && record.status !== filter.status) return false;
        if (filter.kind && record.kind !== filter.kind) return false;
        if (filter.requesterId && record.requester.id !== filter.requesterId) return false;
        return true;
      });
    records.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)));
    return records;
  }

  private async recordAudit(
    action: "approve" | "deny" | "cancel" | "expire",
    record: ApprovalRecord,
    actor: string,
    reason: string | null,
    idempotencyKey: string,
    auditRef: string,
  ): Promise<void> {
    const status = record.status;
    const entry = redactSecrets({
      kind: "approval",
      actor,
      summary: `approval ${action} ${record.id} (${record.kind}) on ${record.action.tool}/${record.action.action} ${record.action.target} → ${status}`,
      approvalId: record.id,
      workspaceId: record.workspaceId,
      approvalKind: record.kind,
      action,
      status,
      requester: record.requester.id,
      reason,
      idempotencyKey,
      auditRef,
      receiptRef: record.receiptRef,
    });
    await this.auditWriter(entry);
  }

  private auditRefFor(record: ApprovalRecord, action: string, key: string): string {
    return `aud_${sha256Hex(canonicalJson({ approvalId: record.id, action, status: record.status, key })).slice(0, 24)}`;
  }

  async decide(id: string, input: DecideApprovalInput): Promise<DecisionResult> {
    return this.enqueue(async () => {
      const events = await this.readEvents();
      const records = this.replay(events);
      const existing = records.get(id);
      if (!existing) {
        return {
          ok: false,
          code: "not_found",
          message: "Approval not found",
          record: {
            schema: "dirgha.approval/v1",
            id,
            workspaceId: "",
            kind: "other",
            requester: { id: "", kind: "module" },
            action: { tool: "", action: "", target: "", inputDigest: "" },
            resource: { summary: "", diffRef: null, contextRef: null },
            riskLevel: "low",
            stepUp: { required: false, methods: [] },
            ttlSeconds: 0,
            createdAt: "",
            expiresAt: "",
            status: "expired",
            decision: null,
            cancelled: null,
            auditRef: null,
            receiptRef: null,
          },
        };
      }
      const now = input.now ?? this.now();
      const result = await applyDecision(existing, input, {
        now,
        verifyStepUp: this.verifyStepUp,
        verifyQuorum: this.quorumVerifier,
      });
      if (result.ok && !result.idempotent) {
        // A quorum vote may leave the record pending; the audit action follows
        // the vote that was cast, not the (still open) record status.
        const key =
          result.record.decision?.idempotencyKey ??
          result.record.votes?.[result.record.votes.length - 1]?.idempotencyKey ??
          "";
        const action = input.decision === "approve" ? "approve" : "deny";
        const auditRef = this.auditRefFor(result.record, action, key);
        const finalRecord = { ...result.record, auditRef };
        await this.recordAudit(
          action,
          finalRecord,
          input.decidedBy,
          input.reason ?? null,
          key,
          auditRef,
        );
        await this.appendEvent(events, "decision", finalRecord, now.toISOString());
        return { ...result, record: finalRecord };
      }
      if (!result.ok && result.code === "expired" && existing.status === "pending") {
        const expiredRecord = { ...result.record, status: "expired" as const };
        const auditRef = this.auditRefFor(expiredRecord, "expire", "");
        const finalRecord = { ...expiredRecord, auditRef };
        await this.recordAudit("expire", finalRecord, input.decidedBy, "expired before decision", "", auditRef);
        await this.appendEvent(events, "expired", finalRecord, now.toISOString());
        return { ...result, record: finalRecord };
      }
      return result;
    });
  }

  async cancel(id: string, input: CancelApprovalInput): Promise<CancelResult> {
    return this.enqueue(async () => {
      const events = await this.readEvents();
      const existing = this.replay(events).get(id);
      if (!existing) {
        return {
          ok: false,
          code: "not_found",
          message: "Approval not found",
          record: {
            schema: "dirgha.approval/v1",
            id,
            workspaceId: "",
            kind: "other",
            requester: { id: "", kind: "module" },
            action: { tool: "", action: "", target: "", inputDigest: "" },
            resource: { summary: "", diffRef: null, contextRef: null },
            riskLevel: "low",
            stepUp: { required: false, methods: [] },
            ttlSeconds: 0,
            createdAt: "",
            expiresAt: "",
            status: "expired",
            decision: null,
            cancelled: null,
            auditRef: null,
            receiptRef: null,
          },
        };
      }
      const now = input.now ?? this.now();
      const result = applyCancellation(existing, input, now);
      if (result.ok && !result.idempotent) {
        const key = result.record.cancelled?.idempotencyKey ?? "";
        const auditRef = this.auditRefFor(result.record, "cancel", key);
        const finalRecord = { ...result.record, auditRef };
        await this.recordAudit("cancel", finalRecord, input.cancelledBy, input.reason ?? null, key, auditRef);
        await this.appendEvent(events, "cancelled", finalRecord, now.toISOString());
        return { ...result, record: finalRecord };
      }
      if (!result.ok && result.code === "expired" && existing.status === "pending") {
        const expiredRecord = { ...result.record, status: "expired" as const };
        const auditRef = this.auditRefFor(expiredRecord, "expire", "");
        const finalRecord = { ...expiredRecord, auditRef };
        await this.recordAudit("expire", finalRecord, input.cancelledBy, "expired before cancellation", "", auditRef);
        await this.appendEvent(events, "expired", finalRecord, now.toISOString());
        return { ...result, record: finalRecord };
      }
      return result;
    });
  }

  /** Verify the append-only hash chain offline; detects edits and deletions. */
  async verify(): Promise<ApprovalVerifyResult> {
    const text = await readFile(this.logPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    let prev = "GENESIS";
    for (let index = 0; index < lines.length; index += 1) {
      let event: StoreEvent;
      try {
        event = JSON.parse(lines[index]!) as StoreEvent;
      } catch {
        return { valid: false, entries: lines.length, brokenAt: `line:${index + 1}`, reason: "malformed_json" };
      }
      if (!event || typeof event !== "object") {
        return { valid: false, entries: lines.length, brokenAt: `line:${index + 1}`, reason: "malformed_event" };
      }
      if (event.seq !== index + 1) {
        return {
          valid: false,
          entries: lines.length,
          brokenAt: event.payload?.id ?? `line:${index + 1}`,
          reason: `sequence_mismatch:${String(event.seq)}`,
        };
      }
      if (event.prevHash !== prev) {
        return {
          valid: false,
          entries: lines.length,
          brokenAt: event.payload?.id ?? `line:${index + 1}`,
          reason: "prev_hash_mismatch",
        };
      }
      const expected = eventHash(prev, {
        seq: event.seq,
        ts: event.ts,
        type: event.type,
        payload: event.payload,
        prevHash: event.prevHash,
      });
      if (event.hash !== expected) {
        return {
          valid: false,
          entries: lines.length,
          brokenAt: event.payload?.id ?? `line:${index + 1}`,
          reason: "hash_mismatch",
        };
      }
      prev = event.hash;
    }
    return { valid: true, entries: lines.length };
  }
}

export function createLocalApprovalStore(opts: ApprovalStoreOptions = {}): LocalApprovalStore {
  return new LocalApprovalStore(opts);
}
