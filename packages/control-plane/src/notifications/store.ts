/**
 * Notification outbox persistence.
 *
 * The outbox is the durable record of what a workspace was told, independent
 * of whether a push adapter was configured. Every read is workspace-scoped;
 * `listNotificationsForUser` additionally returns workspace-wide rows
 * (`user_id IS NULL`) alongside rows addressed to that user.
 */

import type { Repository } from "../db/repository.ts";

export type NotificationDeliveryStatus = "pending" | "sent" | "failed" | "skipped";

export interface NotificationOutboxRow {
  id: string;
  workspaceId: string;
  userId: string | null;
  kind: string;
  eventId: string | null;
  payloadJson: string;
  createdAt: string;
  adapter: string | null;
  status: NotificationDeliveryStatus;
  attempts: number;
  lastError: string | null;
  deliveredAt: string | null;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function toOutboxRow(row: Row): NotificationOutboxRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    userId: nullableStr(row.user_id),
    kind: str(row.kind),
    eventId: nullableStr(row.event_id),
    payloadJson: str(row.payload_json),
    createdAt: str(row.created_at),
    adapter: nullableStr(row.adapter),
    status: str(row.status) as NotificationDeliveryStatus,
    attempts: num(row.attempts),
    lastError: nullableStr(row.last_error),
    deliveredAt: nullableStr(row.delivered_at),
  };
}

export interface InsertNotificationInput {
  id: string;
  workspaceId: string;
  userId: string | null;
  kind: string;
  eventId: string | null;
  payloadJson: string;
  createdAt: string;
}

export function insertNotification(repo: Repository, input: InsertNotificationInput): NotificationOutboxRow {
  repo.db
    .prepare(
      `INSERT INTO notification_outbox
         (id, workspace_id, user_id, kind, event_id, payload_json, created_at, status, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.userId,
      input.kind,
      input.eventId,
      input.payloadJson,
      input.createdAt,
    );
  return notificationById(repo, input.id) as NotificationOutboxRow;
}

export function notificationById(repo: Repository, id: string): NotificationOutboxRow | undefined {
  const row = repo.db.prepare("SELECT * FROM notification_outbox WHERE id = ?").get(id) as Row | undefined;
  return row ? toOutboxRow(row) : undefined;
}

export function recordNotificationDelivery(
  repo: Repository,
  input: {
    id: string;
    adapter: string | null;
    status: NotificationDeliveryStatus;
    lastError: string | null;
    deliveredAt: string | null;
  },
): NotificationOutboxRow | undefined {
  repo.db
    .prepare(
      `UPDATE notification_outbox
          SET adapter = ?, status = ?, attempts = attempts + 1,
              last_error = ?, delivered_at = ?
        WHERE id = ?`,
    )
    .run(input.adapter, input.status, input.lastError, input.deliveredAt, input.id);
  return notificationById(repo, input.id);
}

export function listNotifications(repo: Repository, workspaceId: string, limit = 50): NotificationOutboxRow[] {
  const bounded = Math.min(Math.max(limit, 1), 200);
  const rows = repo.db
    .prepare(
      `SELECT * FROM notification_outbox
        WHERE workspace_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?`,
    )
    .all(workspaceId, bounded) as Row[];
  return rows.map(toOutboxRow);
}

export function listNotificationsForUser(
  repo: Repository,
  workspaceId: string,
  userId: string,
  limit = 50,
): NotificationOutboxRow[] {
  const bounded = Math.min(Math.max(limit, 1), 200);
  const rows = repo.db
    .prepare(
      `SELECT * FROM notification_outbox
        WHERE workspace_id = ? AND (user_id IS NULL OR user_id = ?)
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?`,
    )
    .all(workspaceId, userId, bounded) as Row[];
  return rows.map(toOutboxRow);
}
