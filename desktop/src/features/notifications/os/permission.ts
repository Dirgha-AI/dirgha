/**
 * Permission model for OS notifications.
 *
 * There are four honest states, and only `granted` allows delivery. A host
 * that is missing is always `unsupported`, whatever a stray value claims;
 * `default` never turns into an implicit prompt on a background event, and
 * `denied` stays denied until the user changes it in OS settings.
 */

import type { OsAvailability, OsPermission } from "./types";

/** One view-model the permission banner/panel can render directly. */
export interface PermissionView {
  permission: OsPermission;
  desktopAlerts: boolean;
  tone: "ready" | "blocked" | "prompt" | "unavailable";
  messageKey: string | null;
  defaultMessage: string | null;
  canRequest: boolean;
  fallback: "none" | "in-app";
}

export function normalizePermission(value: unknown): OsPermission {
  switch (value) {
    case "granted":
    case "denied":
    case "default":
      return value;
    default:
      return "unsupported";
  }
}

export function permissionView(permission: OsPermission): PermissionView {
  switch (permission) {
    case "granted":
      return {
        permission,
        desktopAlerts: true,
        tone: "ready",
        messageKey: null,
        defaultMessage: null,
        canRequest: false,
        fallback: "none",
      };
    case "default":
      return {
        permission,
        desktopAlerts: false,
        tone: "prompt",
        messageKey: "notifications.permission.default",
        defaultMessage: "Desktop alerts are off until you allow them.",
        canRequest: true,
        fallback: "in-app",
      };
    case "denied":
      return {
        permission,
        desktopAlerts: false,
        tone: "blocked",
        messageKey: "notifications.permission.denied",
        defaultMessage: "Desktop alerts are blocked. Notifications stay in this list.",
        canRequest: false,
        fallback: "in-app",
      };
    case "unsupported":
    default:
      return {
        permission: "unsupported",
        desktopAlerts: false,
        tone: "unavailable",
        messageKey: "notifications.permission.unsupported",
        defaultMessage: "This host has no desktop alerts. Notifications stay in this list.",
        canRequest: false,
        fallback: "in-app",
      };
  }
}

/**
 * Combine the probed permission with whether a host actually exists. A missing
 * host always reports `unavailable`, even if a caller passes `granted`.
 */
export function describeAvailability(
  permission: OsPermission,
  hostPresent: boolean,
  options: { canRequest?: boolean } = {},
): OsAvailability {
  if (!hostPresent) {
    return {
      hostPresent: false,
      permission: "unsupported",
      canDeliver: false,
      status: "unavailable",
      messageKey: "notifications.permission.unsupported",
      canRequest: false,
      fallback: "in-app",
    };
  }
  switch (permission) {
    case "granted":
      return {
        hostPresent: true,
        permission: "granted",
        canDeliver: true,
        status: "available",
        messageKey: null,
        canRequest: false,
        fallback: "none",
      };
    case "default":
      return {
        hostPresent: true,
        permission: "default",
        canDeliver: false,
        status: "needs-permission",
        messageKey: "notifications.permission.default",
        canRequest: options.canRequest ?? true,
        fallback: "in-app",
      };
    case "denied":
      return {
        hostPresent: true,
        permission: "denied",
        canDeliver: false,
        status: "denied",
        messageKey: "notifications.permission.denied",
        canRequest: false,
        fallback: "in-app",
      };
    case "unsupported":
    default:
      return {
        hostPresent: true,
        permission: "unsupported",
        canDeliver: false,
        status: "unavailable",
        messageKey: "notifications.permission.unsupported",
        canRequest: false,
        fallback: "in-app",
      };
  }
}
