/**
 * Approval adapters — one queue, many surfaces (UN4).
 *
 * Every surface (desktop, web, CLI, Mail, Sancho, mobile) consumes the same
 * `ApprovalQueueAdapter` contract. A surface adapter can be backed by the
 * local hash-chained store or by the control-plane HTTP API; `createSurfaceAdapters`
 * binds all surface names to one backing adapter so every UI reads and decides
 * the same queue.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  actionInputDigest,
  canonicalJson,
  type ApprovalAction,
  type ApprovalCancellation,
  type ApprovalDecision,
  type ApprovalKind,
  type ApprovalRecord,
  type ApprovalRequester,
  type ApprovalResource,
  type ApprovalRiskLevel,
  type ApprovalStatus,
  type ApprovalStepUpRequirement,
  type CancelApprovalInput,
  type CancelResult,
  type DecideApprovalInput,
  type DecisionResult,
  type RequestApprovalInput,
} from "./model.js";
import type { ListApprovalsFilter, LocalApprovalStore } from "./store.js";

export const APPROVAL_SURFACES = ["desktop", "web", "cli", "mail", "sancho", "mobile"] as const;
export type ApprovalSurface = (typeof APPROVAL_SURFACES)[number];

export interface ApprovalVerification {
  valid: boolean;
  entries?: number;
  brokenAt?: string;
  reason?: string;
}

export interface ApprovalQueueAdapter {
  readonly surface: ApprovalSurface;
  list(filter?: ListApprovalsFilter): Promise<ApprovalRecord[]>;
  get(id: string): Promise<ApprovalRecord | null>;
  request(input: RequestApprovalInput): Promise<ApprovalRecord>;
  decide(id: string, input: DecideApprovalInput): Promise<DecisionResult>;
  cancel(id: string, input: CancelApprovalInput): Promise<CancelResult>;
  verify(): Promise<ApprovalVerification>;
}

export class ApprovalAdapterError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApprovalAdapterError";
    this.status = status;
    this.code = code;
  }
}

export function createLocalApprovalAdapter(
  store: LocalApprovalStore,
  surface: ApprovalSurface = "cli",
): ApprovalQueueAdapter {
  return {
    surface,
    list: (filter) => store.list(filter),
    get: (id) => store.get(id),
    request: (input) => store.request(input),
    decide: (id, input) => store.decide(id, input),
    cancel: (id, input) => store.cancel(id, input),
    verify: () => store.verify(),
  };
}

/** Bind all named surfaces to one backing queue. */
export function createSurfaceAdapters(
  base: ApprovalQueueAdapter,
): Record<ApprovalSurface, ApprovalQueueAdapter> {
  const out = {} as Record<ApprovalSurface, ApprovalQueueAdapter>;
  for (const surface of APPROVAL_SURFACES) {
    out[surface] = {
      surface,
      list: (filter) => base.list(filter),
      get: (id) => base.get(id),
      request: (input) => base.request(input),
      decide: (id, input) => base.decide(id, input),
      cancel: (id, input) => base.cancel(id, input),
      verify: () => base.verify(),
    };
  }
  return out;
}

