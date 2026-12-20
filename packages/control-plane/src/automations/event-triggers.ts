/**
 * Connector event triggers for webhook routines.
 *
 * A trigger binds one automation (and therefore its optional Avatar) to one
 * connector provider. Inbound events are verified with the trigger's signing
 * secret, normalized to an internal event by the shared connector contract,
 * and deduped on `(trigger_id, provider_event_id)` before a single automation
 * run is queued. The signing secret is stored encrypted under the workspace
 * master key; only a SHA-256 hash is indexed and the plaintext is returned
 * once at creation/rotation.
 */

import type { Repository } from "../db/repository.ts";

export const EVENT_PROVIDER_IDS = ["gitlab", "linear", "jira", "datadog", "sentry", "grafana"] as const;
export type EventProviderId = (typeof EVENT_PROVIDER_IDS)[number];

export interface EventTriggerRow {
  id: string;
  automationId: string;
  workspaceId: string;
  provider: EventProviderId;
  eventTypes: string[];
  signingSecretCiphertext: string;
  signingSecretHash: string;
  enabled: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface EventDeliveryRow {
  id: string;
  triggerId: string;
  workspaceId: string;
  provider: EventProviderId;
  providerEventId: string;
  internalEventType: string;
  payloadDigest: string;
  automationRunId: string | null;
  receivedAt: string;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function parseEventTypes(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function toTrigger(row: Row): EventTriggerRow {
  return {
    id: str(row.id),
    automationId: str(row.automation_id),
    workspaceId: str(row.workspace_id),
    provider: str(row.provider) as EventProviderId,
    eventTypes: parseEventTypes(row.event_types_json),
    signingSecretCiphertext: str(row.signing_secret_ciphertext),
    signingSecretHash: str(row.signing_secret_hash),
    enabled: Number(row.enabled ?? 0),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function eventTriggerDto(row: EventTriggerRow): Record<string, unknown> {
  return {
    id: row.id,
    automationId: row.automationId,
    workspaceId: row.workspaceId,
    provider: row.provider,
    eventTypes: row.eventTypes,
    enabled: row.enabled === 1,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function eventTriggerByIdUnscoped(repo: Repository, id: string): EventTriggerRow | undefined {
  const row = repo.db.prepare("SELECT * FROM automation_event_triggers WHERE id = ?").get(id) as Row | undefined;
  return row ? toTrigger(row) : undefined;
}

export function eventTriggerById(
  repo: Repository,
  workspaceId: string,
  automationId: string,
  id: string,
): EventTriggerRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM automation_event_triggers WHERE id = ? AND workspace_id = ? AND automation_id = ?")
    .get(id, workspaceId, automationId) as Row | undefined;
  return row ? toTrigger(row) : undefined;
}

export function listEventTriggers(repo: Repository, workspaceId: string, automationId: string): EventTriggerRow[] {
  const rows = repo.db
    .prepare(
      "SELECT * FROM automation_event_triggers WHERE workspace_id = ? AND automation_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .all(workspaceId, automationId) as Row[];
  return rows.map(toTrigger);
}

export function eventTriggerByAutomationProvider(
  repo: Repository,
  automationId: string,
  provider: string,
): EventTriggerRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM automation_event_triggers WHERE automation_id = ? AND provider = ?")
    .get(automationId, provider) as Row | undefined;
  return row ? toTrigger(row) : undefined;
}

export function createEventTrigger(
  repo: Repository,
  input: {
    id: string;
    automationId: string;
    workspaceId: string;
    provider: EventProviderId;
    eventTypes: string[];
    signingSecretCiphertext: string;
    signingSecretHash: string;
    createdBy: string;
    createdAt: string;
  },
): EventTriggerRow {
  repo.db
    .prepare(
      `INSERT INTO automation_event_triggers
         (id, automation_id, workspace_id, provider, event_types_json, signing_secret_ciphertext,
          signing_secret_hash, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.automationId,
      input.workspaceId,
      input.provider,
      JSON.stringify(input.eventTypes),
      input.signingSecretCiphertext,
      input.signingSecretHash,
      input.createdBy,
      input.createdAt,
      input.createdAt,
    );
  return eventTriggerByIdUnscoped(repo, input.id) as EventTriggerRow;
}

export function deleteEventTrigger(
  repo: Repository,
  workspaceId: string,
  automationId: string,
  id: string,
): boolean {
  const result = repo.db
    .prepare("DELETE FROM automation_event_triggers WHERE id = ? AND workspace_id = ? AND automation_id = ?")
    .run(id, workspaceId, automationId);
  return Number(result.changes) > 0;
}

export function updateEventTriggerSecret(
  repo: Repository,
  workspaceId: string,
  automationId: string,
  id: string,
  signingSecretCiphertext: string,
  signingSecretHash: string,
  nowIso: string,
): EventTriggerRow | undefined {
  const result = repo.db
    .prepare(
      `UPDATE automation_event_triggers
          SET signing_secret_ciphertext = ?, signing_secret_hash = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND automation_id = ?`,
    )
    .run(signingSecretCiphertext, signingSecretHash, nowIso, id, workspaceId, automationId);
  if (Number(result.changes) === 0) return undefined;
  return eventTriggerById(repo, workspaceId, automationId, id);
}

/**
 * Record one provider delivery. Returns false when `(trigger_id, provider_event_id)`
 * already exists — the idempotency guard that keeps redeliveries from queueing
 * a second routine run. Call inside the same transaction as run creation.
 */
export function recordEventDelivery(
  repo: Repository,
  input: {
    id: string;
    triggerId: string;
    workspaceId: string;
    provider: EventProviderId;
    providerEventId: string;
    internalEventType: string;
    payloadDigest: string;
    receivedAt: string;
  },
): boolean {
  const result = repo.db
    .prepare(
      `INSERT OR IGNORE INTO automation_event_deliveries
         (id, trigger_id, workspace_id, provider, provider_event_id, internal_event_type,
          payload_digest, automation_run_id, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      input.id,
      input.triggerId,
      input.workspaceId,
      input.provider,
      input.providerEventId,
      input.internalEventType,
      input.payloadDigest,
      input.receivedAt,
    );
  return Number(result.changes) > 0;
}

export function attachDeliveryRun(repo: Repository, triggerId: string, providerEventId: string, runId: string): void {
  repo.db
    .prepare(
      "UPDATE automation_event_deliveries SET automation_run_id = ? WHERE trigger_id = ? AND provider_event_id = ?",
    )
    .run(runId, triggerId, providerEventId);
}

export function listEventDeliveries(
  repo: Repository,
  workspaceId: string,
  triggerId: string,
  limit = 50,
): EventDeliveryRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM automation_event_deliveries
        WHERE workspace_id = ? AND trigger_id = ?
        ORDER BY received_at DESC, rowid DESC LIMIT ?`,
    )
    .all(workspaceId, triggerId, Math.min(Math.max(limit, 1), 100)) as Row[];
  return rows.map((row) => ({
    id: str(row.id),
    triggerId: str(row.trigger_id),
    workspaceId: str(row.workspace_id),
    provider: str(row.provider) as EventProviderId,
    providerEventId: str(row.provider_event_id),
    internalEventType: str(row.internal_event_type),
    payloadDigest: str(row.payload_digest),
    automationRunId: typeof row.automation_run_id === "string" ? row.automation_run_id : null,
    receivedAt: str(row.received_at),
  }));
}
