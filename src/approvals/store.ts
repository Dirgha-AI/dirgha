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

import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendAuditStrict } from "../audit/writer.js";
import {
  applyCancellation,
  applyDecision,
  approvalStepUpRequirementFor,
  buildApprovalRecord,
  canonicalJson,
  redactSecrets,
  sha256Hex,
  withExpiry,
  type ApprovalKind,
  type ApprovalRecord,
  type ApprovalStatus,
  type ApprovalStepUpPolicy,
  type CancelApprovalInput,
  type CancelResult,
  type DecideApprovalInput,
  type DecisionResult,
  type QuorumVerifier,
  type RequestApprovalInput,
  type StepUpVerifier,
} from "./model.js";
import {
  DEFAULT_STEP_UP_TTL_SECONDS,
  StepUpGrantStore,
  stepUpActionDigest,
  stepUpPolicyFromEnv,
  type RecordStepUpInput,
  type StepUpGrant,
  type StepUpVerifyResult,
} from "./stepup.js";
import {
  ApprovalNonceLedgerError,
  collectNonceLedger,
  nonceUseIfSpent,
  type NonceLedgerSnapshot,
} from "./nonce-ledger.js";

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
  /**
   * Kind-based step-up policy; defaults to the conservative environment policy
   * (`spend`, `release`, `policy_override`, `data_export`). Pass an empty
   * `highRiskKinds` list to disable kind-based enforcement for this store.
   */
  stepUpPolicy?: ApprovalStepUpPolicy;
  /** Default TTL for a recorded step-up grant; defaults to 300s. */
  stepUpTtlSeconds?: number;
  /** Override for tests; defaults to `<dir>/step-up.jsonl`. */
  stepUpGrants?: StepUpGrantStore;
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
  /** Distinct S2 ticket nonces recorded in the durable nonce ledger. */
  nonces?: number;
}

export interface ApprovalNonceVerifyResult {
  valid: boolean;
  entries: number;
  duplicates?: string[];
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
  const override = process.env.DIRGHA_APPROVALS_DIR?.trim();
  return override ? override : join(homedir(), ".dirgha", "approvals");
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
  private readonly stepUpGrants: StepUpGrantStore;
  private readonly stepUpPolicy: ApprovalStepUpPolicy;
  private readonly stepUpTtlSeconds: number;
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Parsed-event cache keyed by file size + mtime. A read-only lookup (get,
   * list) reuses it instead of re-reading and re-parsing the whole log;
   * `verify()` still walks the file from scratch.
   */
  private eventCache: { size: number; mtimeMs: number; events: StoreEvent[] } | null = null;

