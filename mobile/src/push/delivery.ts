/**
 * Foreground / background / killed delivery handling.
 *
 * - Foreground: the OS listener fires while the app is open; the payload is
 *   validated, mirrored into the in-app inbox and surfaced without navigating
 *   away from what the user is doing.
 * - Background: tapping the notification runs the action listener while the
 *   app is alive in the background; navigate to the allowlisted deep link.
 * - Killed: tapping launches the app cold; the action listener still runs and
 *   the delivery is marked killed so the router knows it is a cold-start route.
 *
 * Payloads are parsed through the strict redaction allowlist before any
 * routing; invalid payloads are ignored, never navigated.
 */

import type { PushInbox } from "./inbox.ts";
import { parsePushPayload } from "./redaction.ts";
import type {
  DeliveryState,
  PushActionEvent,
  PushLogger,
  PushNotificationEvent,
  PushPayload,
} from "./types.ts";
import { safeLog } from "./redaction.ts";

export interface DeliveryOutcome {
  handled: boolean;
  reason?: string;
  state?: DeliveryState;
  payload?: PushPayload;
  route?: string;
  navigated?: boolean;
  inboxItemId?: string;
}

export interface PushDeliveryOptions {
  inbox: PushInbox;
  navigate: (deepLink: string) => void;
  logger?: PushLogger;
}

export interface PushDelivery {
  onNotificationReceived(event: PushNotificationEvent): DeliveryOutcome;
  onActionPerformed(event: PushActionEvent, context: { coldStart: boolean }): DeliveryOutcome;
}

export function deliveryStateFor(context: { appActive: boolean; coldStart: boolean }): DeliveryState {
  if (context.appActive) return "foreground";
  return context.coldStart ? "killed" : "background";
}

export function createPushDelivery(options: PushDeliveryOptions): PushDelivery {
  function onNotificationReceived(event: PushNotificationEvent): DeliveryOutcome {
    const payload = parsePushPayload(event.data);
    if (!payload) {
      safeLog(options.logger, "push_payload_rejected", { phase: "foreground" });
      return { handled: false, reason: "invalid_payload" };
    }
    const item = options.inbox.add({
      kind: payload.kind,
      title: payload.title,
      body: payload.body,
      deepLink: payload.deepLink,
      source: "push",
      deliveryState: "foreground",
    });
    safeLog(options.logger, "push_delivered", {
      phase: "foreground",
      kind: payload.kind,
      deepLink: payload.deepLink,
    });
    return {
      handled: true,
      state: "foreground",
      payload,
      route: payload.deepLink,
      navigated: false,
      inboxItemId: item.id,
    };
  }

  function onActionPerformed(
    event: PushActionEvent,
    context: { coldStart: boolean },
  ): DeliveryOutcome {
    const state: DeliveryState = context.coldStart ? "killed" : "background";
    const payload = parsePushPayload(event.notification.data);
    if (!payload) {
      safeLog(options.logger, "push_payload_rejected", { phase: state });
      return { handled: false, reason: "invalid_payload", state };
    }
    const item = options.inbox.add({
      kind: payload.kind,
      title: payload.title,
      body: payload.body,
      deepLink: payload.deepLink,
      source: "push",
      deliveryState: state,
    });
    options.inbox.markRead(item.id);
    options.navigate(payload.deepLink);
    safeLog(options.logger, "push_opened", {
      phase: state,
      kind: payload.kind,
      deepLink: payload.deepLink,
      actionId: event.actionId,
    });
    return {
      handled: true,
      state,
      payload,
      route: payload.deepLink,
      navigated: true,
      inboxItemId: item.id,
    };
  }

  return { onNotificationReceived, onActionPerformed };
}
