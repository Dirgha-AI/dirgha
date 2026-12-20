/**
 * Strict push payload redaction.
 *
 * A push payload is visible on the lock screen and transits the push provider.
 * It carries identifiers plus fixed generic copy only — never prompts, diffs,
 * file contents, tool output, or health data. The builder has no free-form
 * title/body/content fields, so sensitive text has nowhere to go.
 */

import type { PushChannelId, PushLogger, PushNotificationKind, PushPayload } from "./types.ts";

export interface PushPayloadIds {
  approvalId?: string;
  runId?: string;
  alertId?: string;
  workspaceId?: string;
}

export interface BuildPushPayloadInput {
  kind: PushNotificationKind;
  ids: PushPayloadIds;
  expiresAt?: string;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SENSITIVE_KEY_PATTERN =
  /(token|secret|password|passwd|authorization|cookie|prompt|diff|content|phi|patient|body|message|title|transcript|tool)/i;
const TOKEN_VALUE_PATTERN = /^(?:drg_[A-Za-z0-9]+|[A-Za-z0-9:_.-]{20,})$/;

const CHANNEL_BY_KIND: Record<PushNotificationKind, PushChannelId> = {
  approval: "approvals",
  run: "runs",
  alert: "alerts",
};

const COPY_BY_KIND: Record<PushNotificationKind, { title: string; body: string }> = {
  approval: {
    title: "Approval needed",
    body: "A workspace action is waiting for your decision.",
  },
  run: {
    title: "Run update",
    body: "A workspace run needs your attention.",
  },
  alert: {
    title: "Dirgha alert",
    body: "A workspace alert needs review.",
  },
};

function validId(value: string | undefined): string | undefined {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) return undefined;
  return value;
}

function deepLinkFor(kind: PushNotificationKind, ids: PushPayloadIds): string | null {
  if (kind === "approval") {
    const approvalId = validId(ids.approvalId);
    return approvalId ? `/approvals/${approvalId}` : null;
  }
  if (kind === "run") {
    const runId = validId(ids.runId);
    return runId ? `/runs/${runId}` : null;
  }
  const alertId = validId(ids.alertId);
  return alertId ? `/alerts/${alertId}` : "/alerts";
}

export function buildPushPayload(input: BuildPushPayloadInput): PushPayload {
  const ids: PushPayloadIds = {
    approvalId: validId(input.ids.approvalId),
    runId: validId(input.ids.runId),
    alertId: validId(input.ids.alertId),
    workspaceId: validId(input.ids.workspaceId),
  };
  const deepLink = deepLinkFor(input.kind, ids);
  if (!deepLink) {
    throw new Error(`Push payload for "${input.kind}" requires a valid identifier`);
  }
  const copy = COPY_BY_KIND[input.kind];
  const payload: PushPayload = {
    version: 1,
    kind: input.kind,
    channelId: CHANNEL_BY_KIND[input.kind],
    title: copy.title,
    body: copy.body,
    deepLink,
  };
  if (ids.approvalId) payload.approvalId = ids.approvalId;
  if (ids.runId) payload.runId = ids.runId;
  if (ids.alertId) payload.alertId = ids.alertId;
  if (ids.workspaceId) payload.workspaceId = ids.workspaceId;
  if (input.expiresAt !== undefined) {
    if (!ISO_PATTERN.test(input.expiresAt)) {
      throw new Error("expiresAt must be an ISO-8601 UTC timestamp");
    }
    payload.expiresAt = input.expiresAt;
  }
  return payload;
}

/**
 * Validate untrusted data from the push provider. Only allowlisted fields
 * survive; malformed payloads and non-allowlisted deep links are rejected.
 */
export function parsePushPayload(raw: unknown): PushPayload | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return null;
  const kind = record.kind;
  if (kind !== "approval" && kind !== "run" && kind !== "alert") return null;
  const ids: PushPayloadIds = {
    approvalId: typeof record.approvalId === "string" ? record.approvalId : undefined,
    runId: typeof record.runId === "string" ? record.runId : undefined,
    alertId: typeof record.alertId === "string" ? record.alertId : undefined,
    workspaceId: typeof record.workspaceId === "string" ? record.workspaceId : undefined,
  };
  const expectedLink = deepLinkFor(kind, ids);
  if (!expectedLink) return null;
  if (record.deepLink !== undefined && record.deepLink !== expectedLink) return null;
  const expiresAt =
    typeof record.expiresAt === "string" && ISO_PATTERN.test(record.expiresAt)
      ? record.expiresAt
      : undefined;
  return buildPushPayload({ kind, ids, expiresAt });
}

/** Recursively drop/redact sensitive log fields and token-like values. */
export function sanitizeLogValue(value: unknown): unknown {
  if (typeof value === "string") {
    return TOKEN_VALUE_PATTERN.test(value) ? "[redacted]" : value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeLogValue(item));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[redacted]";
        continue;
      }
      out[key] = sanitizeLogValue(nested);
    }
    return out;
  }
  return value;
}

export function sanitizeLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  return sanitizeLogValue(fields) as Record<string, unknown>;
}

export function safeLog(logger: PushLogger | undefined, event: string, fields: Record<string, unknown> = {}): void {
  if (!logger) return;
  logger({ event, fields: sanitizeLogFields(fields) });
}
