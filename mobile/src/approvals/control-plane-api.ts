/**
 * Concrete control-plane wiring for the mobile approval surface.
 *
 * `ApprovalApi` is the mobile round-trip's injectable transport boundary. This
 * module implements it against the canonical control-plane approval endpoints
 * and maps their DTOs onto the mobile `ApprovalSummary` shape without inventing
 * values: a field the server did not send stays absent, a status the mobile
 * sheet cannot represent fails closed instead of being relabelled.
 *
 * Nothing here logs. The bearer token is only ever placed in the request
 * header; error messages carry the server's public message, never the token.
 */

import type {
  ApprovalApi,
  ApprovalStatus,
  ApprovalSummary,
  ApprovalVoteSummary,
  Clock,
  DecideApiResult,
  DecideRequest,
  GetApiResult,
} from "./types.ts";
import { systemClock } from "./types.ts";

export interface ControlPlaneApprovalApiOptions {
  /** Control-plane origin, e.g. `https://control.example.test`. */
  baseUrl: string;
  /** Bearer token. Never logged, never included in an error message. */
  token: string;
  workspaceId?: string;
  fetchImpl?: typeof fetch;
  clock?: Clock;
}

export type ApprovalSummaryMapping =
  | { ok: true; approval: ApprovalSummary }
  | { ok: false; reason: string };

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Canonical/legacy status to the mobile sheet's states. `cancelled` is a state
 * of its own: a withdrawn record is neither denied nor expired, so it is never
 * relabelled. A status the sheet cannot present stays unsupported.
 */
function mobileStatus(canonical: string | undefined, legacy: string | undefined): ApprovalStatus | null {
  const value = canonical ?? legacy;
  switch (value) {
    case "pending":
      return "pending";
    case "approved":
      return "approved";
    case "denied":
    case "refused":
      return "refused";
    case "expired":
    case "expired_unowned":
      return "expired";
    case "cancelled":
      return "cancelled";
    default:
      return null;
  }
}

function mapVotes(raw: unknown): ApprovalVoteSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const votes: ApprovalVoteSummary[] = [];
  for (const entry of raw) {
    const vote = asRecord(entry);
    const decision = nonEmptyString(vote.decision) ?? nonEmptyString(vote.outcome);
    if (decision !== "approve" && decision !== "deny") continue;
    const approverId = nonEmptyString(vote.approverId) ?? nonEmptyString(vote.decidedBy);
    const decidedAt = nonEmptyString(vote.decidedAt) ?? nonEmptyString(vote.createdAt);
    const reason = typeof vote.reason === "string" ? vote.reason : null;
    votes.push({
      ...(approverId === undefined ? {} : { approverId }),
      decision,
      ...(decidedAt === undefined ? {} : { decidedAt }),
      reason,
    });
  }
  return votes;
}

/**
 * Map a canonical (or legacy) control-plane approval DTO to the mobile
 * summary. Fails closed on a record missing the identity/window fields or
 * carrying a status the sheet cannot present honestly.
 */