export interface HttpApprovalAdapterOptions {
  surface?: ApprovalSurface;
  baseUrl: string;
  token: string;
  workspaceId: string;
  fetchImpl?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapLegacyStatus(status: string, cancelled: boolean): ApprovalStatus {
  if (cancelled) return "cancelled";
  if (status === "refused" || status === "denied") return "denied";
  if (status === "expired" || status === "expired_unowned") return "expired";
  if (status === "approved" || status === "cancelled" || status === "pending") return status;
  return "pending";
}

export function controlPlaneDtoToApproval(dto: unknown): ApprovalRecord {
  const row = asRecord(dto);
  const legacyStatus = str(row.status, "pending");
  const cancelledRaw = row.cancelled && typeof row.cancelled === "object" ? asRecord(row.cancelled) : null;
  const canonicalStatusRaw = str(row.canonicalStatus);
  const status = (canonicalStatusRaw || mapLegacyStatus(legacyStatus, cancelledRaw !== null)) as ApprovalStatus;
  const actionRaw = asRecord(row.action);
  const tool = str(actionRaw.tool, str(row.tool));
  const action = str(actionRaw.action, str(row.action));
  const target = str(actionRaw.target, str(row.target));
  const inputDigest = str(actionRaw.inputDigest, str(row.hostDigest) || actionInputDigest(row.input ?? null));
  const s2ActionHash = nullableStr(actionRaw.s2ActionHash) ?? nullableStr(row.s2ActionHash);

  const requesterRaw = asRecord(row.requester);
  const requester: ApprovalRequester = {
    id: str(requesterRaw.id, str(row.requestedBy, "unknown")),
    kind:
      str(requesterRaw.kind) === "avatar" ||
      str(requesterRaw.kind) === "user" ||
      str(requesterRaw.kind) === "module"
        ? (str(requesterRaw.kind) as ApprovalRequester["kind"])
        : "agent",
    ...(str(requesterRaw.label) ? { label: str(requesterRaw.label) } : {}),
  };

  const resourceRaw = asRecord(row.resource);
  const resource: ApprovalResource = {
    summary: str(resourceRaw.summary, str(row.resourceSummary, `${action} ${target}`.trim())),
    diffRef: nullableStr(resourceRaw.diffRef) ?? nullableStr(row.diffRef),
    contextRef: nullableStr(resourceRaw.contextRef) ?? nullableStr(row.contextRef),
  };

  const stepUpRaw = asRecord(row.stepUp);
  const methods = Array.isArray(stepUpRaw.methods)
    ? stepUpRaw.methods.filter((m): m is string => typeof m === "string")
    : Array.isArray(row.stepUpMethods)
      ? (row.stepUpMethods as unknown[]).filter((m): m is string => typeof m === "string")
      : [];
  const stepUp: ApprovalStepUpRequirement = {
    required: stepUpRaw.required === true || row.stepUpRequired === true,
    methods,
  };

  const decisionRaw = row.decision && typeof row.decision === "object" ? asRecord(row.decision) : null;
  let decision: ApprovalDecision | null = null;
  if (decisionRaw) {
    const outcome = str(decisionRaw.outcome) === "approve" ? "approve" : "deny";
    const stepRaw = decisionRaw.stepUp && typeof decisionRaw.stepUp === "object" ? asRecord(decisionRaw.stepUp) : null;
    decision = {
      outcome,
      decidedBy: str(decisionRaw.decidedBy, str(row.decidedBy)),
      decidedAt: str(decisionRaw.decidedAt, str(row.decidedAt)),
      reason: nullableStr(decisionRaw.reason) ?? nullableStr(row.decisionNote),
      idempotencyKey: str(decisionRaw.idempotencyKey, str(row.idempotencyKey)),
      stepUp: stepRaw
        ? {
            verified: stepRaw.verified === true,
            method: nullableStr(stepRaw.method),
            proofDigest: nullableStr(stepRaw.proofDigest),
          }
        : null,
      signature: nullableStr(decisionRaw.signature) ?? nullableStr(row.decisionSignature),
    };
  } else if (row.decidedAt) {
    decision = {
      outcome: legacyStatus === "approved" ? "approve" : "deny",
      decidedBy: str(row.decidedBy),
      decidedAt: str(row.decidedAt),
      reason: nullableStr(row.decisionNote),
      idempotencyKey: str(row.idempotencyKey),
      stepUp: null,
      signature: nullableStr(row.decisionSignature),
    };
  }

  const cancelled: ApprovalCancellation | null = cancelledRaw
    ? {
        cancelledBy: str(cancelledRaw.cancelledBy, str(row.cancelledBy)),
        cancelledAt: str(cancelledRaw.cancelledAt, str(row.cancelledAt)),
        reason: nullableStr(cancelledRaw.reason) ?? nullableStr(row.cancelReason),
        idempotencyKey: str(cancelledRaw.idempotencyKey),
      }
    : null;

  const kind = (str(row.kind, "tool_action") || "tool_action") as ApprovalKind;
  const riskLevel = (str(row.riskLevel, "medium") || "medium") as ApprovalRiskLevel;
  const quorumRaw = asRecord(row.quorum);
  const quorum =
    typeof quorumRaw.m === "number" && typeof quorumRaw.n === "number"
      ? { m: quorumRaw.m, n: quorumRaw.n }
      : null;
  const votes = Array.isArray(row.votes)
    ? (row.votes.filter((vote) => vote && typeof vote === "object") as ApprovalDecision[])
    : [];
  return {
    schema: "dirgha.approval/v1",
    id: str(row.id),
    workspaceId: str(row.workspaceId),
    kind,
    requester,
    action: { tool, action, target, inputDigest, s2ActionHash },
    resource,
    riskLevel,
    stepUp,
    ttlSeconds: typeof row.ttlSeconds === "number" ? row.ttlSeconds : 900,
    createdAt: str(row.requestedAt, str(row.createdAt)),
    expiresAt: str(row.expiresAt),
    status,
    decision,
    quorum,
    votes,
    cancelled,
    auditRef: nullableStr(row.auditRef),
    receiptRef: nullableStr(row.receiptRef),
  };
}

export function createHttpApprovalAdapter(options: HttpApprovalAdapterOptions): ApprovalQueueAdapter {
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const surface = options.surface ?? "cli";

  async function call<T>(method: string, path: string, payload?: unknown): Promise<T> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.token}`,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      const error = asRecord(asRecord(parsed).error);
      throw new ApprovalAdapterError(
        response.status,
        str(error.code, "http_error"),
        str(error.message, `Request failed with ${response.status}`),
      );
    }
    return parsed as T;
  }

  async function get(id: string): Promise<ApprovalRecord | null> {
    try {
      const body = await call<{ approval?: unknown }>("GET", `/api/v1/approvals/${encodeURIComponent(id)}`);
      return body.approval ? controlPlaneDtoToApproval(body.approval) : null;
    } catch (error) {
      if (error instanceof ApprovalAdapterError && error.status === 404) return null;
      throw error;
    }
  }

  return {
    surface,
    async list(filter = {}) {
      const params = new URLSearchParams({ workspaceId: filter.workspaceId ?? options.workspaceId });
      if (filter.status) params.set("status", filter.status);
      if (filter.kind) params.set("kind", filter.kind);
      const body = await call<{ approvals?: unknown[] }>("GET", `/api/v1/approvals?${params.toString()}`);
      const records = (body.approvals ?? []).map(controlPlaneDtoToApproval);
      return filter.requesterId ? records.filter((record) => record.requester.id === filter.requesterId) : records;
    },
    get,
    async request(input) {
      const inputValue = input.action.input ?? null;
      const hostDigest = input.action.inputDigest ?? actionInputDigest(inputValue);
      const body = await call<{ approval?: unknown }>("POST", "/api/v1/approvals", {
        workspaceId: input.workspaceId || options.workspaceId,
        kind: input.kind,
        requester: input.requester,
        tool: input.action.tool,
        action: input.action.action,
        target: input.action.target,
        input: inputValue,
        hostDigest,
        resource: input.resource,
        resourceSummary: input.resource.summary,
        diffRef: input.resource.diffRef ?? null,
        contextRef: input.resource.contextRef ?? null,
        riskLevel: input.riskLevel ?? "medium",
        stepUp: input.stepUp,
        ttlSeconds: input.ttlSeconds,
      });
      if (!body.approval) throw new ApprovalAdapterError(500, "invalid_response", "Approval response missing approval");
      return controlPlaneDtoToApproval(body.approval);
    },
    async decide(id, input) {
      try {
        const body = await call<{ approval?: unknown; idempotent?: boolean }>(
          "POST",
          `/api/v1/approvals/${encodeURIComponent(id)}/decide`,
          {
            decision: input.decision,
            reason: input.reason ?? null,
            note: input.reason ?? null,
            idempotencyKey: input.idempotencyKey,
            stepUp: input.stepUp ?? null,
          },
        );
        const record = controlPlaneDtoToApproval(body.approval);
        return { ok: true, idempotent: body.idempotent === true, record };
      } catch (error) {
        if (!(error instanceof ApprovalAdapterError)) throw error;
        const record = (await get(id).catch(() => null)) as ApprovalRecord;
        const code =
          error.status === 410
            ? "expired"
            : error.status === 403 && error.code === "step_up_required"
              ? "step_up_required"
              : error.status === 404
                ? "not_found"
                : "already_decided";
        if (!record) {
          throw error;
        }
        return { ok: false, code, message: error.message, record };
      }
    },
    async cancel(id, input) {
      try {
        const body = await call<{ approval?: unknown; idempotent?: boolean }>(
          "POST",
          `/api/v1/approvals/${encodeURIComponent(id)}/cancel`,
          { reason: input.reason ?? null, idempotencyKey: input.idempotencyKey },
        );
        const record = controlPlaneDtoToApproval(body.approval);
        return { ok: true, idempotent: body.idempotent === true, record };
      } catch (error) {
        if (!(error instanceof ApprovalAdapterError)) throw error;
        const record = (await get(id).catch(() => null)) as ApprovalRecord;
        if (!record) throw error;
        const code = error.status === 410 ? "expired" : "already_decided";
        return { ok: false, code, message: error.message, record };
      }
    },
    async verify() {
      const params = new URLSearchParams({ workspaceId: options.workspaceId });
      return call<ApprovalVerification>("GET", `/api/v1/approvals/verify?${params.toString()}`);
    },
  };
}

/** Canonical request shape for a Dirgha Mail send approval. */
export function mailSendApprovalInput(args: {
  workspaceId: string;
  requester: ApprovalRequester;
  recipient: string;
  subject: string;
  messageId: string;
  preview?: string;
  ttlSeconds?: number;
  riskLevel?: ApprovalRiskLevel;
}): RequestApprovalInput {
  return {
    workspaceId: args.workspaceId,
    kind: "mail_send",
    requester: args.requester,
    action: {
      tool: "mail",
      action: "send",
      target: args.recipient,
      input: { recipient: args.recipient, subject: args.subject, messageId: args.messageId, preview: args.preview ?? null },
    },
    resource: {
      summary: `Send mail to ${args.recipient}: ${args.subject}`,
      diffRef: null,
      contextRef: `mail:message:${args.messageId}`,
    },
    riskLevel: args.riskLevel ?? "medium",
    ttlSeconds: args.ttlSeconds,
  };
}

/** Canonical request shape for a two-step clinical approval (Health / Sancho). */
export function sanchoTwoStepApprovalInput(args: {
  workspaceId: string;
  requester: ApprovalRequester;
  kind?: ApprovalKind;
  action: string;
  target: string;
  summary: string;
  contextRef: string;
  diffRef?: string | null;
  riskLevel?: ApprovalRiskLevel;
  ttlSeconds?: number;
  stepUp?: boolean | { required?: boolean; methods?: string[] };
}): RequestApprovalInput {
  return {
    workspaceId: args.workspaceId,
    kind: args.kind ?? "policy_override",
    requester: args.requester,
    action: {
      tool: "health.two_step",
      action: args.action,
      target: args.target,
      input: { action: args.action, target: args.target, contextRef: args.contextRef },
    },
    resource: {
      summary: args.summary,
      diffRef: args.diffRef ?? null,
      contextRef: args.contextRef,
    },
    riskLevel: args.riskLevel ?? "high",
    stepUp: args.stepUp ?? true,
    ttlSeconds: args.ttlSeconds,
  };
}

/** Stable digest of a canonical approval record (used by callers/verifiers). */
export function approvalRecordDigest(record: ApprovalRecord): string {
  return actionInputDigest(record);
}

export function canonicalApprovalJson(record: ApprovalRecord): string {
  return canonicalJson(record);
}

export type { ApprovalAction };
