/**
 * Android notification channels. Channels are created once on enable; each
 * carries its own importance and lock-screen visibility. Approvals use high
 * importance with secret visibility (no content preview on the lock screen),
 * runs use default importance, alerts use high importance.
 */

import type { PushChannelId, PushNotificationKind, PushPlatform } from "./types.ts";

export type AndroidImportance = 1 | 2 | 3 | 4 | 5;
export type ChannelVisibility = "public" | "private" | "secret";

export interface NotificationChannelSpec {
  id: PushChannelId;
  name: string;
  description: string;
  importance: AndroidImportance;
  vibration: boolean;
  visibility: ChannelVisibility;
}

export const ANDROID_CHANNELS: readonly NotificationChannelSpec[] = [
  {
    id: "approvals",
    name: "Approvals",
    description: "Approval requests waiting for a decision",
    importance: 5,
    vibration: true,
    visibility: "secret",
  },
  {
    id: "runs",
    name: "Runs",
    description: "Workspace run status updates",
    importance: 3,
    vibration: false,
    visibility: "private",
  },
  {
    id: "alerts",
    name: "Alerts",
    description: "Workspace alerts needing review",
    importance: 4,
    vibration: true,
    visibility: "private",
  },
] as const;

const KIND_TO_CHANNEL: Record<PushNotificationKind, PushChannelId> = {
  approval: "approvals",
  run: "runs",
  alert: "alerts",
};

export function channelForKind(kind: PushNotificationKind): PushChannelId {
  return KIND_TO_CHANNEL[kind];
}

export function notificationChannelFor(kind: PushNotificationKind): NotificationChannelSpec {
  const id = channelForKind(kind);
  const spec = ANDROID_CHANNELS.find((channel) => channel.id === id);
  if (!spec) throw new Error(`No notification channel configured for "${kind}"`);
  return spec;
}

export interface ChannelRegistrar {
  createChannel(channel: NotificationChannelSpec): Promise<void>;
}

/**
 * Create all Android channels. iOS has no channel concept, so this is a no-op
 * there and returns an empty list.
 */
export async function setupAndroidChannels(
  adapter: ChannelRegistrar,
  platform: PushPlatform,
): Promise<PushChannelId[]> {
  if (platform !== "android") return [];
  const created: PushChannelId[] = [];
  for (const channel of ANDROID_CHANNELS) {
    await adapter.createChannel(channel);
    created.push(channel.id);
  }
  return created;
}
