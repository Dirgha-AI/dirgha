/**
 * Shared types for the Dirgha mobile push boundary.
 *
 * The push layer is deliberately injectable: the Capacitor plugin is loaded
 * lazily and only when present, so tests and builds without the plugin use an
 * honest unavailable adapter instead of pretending push works.
 */

export type PushPlatform = "android" | "ios";
export type PushNotificationKind = "approval" | "run" | "alert";
export type PushChannelId = "approvals" | "runs" | "alerts";

export type PushPermissionState =
  | "granted"
  | "denied"
  | "prompt"
  | "prompt-with-rationale"
  | "unavailable";

export type DeliveryState = "foreground" | "background" | "killed";

export interface PushPayload {
  version: 1;
  kind: PushNotificationKind;
  channelId: PushChannelId;
  title: string;
  body: string;
  deepLink: string;
  approvalId?: string;
  runId?: string;
  alertId?: string;
  workspaceId?: string;
  expiresAt?: string;
}

export interface PushNotificationEvent {
  id?: string;
  data: Record<string, unknown>;
}

export interface PushActionEvent {
  actionId: string;
  notification: PushNotificationEvent;
}

export interface PushLogEntry {
  event: string;
  fields: Record<string, unknown>;
}

export type PushLogger = (entry: PushLogEntry) => void;

export interface PushInboxItem {
  id: string;
  kind: PushNotificationKind;
  title: string;
  body: string;
  deepLink: string;
  source: "push" | "permission_denied" | "push_unavailable";
  deliveryState?: DeliveryState;
  createdAt: string;
  read: boolean;
}
