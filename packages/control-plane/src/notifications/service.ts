/**
 * Notification events + outbox + pluggable delivery adapter.
 *
 * Every notification is (1) written to the workspace event journal, (2) fanned
 * out to SSE clients, and (3) stored in `notification_outbox` with a redacted
 * payload. Delivery through a push or webhook adapter is best-effort and never
 * fails the request that emitted it; the default adapter records `skipped`
 * because no live push service is configured.
 */

import type { Repository } from "../db/repository.ts";
import type { EventBus } from "../events/bus.ts";
import type { AppContext } from "../http/context.ts";
import { newId } from "../lib/crypto.ts";
import { redactRecord, redactText } from "./redact.ts";
import {
  insertNotification,
  notificationById,
  recordNotificationDelivery,
  type NotificationDeliveryStatus,
  type NotificationOutboxRow,
} from "./store.ts";

export interface NotificationMessage {
  id: string;
  workspaceId: string;
  userId: string | null;
  kind: string;
  title: string;
  body: string;
  deepLink: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface NotificationDelivery {
  status: Exclude<NotificationDeliveryStatus, "pending">;
  reason?: string | null;
}

/**
 * Adapter contract for push notifications or outbound webhooks. Implementations
 * must treat the message as already redacted and must not add secrets.
 */
export interface NotificationSender {
  readonly name: string;
  deliver(message: NotificationMessage): NotificationDelivery | Promise<NotificationDelivery>;
}

/** Default sender: persists the outbox row and honestly records no adapter. */
export class OutboxNotificationSender implements NotificationSender {
  readonly name = "outbox";

  deliver(): NotificationDelivery {
    return { status: "skipped", reason: "no_adapter_configured" };
  }
}

/** In-memory sender for tests and local dry runs. */
export class MockNotificationSender implements NotificationSender {
  readonly name = "mock";
  readonly messages: NotificationMessage[] = [];

  deliver(message: NotificationMessage): NotificationDelivery {
    this.messages.push(message);
    return { status: "sent", reason: null };
  }
}

export interface NotificationEmitInput {
  workspaceId: string;
  userId?: string | null;
  kind: string;
  title: string;
  body: string;
  deepLink: string;
  data?: Record<string, unknown>;
  /** Optional timestamp shared with a source event so journal ordering stays stable. */
  createdAt?: string;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

export class NotificationService {
  readonly repo: Repository;
  readonly events: EventBus;
  readonly sender: NotificationSender;
  readonly now: () => Date;

  constructor(options: {
    repo: Repository;
    events: EventBus;
    sender?: NotificationSender;
    now?: () => Date;
  }) {
    this.repo = options.repo;
    this.events = options.events;
    this.sender = options.sender ?? new OutboxNotificationSender();
    this.now = options.now ?? (() => new Date());
  }

  emit(input: NotificationEmitInput): NotificationOutboxRow {
    const createdAt = input.createdAt ?? this.now().toISOString();
    const id = newId("ntf");
    const eventId = newId("evt");
    const title = redactText(input.title).slice(0, 200);
    const body = redactText(input.body).slice(0, 1000);
    const deepLink = redactText(input.deepLink).slice(0, 500);
    const data = redactRecord(input.data ?? {});
    const userId = input.userId ?? null;
    const message: NotificationMessage = {
      id,
      workspaceId: input.workspaceId,
      userId,
      kind: input.kind,
      title,
      body,
      deepLink,
      data,
      createdAt,
    };
    const eventPayload = redactRecord({
      notificationId: id,
      kind: input.kind,
      userId,
      title,
      body,
      deepLink,
      data,
    });
    const eventType = `notification.${input.kind}`;

    this.repo.transaction(() => {
      this.repo.appendEvent({
        id: eventId,
        workspaceId: input.workspaceId,
        type: eventType,
        payloadJson: JSON.stringify(eventPayload),
        createdAt,
      });
      insertNotification(this.repo, {
        id,
        workspaceId: input.workspaceId,
        userId,
        kind: input.kind,
        eventId,
        payloadJson: JSON.stringify({ title, body, deepLink, data }),
        createdAt,
      });
    });
    this.events.publish({
      id: eventId,
      workspaceId: input.workspaceId,
      type: eventType,
      payload: eventPayload,
      createdAt,
    });

    return this.dispatch(message);
  }

  private dispatch(message: NotificationMessage): NotificationOutboxRow {
    let outcome: NotificationDelivery | Promise<NotificationDelivery>;
    try {
      outcome = this.sender.deliver(message);
    } catch (error) {
      return this.record(message.id, {
        status: "failed",
        reason: redactText(error instanceof Error ? error.message : String(error)).slice(0, 200),
      });
    }
    if (isPromiseLike(outcome)) {
      void Promise.resolve(outcome)
        .then((delivery) => {
          this.record(message.id, delivery);
        })
        .catch((error: unknown) => {
          this.record(message.id, {
            status: "failed",
            reason: redactText(error instanceof Error ? error.message : String(error)).slice(0, 200),
          });
        });
      return notificationById(this.repo, message.id) as NotificationOutboxRow;
    }
    return this.record(message.id, outcome);
  }

  private record(id: string, delivery: NotificationDelivery): NotificationOutboxRow {
    const status = delivery.status;
    const reason = delivery.reason ? redactText(delivery.reason).slice(0, 200) : null;
    const updated = recordNotificationDelivery(this.repo, {
      id,
      adapter: this.sender.name,
      status,
      lastError: status === "failed" ? reason : null,
      deliveredAt: status === "sent" ? this.now().toISOString() : null,
    });
    return updated ?? (notificationById(this.repo, id) as NotificationOutboxRow);
  }
}

/**
 * The app always supplies a service. Hand-built test contexts get one lazily
 * (with the honest outbox-only sender) so events still land in the outbox.
 */
export function notificationServiceFor(ctx: AppContext): NotificationService {
  if (ctx.notifications) return ctx.notifications;
  const service = new NotificationService({ repo: ctx.repo, events: ctx.events, now: ctx.now });
  ctx.notifications = service;
  return service;
}
