/**
 * Workspace event journal + SSE fan-out shared by the multiplayer slice.
 *
 * Every realtime mutation writes the durable `events` row first and then
 * publishes to the in-process bus so connected clients receive the frame and
 * reconnecting clients can replay from `Last-Event-ID`.
 */

import type { AppContext } from "../http/context.ts";
import { newId } from "../lib/crypto.ts";

export interface PublishedEvent {
  id: string;
  workspaceId: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

export function publishWorkspaceEvent(
  ctx: AppContext,
  type: string,
  workspaceId: string,
  payload: unknown,
): PublishedEvent {
  const event: PublishedEvent = {
    id: newId("evt"),
    workspaceId,
    type,
    payload,
    createdAt: ctx.now().toISOString(),
  };
  ctx.repo.appendEvent({
    id: event.id,
    workspaceId: event.workspaceId,
    type: event.type,
    payloadJson: JSON.stringify(event.payload),
    createdAt: event.createdAt,
  });
  ctx.events.publish(event);
  return event;
}
