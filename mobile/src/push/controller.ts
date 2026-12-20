/**
 * Push controller: permission → channels → listeners → registration.
 *
 * Permission denied (or an unavailable plugin) never requests a token and
 * never calls register(); it falls back to the in-app inbox with honest copy.
 * On grant, listeners are attached before register() so the first token event
 * is never missed; a later registration event with a new token refreshes the
 * server registry instead of silently keeping a stale token.
 */

import type { PushAdapter } from "./adapter.ts";
import { setupAndroidChannels } from "./channels.ts";
import type { PushDelivery } from "./delivery.ts";
import type { PushInbox } from "./inbox.ts";
import { safeLog } from "./redaction.ts";
import type { DeviceTokenRegistry, TokenSyncResult } from "./registry.ts";
import type {
  DeliveryState,
  PushActionEvent,
  PushChannelId,
  PushLogger,
  PushNotificationEvent,
  PushPlatform,
} from "./types.ts";

export type PushMode = "push" | "inbox_fallback" | "unavailable";

export interface PushControllerOptions {
  adapter: PushAdapter;
  registry: DeviceTokenRegistry;
  inbox: PushInbox;
  delivery: PushDelivery;
  platform: PushPlatform;
  workspaceId: string;
  deviceId: string;
  appVersion?: string;
  logger?: PushLogger;
  /** Returns true once when the app was cold-started by a notification tap. */
  consumeColdStart?: () => boolean;
}

export type PushEnableResult =
  | {
      mode: "push";
      permission: "granted";
      channels: PushChannelId[];
      subscribed: number;
      deviceId: string;
    }
  | {
      mode: "inbox_fallback";
      permission: "denied" | "prompt";
      reason: "permission_denied" | "permission_not_granted";
      channels: PushChannelId[];
      inboxItemId: string;
    }
  | {
      mode: "unavailable";
      permission: "unavailable";
      reason: string;
      channels: [];
      inboxItemId: string;
    };

export interface PushController {
  enable(): Promise<PushEnableResult>;
  disable(): Promise<{ deregistered: boolean }>;
  handleRegistrationToken(token: string): Promise<TokenSyncResult | undefined>;
  whenIdle(): Promise<void>;
  state(): { mode: PushMode | "idle"; enabled: boolean };
}

export function createPushController(options: PushControllerOptions): PushController {
  const { adapter, registry, inbox, delivery, platform, workspaceId, deviceId } = options;
  let enabled = false;
  let mode: PushMode | "idle" = "idle";
  let unsubscribers: Array<() => void> = [];
  let pending: Promise<unknown> = Promise.resolve();

  function fallbackToInbox(
    permission: "denied" | "prompt",
    reason: "permission_denied" | "permission_not_granted",
    channels: PushChannelId[],
  ): PushEnableResult {
    mode = "inbox_fallback";
    const item = inbox.add({
      kind: "alert",
      title: "Notifications are off",
      body: "Approvals and run updates will appear in your inbox instead.",
      deepLink: "/inbox",
      source: "permission_denied",
    });
    safeLog(options.logger, "push_permission_denied", {
      deviceId,
      platform,
      permission,
      reason,
    });
    return {
      mode: "inbox_fallback",
      permission,
      reason,
      channels,
      inboxItemId: item.id,
    };
  }

  function unavailable(reason: string): PushEnableResult {
    mode = "unavailable";
    const item = inbox.add({
      kind: "alert",
      title: "Notifications unavailable",
      body: "Push notifications are not available in this build. Approvals and run updates appear in your inbox.",
      deepLink: "/inbox",
      source: "push_unavailable",
    });
    safeLog(options.logger, "push_unavailable", { deviceId, platform, reason });
    return {
      mode: "unavailable",
      permission: "unavailable",
      reason,
      channels: [],
      inboxItemId: item.id,
    };
  }

  async function handleRegistrationToken(token: string): Promise<TokenSyncResult | undefined> {
    try {
      const result = await registry.syncToken({
        workspaceId,
        deviceId,
        platform,
        token,
        ...(options.appVersion ? { appVersion: options.appVersion } : {}),
      });
      return result;
    } catch (error) {
      safeLog(options.logger, "push_token_sync_failed", {
        deviceId,
        platform,
        errorName: error instanceof Error ? error.name : "unknown",
        status:
          typeof (error as { status?: unknown }).status === "number"
            ? (error as { status: number }).status
            : undefined,
      });
      return undefined;
    }
  }

  function queueTokenSync(token: string): void {
    pending = pending.then(() => handleRegistrationToken(token)).catch(() => undefined);
  }

  async function enable(): Promise<PushEnableResult> {
    if (!adapter.available) {
      return unavailable(adapter.unavailableReason ?? "push plugin unavailable");
    }

    let permission = await adapter.checkPermission();
    if (permission === "unavailable") {
      return unavailable("push permission unavailable");
    }
    if (permission === "prompt" || permission === "prompt-with-rationale") {
      permission = await adapter.requestPermission();
    }
    if (permission === "unavailable") {
      return unavailable("push permission unavailable");
    }

    // Channel setup owns the platform decision (it is a no-op off Android);
    // the controller itself never branches on platform identity.
    const channels = await setupAndroidChannels(adapter, platform);

    if (permission !== "granted") {
      const denied = permission === "denied";
      return fallbackToInbox(
        denied ? "denied" : "prompt",
        denied ? "permission_denied" : "permission_not_granted",
        channels,
      );
    }

    if (enabled) {
      return { mode: "push", permission: "granted", channels, subscribed: unsubscribers.length, deviceId };
    }

    // Listeners must exist before register(): the token can arrive immediately.
    const offRegistration = await adapter.subscribe("registration", (token) => {
      queueTokenSync(token);
    });
    const offError = await adapter.subscribe("registrationError", (error) => {
      safeLog(options.logger, "push_registration_error", {
        deviceId,
        platform,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    });
    const offReceived = await adapter.subscribe("notificationReceived", (event: PushNotificationEvent) => {
      delivery.onNotificationReceived(event);
    });
    const offAction = await adapter.subscribe("notificationActionPerformed", (event: PushActionEvent) => {
      const coldStart = options.consumeColdStart?.() ?? false;
      delivery.onActionPerformed(event, { coldStart });
    });
    unsubscribers = [offRegistration, offError, offReceived, offAction];

    await adapter.register();
    enabled = true;
    mode = "push";
    safeLog(options.logger, "push_enabled", { deviceId, platform, channels });
    return {
      mode: "push",
      permission: "granted",
      channels,
      subscribed: unsubscribers.length,
      deviceId,
    };
  }

  async function disable(): Promise<{ deregistered: boolean }> {
    for (const off of unsubscribers) {
      try {
        off();
      } catch {
        // Teardown is best-effort.
      }
    }
    unsubscribers = [];
    enabled = false;
    mode = "idle";
    try {
      await registry.deregister({ workspaceId, deviceId });
      return { deregistered: true };
    } catch (error) {
      safeLog(options.logger, "push_deregister_failed", {
        deviceId,
        platform,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      return { deregistered: false };
    }
  }

  return {
    enable,
    disable,
    handleRegistrationToken,
    whenIdle() {
      return pending.then(() => undefined);
    },
    state() {
      return { mode, enabled };
    },
  };
}

/** Delivery state helper re-exported for callers wiring app lifecycle. */
export type { DeliveryState };
