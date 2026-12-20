/**
 * OS notification adapter over a native host.
 *
 * The adapter is the single place that decides what an OS answer means:
 * - a missing/partial host is `unsupported`, never a pretend success;
 * - a notification is shown only when permission is `granted` (background
 *   events never prompt implicitly);
 * - every refusal carries `inAppFallback: true` and a reason;
 * - click events are resolved to the deep-link payload recorded at show time
 *   (or a host-supplied payload), and anything else is reported as unknown,
 *   targetless or invalid rather than guessed at.
 */

import type { OsNotificationRequest } from "../types";
import {
  createDeepLinkPayload,
  decodeDeepLinkPayload,
  parseDeepLinkUri,
  type DeepLinkPayload,
} from "./deepLink";
import { describeAvailability, normalizePermission } from "./permission";
import type {
  DesktopOsScope,
  OsClickEvent,
  OsClickResolution,
  OsDeliveryOutcome,
  OsDeliveryResult,
  OsDismissResult,
  OsDismissStatus,
  OsNativeHost,
  OsNotificationPayload,
  OsNotificationsAdapter,
  OsPermission,
} from "./types";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "host-error";
}

export function isOsNativeHost(value: unknown): value is OsNativeHost {
  if (!value || typeof value !== "object") return false;
  const host = value as Partial<OsNativeHost>;
  return (
    typeof host.permission === "function" &&
    typeof host.show === "function" &&
    typeof host.dismiss === "function" &&
    typeof host.onClick === "function"
  );
}

function unsupportedAdapter(): OsNotificationsAdapter {
  return {
    hostPresent: false,
    async permission() {
      return "unsupported";
    },
    async requestPermission() {
      return "unsupported";
    },
    async availability() {
      return describeAvailability("unsupported", false);
    },
    async show(request) {
      const deepLink = createDeepLinkPayload(request.target ?? null);
      return {
        id: request.id,
        outcome: "unsupported",
        permission: "unsupported",
        inAppFallback: true,
        deepLink,
        reason: "no-native-host",
      };
    },
    async dismiss(id) {
      return { id, status: "unsupported", reason: "no-native-host" };
    },
    onClick() {
      return () => undefined;
    },
  };
}

export function createOsNotificationAdapter(
  host: OsNativeHost | null | undefined,
): OsNotificationsAdapter {
  if (!isOsNativeHost(host)) return unsupportedAdapter();
  const native = host;

  /** Deep-link payload recorded for each currently delivered notification. */
  const links = new Map<string, DeepLinkPayload | null>();
  const listeners = new Set<(resolution: OsClickResolution) => void>();
  let stopHostClick: (() => void) | null = null;
  let hostClickSubscribed = false;

  async function readPermission(): Promise<OsPermission> {
    try {
      return normalizePermission(await native.permission());
    } catch {
      return "unsupported";
    }
  }

  function resolveClick(event: OsClickEvent): OsClickResolution {
    const id = event && typeof event.id === "string" ? event.id : "";
    if (!id) return { kind: "invalid-link", id, reason: "missing-id" };

    if (event.deepLink !== undefined && event.deepLink !== null) {
      const parsed =
        typeof event.deepLink === "string"
          ? parseDeepLinkUri(event.deepLink)
          : decodeDeepLinkPayload(event.deepLink);
      if (!parsed.ok) return { kind: "invalid-link", id, reason: parsed.reason };
      return { kind: "deep-link", id, link: parsed.payload };
    }
    if (!links.has(id)) return { kind: "unknown-notification", id };
    const link = links.get(id) ?? null;
    if (!link) return { kind: "no-target", id };
    return { kind: "deep-link", id, link };
  }

  function ensureClickBridge(): void {
    if (hostClickSubscribed) return;
    hostClickSubscribed = true;
    try {
      const subscription = native.onClick((event) => {
        const resolution = resolveClick(event);
        for (const listener of listeners) listener(resolution);
      });
      stopHostClick = typeof subscription === "function" ? subscription : null;
    } catch {
      stopHostClick = null;
    }
  }

  return {
    hostPresent: true,
    permission: readPermission,
    async requestPermission() {
      if (typeof native.requestPermission !== "function") return readPermission();
      try {
        return normalizePermission(await native.requestPermission());
      } catch {
        return "unsupported";
      }
    },
    async availability() {
      const permission = await readPermission();
      return describeAvailability(permission, true, {
        canRequest: typeof native.requestPermission === "function",
      });
    },
    async show(request) {
      const deepLink = createDeepLinkPayload(request.target ?? null);
      const payload: OsNotificationPayload = {
        id: request.id,
        category: request.category,
        title: request.title,
        body: request.body,
        tag: request.tag ?? request.id,
        silent: request.silent ?? false,
        deepLink,
      };
      const permission = await readPermission();
      if (permission === "denied") {
        return {
          id: request.id,
          outcome: "denied",
          permission,
          inAppFallback: true,
          deepLink,
          reason: "permission-denied",
        };
      }
      if (permission === "unsupported") {
        return {
          id: request.id,
          outcome: "unsupported",
          permission,
          inAppFallback: true,
          deepLink,
          reason: "host-unsupported",
        };
      }
      if (permission !== "granted") {
        // `default`: never prompt implicitly from a background event.
        return {
          id: request.id,
          outcome: "denied",
          permission,
          inAppFallback: true,
          deepLink,
          reason: "permission-not-granted",
        };
      }
      try {
        const result = await native.show(payload);
        if (!result || typeof result !== "object") {
          return {
            id: request.id,
            outcome: "failed",
            permission,
            inAppFallback: true,
            deepLink,
            reason: "host-error",
          };
        }
        if (!result.ok) {
          const outcome: OsDeliveryOutcome =
            result.reason === "denied"
              ? "denied"
              : result.reason === "unsupported"
                ? "unsupported"
                : "failed";
          return {
            id: request.id,
            outcome,
            permission,
            inAppFallback: true,
            deepLink,
            reason: result.message ?? result.reason,
          };
        }
        links.set(request.id, deepLink);
        ensureClickBridge();
        return {
          id: request.id,
          outcome: "shown",
          permission,
          inAppFallback: false,
          deepLink,
        };
      } catch (error) {
        return {
          id: request.id,
          outcome: "failed",
          permission,
          inAppFallback: true,
          deepLink,
          reason: errorMessage(error),
        };
      }
    },
    async dismiss(id) {
      try {
        const result = await native.dismiss(id);
        if (!result || typeof result !== "object") {
          return { id, status: "failed", reason: "host-error" };
        }
        if (!result.ok) {
          const status: OsDismissStatus =
            result.reason === "not-found"
              ? "absent"
              : result.reason === "denied"
                ? "denied"
                : result.reason === "unsupported"
                  ? "unsupported"
                  : "failed";
          if (status === "absent") links.delete(id);
          return { id, status, reason: result.message ?? result.reason };
        }
        links.delete(id);
        return { id, status: "dismissed" };
      } catch (error) {
        return { id, status: "failed", reason: errorMessage(error) };
      }
    },
    onClick(listener) {
      listeners.add(listener);
      if (listeners.size > 0) ensureClickBridge();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopHostClick?.();
          stopHostClick = null;
          hostClickSubscribed = false;
        }
      };
    },
  };
}

/** Pick up the host the shell injected, or an honest unsupported adapter. */
export function resolveOsNotificationAdapter(
  scope: unknown = globalThis,
): OsNotificationsAdapter {
  const host = (scope as DesktopOsScope | null)?.__DIRGHA_DESKTOP__?.notifications;
  return createOsNotificationAdapter(host ?? null);
}