  constructor(opts: ApprovalStoreOptions = {}) {
    this.dir = opts.dir ?? defaultApprovalsDir();
    this.logPath = join(this.dir, "queue.jsonl");
    this.now = opts.now ?? (() => new Date());
    this.verifyStepUp = opts.verifyStepUp;
    this.quorumVerifier = opts.quorumVerifier;
    this.auditWriter = opts.auditWriter ?? (appendAuditStrict as ApprovalAuditWriter);
    const envPolicy = stepUpPolicyFromEnv();
    this.stepUpPolicy = opts.stepUpPolicy ?? {
      highRiskKinds: envPolicy.highRiskKinds,
      methods: envPolicy.methods,
    };
    this.stepUpTtlSeconds = opts.stepUpTtlSeconds ?? envPolicy.ttlSeconds ?? DEFAULT_STEP_UP_TTL_SECONDS;
    this.stepUpGrants = opts.stepUpGrants ?? new StepUpGrantStore({ dir: this.dir, now: this.now });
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
    let info;
    try {
      info = await stat(this.logPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.eventCache = null;
        return [];
      }
      throw error;
    }
    const cached = this.eventCache;
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.events;
    }
    const text = await readFile(this.logPath, "utf8");
    const events: StoreEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      events.push(JSON.parse(line) as StoreEvent);
    }
    this.eventCache = { size: info.size, mtimeMs: info.mtimeMs, events };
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

  /**
   * Walk the hash chain over already-parsed events. Used by `verify()` and,
   * before an S2 ticket nonce is spent, by `decide()`: the nonce ledger is a
   * projection of this log, so a chain that does not hold cannot vouch for a
   * nonce.
   */
  private verifyChain(
    events: StoreEvent[],
  ): { valid: true } | { valid: false; reason: string; brokenAt?: string } {
    let prev = "GENESIS";
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!;
      if (!event || typeof event !== "object") {
        return { valid: false, brokenAt: `line:${index + 1}`, reason: "malformed_event" };
      }
      if (event.seq !== index + 1) {
        return {
          valid: false,
          brokenAt: event.payload?.id ?? `line:${index + 1}`,
          reason: `sequence_mismatch:${String(event.seq)}`,
        };
      }
      if (event.prevHash !== prev) {
        return {
          valid: false,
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
          brokenAt: event.payload?.id ?? `line:${index + 1}`,
          reason: "hash_mismatch",
        };
      }
      prev = event.hash;
    }
    return { valid: true };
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
    const line = `${JSON.stringify(event)}\n`;
    await appendFile(this.logPath, line, "utf8");
    if (this.eventCache) {
      // Keep the projection current without re-reading the appended file.
      this.eventCache.events.push(event);
      this.eventCache.size += Buffer.byteLength(line, "utf8");
      try {
        this.eventCache.mtimeMs = (await stat(this.logPath)).mtimeMs;
      } catch {
        this.eventCache = null;
      }
    }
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

  /**
   * Record an explicit local step-up. `scope: "action"` (when `approvalId` is
   * given) binds the grant to that approval's exact action digest; otherwise a
   * short session grant is recorded. Only the local CLI calls this directly.
   */
  async stepUp(input: Omit<RecordStepUpInput, "approval">): Promise<StepUpGrant> {
    let approval: ApprovalRecord | null = null;
    if (input.scope === "action" || input.approvalId) {
      if (!input.approvalId) throw new Error("action-bound step-up requires an approval id");
      const existing = await this.get(input.approvalId);
      if (!existing) throw new Error(`approval ${input.approvalId} not found`);
      approval = existing;
    }
    const method = (input.method ?? this.stepUpPolicy.methods[0] ?? "local-confirm").trim();
    const allowed = new Set<string>([
      ...this.stepUpPolicy.methods,
      ...(approval?.stepUp.methods ?? []),
    ]);
    if (!allowed.has(method)) {
      throw new Error(
        `step-up method "${method}" is not allowed here (allowed: ${[...allowed].join(", ") || "none"})`,
      );
    }
    return this.stepUpGrants.record({
      ...input,
      ...(approval ? { approval } : {}),
      approvalId: input.approvalId ?? null,
      ttlSeconds: input.ttlSeconds ?? this.stepUpTtlSeconds,
    });
  }

  /** Verify the persisted step-up grant log offline. */
  async verifyStepUpLog(): Promise<StepUpVerifyResult> {
    return this.stepUpGrants.verify();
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
      const requirement = approvalStepUpRequirementFor(existing, this.stepUpPolicy);
      let effectiveInput = input;
      let verifyStepUp = this.verifyStepUp;
      if (
        input.decision === "approve" &&
        requirement.required &&
        withExpiry(existing, now).status === "pending"
      ) {
        const grant = await this.stepUpGrants.findForApproval(existing, {
          deciderId: input.decidedBy,
          now,
        });
        if (grant) {
          effectiveInput = { ...input, stepUp: { method: grant.method, proof: grant.grantId } };
          verifyStepUp = (args) =>
            args.proof.proof === grant.grantId &&
            args.proof.method === grant.method &&
            args.deciderId === grant.operatorId &&
            (grant.workspaceId === null || grant.workspaceId === existing.workspaceId) &&
            (grant.scope === "session" ||
              (grant.approvalId === existing.id &&
                grant.actionDigest === stepUpActionDigest(existing))) &&
            Date.parse(grant.expiresAt) > args.now.getTime() &&
            Date.parse(grant.obtainedAt) <= args.now.getTime();
        } else if (requirement.source === "kind") {
          return {
            ok: false,
            code: "step_up_required",
            message:
              `Fresh step-up re-authentication is required for ${existing.kind} approvals ` +
              `(run: dirgha approvals step-up --for=${existing.id} --confirm)`,
            record: existing,
          };
        }
      }
      const result = await applyDecision(existing, effectiveInput, {
        now,
        verifyStepUp,
        verifyQuorum: this.quorumVerifier,
        stepUpPolicy: this.stepUpPolicy,
      });
      if (result.ok && !result.idempotent) {
        // Cross-approval nonce ledger: an S2 ticket counts once, ever. The
        // check runs before the audit entry and before the decision event is
        // appended, so the nonce and the vote that spent it are persisted by
        // the same append (never one without the other). An idempotent replay
        // is skipped: it records no new vote, and its nonce is already in the
        // log this ledger is rebuilt from.
        if (
          input.decision === "approve" &&
          (existing.quorum ?? null) !== null &&
          input.ticket &&
          typeof input.ticket.nonce === "string" &&
          input.ticket.nonce.trim().length > 0
        ) {
          const chain = this.verifyChain(events);
          if (!chain.valid) {
            throw new ApprovalNonceLedgerError(
              "nonce_ledger_corrupt",
              `approval log is not intact (${chain.reason ?? "tamper detected"}); refusing to spend an S2 ticket nonce`,
            );
          }
          const ledger = collectNonceLedger(records.values());
          if (ledger.duplicates.length > 0) {
            throw new ApprovalNonceLedgerError(
              "nonce_ledger_duplicate",
              `approval nonce ledger contains duplicate nonce(s): ${ledger.duplicates.join(", ")}; refusing to spend another`,
            );
          }
          const prior = nonceUseIfSpent(ledger, input.ticket.nonce);
          if (prior) {
            return {
              ok: false,
              code: "ticket_replayed",
              message: `S2 approval ticket nonce was already used by approval ${prior.approvalId} (ticket_replayed)`,
              record: withExpiry(existing, now),
            };
          }
        }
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

  /**
   * Verify the append-only hash chain offline; detects edits and deletions.
   * Also checks the S2 ticket-nonce ledger projected from the log, so a
   * double-spent nonce is reported by the same command.
   */
  async verify(): Promise<ApprovalVerifyResult> {
    const text = await readFile(this.logPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    const events: StoreEvent[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      try {
        events.push(JSON.parse(lines[index]!) as StoreEvent);
      } catch {
        return { valid: false, entries: lines.length, brokenAt: `line:${index + 1}`, reason: "malformed_json" };
      }
    }
    const chain = this.verifyChain(events);
    if (!chain.valid) {
      return { valid: false, entries: lines.length, brokenAt: chain.brokenAt, reason: chain.reason };
    }
    let ledger: NonceLedgerSnapshot;
    try {
      ledger = collectNonceLedger(this.replay(events).values());
    } catch (error) {
      if (error instanceof ApprovalNonceLedgerError) {
        return { valid: false, entries: lines.length, reason: error.reason };
      }
      throw error;
    }
    if (ledger.duplicates.length > 0) {
      return {
        valid: false,
        entries: lines.length,
        brokenAt: ledger.duplicates[0],
        reason: `duplicate_ticket_nonce:${ledger.duplicates[0]}`,
      };
    }
    return { valid: true, entries: lines.length, nonces: ledger.entries.size };
  }

  /**
   * Verify the durable S2 ticket-nonce ledger on its own: every ticket stored
   * on a quorum record is well formed and no nonce was spent twice. A
   * malformed log or ticket fails closed (throws / reports invalid).
   */
  async verifyNonceLedger(): Promise<ApprovalNonceVerifyResult> {
    const records = this.replay(await this.readEvents());
    try {
      const ledger = collectNonceLedger(records.values());
      if (ledger.duplicates.length > 0) {
        return {
          valid: false,
          entries: ledger.entries.size,
          duplicates: ledger.duplicates,
          reason: `duplicate_ticket_nonce:${ledger.duplicates[0]}`,
        };
      }
      return { valid: true, entries: ledger.entries.size };
    } catch (error) {
      if (error instanceof ApprovalNonceLedgerError) {
        return { valid: false, entries: 0, reason: error.reason };
      }
      throw error;
    }
  }
}

export function createLocalApprovalStore(opts: ApprovalStoreOptions = {}): LocalApprovalStore {
  return new LocalApprovalStore(opts);
}