export function controlPlaneApprovalSummary(dto: unknown, now: number = Date.now()): ApprovalSummaryMapping {
  const row = asRecord(dto);
  const id = nonEmptyString(row.id);
  if (!id) return { ok: false, reason: "missing_id" };

  const action = asRecord(row.action);
  const tool = nonEmptyString(action.tool) ?? nonEmptyString(row.tool);
  const actionName = nonEmptyString(action.action) ?? nonEmptyString(row.action);
  const target = nonEmptyString(action.target) ?? nonEmptyString(row.target);
  if (!tool || !actionName || !target) return { ok: false, reason: "missing_action" };

  const requestedAt = nonEmptyString(row.requestedAt) ?? nonEmptyString(row.createdAt);
  const expiresAt = nonEmptyString(row.expiresAt);
  if (!requestedAt || !expiresAt) return { ok: false, reason: "missing_window" };
  if (Number.isNaN(Date.parse(requestedAt)) || Number.isNaN(Date.parse(expiresAt))) {
    return { ok: false, reason: "invalid_window" };
  }

  const status = mobileStatus(
    nonEmptyString(row.canonicalStatus),
    nonEmptyString(row.status),
  );
  if (!status) return { ok: false, reason: "unsupported_status" };

  // A pending record past its window is expired, whatever the transport says.
  const effectiveStatus: ApprovalStatus =
    status === "pending" && Date.parse(expiresAt) <= now ? "expired" : status;

  const decision = asRecord(row.decision);
  const decidedAt = nonEmptyString(decision.decidedAt) ?? nonEmptyString(row.decidedAt);
  const decidedBy = nonEmptyString(decision.decidedBy) ?? nonEmptyString(row.decidedBy);
  const resource = asRecord(row.resource);
  const summary = nonEmptyString(resource.summary) ?? nonEmptyString(row.resourceSummary);
  // The server's own `version` is the compare-and-set token when it sends one;
  // the digests are only the pre-CAS fallback.
  const version =
    nonEmptyString(row.version) ??
    nonEmptyString(action.inputDigest) ??
    nonEmptyString(row.hostDigest);
  const workspaceId = nonEmptyString(row.workspaceId);
  const runId = nonEmptyString(row.runId);
  const quorumRaw = asRecord(row.quorum);
  const quorum =
    typeof quorumRaw.m === "number" &&
    Number.isInteger(quorumRaw.m) &&
    typeof quorumRaw.n === "number" &&
    Number.isInteger(quorumRaw.n)
      ? { m: quorumRaw.m, n: quorumRaw.n }
      : null;
  const votes = mapVotes(row.votes);

  return {
    ok: true,
    approval: {
      id,
      ...(runId === undefined ? {} : { runId }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      tool,
      action: actionName,
      target,
      ...(summary === undefined ? {} : { summary }),
      status: effectiveStatus,
      requestedAt,
      expiresAt,
      ...(version === undefined ? {} : { version }),
      decidedAt: decidedAt ?? null,
      decidedBy: decidedBy ?? null,
      ...(quorum === null ? {} : { quorum }),
      ...(votes === undefined ? {} : { votes }),
    },
  };
}

interface RawResponse {
  status: number;
  body: unknown;
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function serverMessage(body: unknown, fallback: string): string {
  const error = asRecord(asRecord(body).error);
  return nonEmptyString(error.message) ?? nonEmptyString(asRecord(body).message) ?? fallback;
}

export function createControlPlaneApprovalApi(options: ControlPlaneApprovalApiOptions): ApprovalApi {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const clock = options.clock ?? systemClock;

  async function send(method: string, path: string, payload?: unknown): Promise<RawResponse> {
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
    let body: unknown = undefined;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, body };
  }

  function summaryFrom(body: unknown): ApprovalSummaryMapping {
    return controlPlaneApprovalSummary(asRecord(body).approval, clock.now());
  }

  function unsupported(reason: string): GetApiResult {
    return { kind: "error", status: 200, retryable: false, message: `unsupported_approval_record:${reason}` };
  }

  async function get(approvalId: string): Promise<GetApiResult> {
    let response: RawResponse;
    try {
      response = await send("GET", `/api/v1/approvals/${encodeURIComponent(approvalId)}`);
    } catch {
      return { kind: "offline", message: "network error" };
    }
    if (response.status === 200) {
      const mapped = summaryFrom(response.body);
      return mapped.ok ? { kind: "ok", approval: mapped.approval } : unsupported(mapped.reason);
    }
    const message = serverMessage(response.body, `Request failed with ${response.status}`);
    if (response.status === 401) return { kind: "unauthorized", message };
    if (response.status === 404) return { kind: "not_found", message };
    return {
      kind: "error",
      status: response.status,
      retryable: retryableStatus(response.status),
      message,
    };
  }

  async function refreshed(approvalId: string): Promise<ApprovalSummary | undefined> {
    const result = await get(approvalId);
    return result.kind === "ok" ? result.approval : undefined;
  }

  async function decide(request: DecideRequest): Promise<DecideApiResult> {
    // `baseVersion` is the action digest the person actually saw. The
    // control-plane decide route has no atomic compare-and-set yet, so this
    // pre-flight refuses a record that already changed instead of applying a
    // decision to a different action; the remaining race is documented.
    if (request.baseVersion !== undefined) {
      const current = await get(request.approvalId);
      if (current.kind !== "ok") {
        if (current.kind === "error") return current;
        return current;
      }
      if (current.approval.version !== undefined && current.approval.version !== request.baseVersion) {
        return {
          kind: "conflict",
          approval: current.approval,
          message: "approval_changed",
        };
      }
      if (current.approval.status !== "pending") {
        return {
          kind: "conflict",
          approval: current.approval,
          message: `already_${current.approval.status}`,
        };
      }
    }

    let response: RawResponse;
    try {
      response = await send("POST", `/api/v1/approvals/${encodeURIComponent(request.approvalId)}/decide`, {
        decision: request.decision === "approve" ? "approve" : "refuse",
        idempotencyKey: request.idempotencyKey,
        ...(request.note === undefined ? {} : { note: request.note }),
        ...(request.baseVersion === undefined ? {} : { baseVersion: request.baseVersion }),
      });
    } catch {
      return { kind: "offline", message: "network error" };
    }

    const message = serverMessage(response.body, `Request failed with ${response.status}`);

    if (response.status === 200 || response.status === 201 || response.status === 202) {
      const mapped = summaryFrom(response.body);
      return mapped.ok ? { kind: "ok", approval: mapped.approval } : { kind: "error", status: response.status, retryable: false, message: `unsupported_approval_record:${mapped.reason}` };
    }
    if (response.status === 401) return { kind: "unauthorized", message };
    if (response.status === 404) return { kind: "not_found", message };
    if (response.status === 410) {
      const body = asRecord(response.body);
      const inline = controlPlaneApprovalSummary(asRecord(body).approval, clock.now());
      const approval = inline.ok ? inline.approval : await refreshed(request.approvalId);
      return { kind: "expired", ...(approval === undefined ? {} : { approval }), message };
    }
    if (response.status === 409) {
      const body = asRecord(response.body);
      const inline = controlPlaneApprovalSummary(asRecord(body).approval, clock.now());
      const approval = inline.ok ? inline.approval : await refreshed(request.approvalId);
      return { kind: "conflict", ...(approval === undefined ? {} : { approval }), message };
    }
    return {
      kind: "error",
      status: response.status,
      retryable: retryableStatus(response.status),
      message,
    };
  }

  return { get, decide };
}
