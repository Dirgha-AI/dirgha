/**
 * Push adapter boundary.
 *
 * The default factory tries a dynamic import of the Capacitor push plugin.
 * The plugin is NOT a runtime dependency of this package: when it is absent
 * (tests, web preview, a build without native push), the factory returns an
 * honest unavailable adapter. Nothing throws at import time and no feature is
 * faked.
 */

import type { NotificationChannelSpec } from "./channels.ts";
import type {
  PushActionEvent,
  PushNotificationEvent,
  PushPermissionState,
} from "./types.ts";

export type PushAdapterEventMap = {
  registration: (token: string) => void;
  registrationError: (error: unknown) => void;
  notificationReceived: (event: PushNotificationEvent) => void;
  notificationActionPerformed: (event: PushActionEvent) => void;
};

export interface PushAdapter {
  readonly kind: "capacitor" | "unavailable" | "custom";
  readonly available: boolean;
  readonly unavailableReason?: string;
  checkPermission(): Promise<PushPermissionState>;
  requestPermission(): Promise<PushPermissionState>;
  register(): Promise<void>;
  subscribe<K extends keyof PushAdapterEventMap>(
    event: K,
    handler: PushAdapterEventMap[K],
  ): Promise<() => void>;
  createChannel(channel: NotificationChannelSpec): Promise<void>;
}

export function createUnavailablePushAdapter(reason: string): PushAdapter {
  return {
    kind: "unavailable",
    available: false,
    unavailableReason: reason,
    async checkPermission() {
      return "unavailable";
    },
    async requestPermission() {
      return "unavailable";
    },
    async register() {
      throw new Error(`Push notifications are unavailable: ${reason}`);
    },
    async subscribe() {
      return () => {};
    },
    async createChannel() {
      // No native channel API without the plugin.
    },
  };
}

interface CapacitorListenerHandle {
  remove?: () => void | Promise<void>;
}

interface CapacitorPushPlugin {
  checkPermissions?: () => Promise<{ receive?: string }>;
  requestPermissions?: () => Promise<{ receive?: string }>;
  register?: () => Promise<void>;
  addListener?: (event: string, handler: (payload: unknown) => void) => unknown;
  createChannel?: (channel: Record<string, unknown>) => Promise<void>;
}

const PERMISSION_STATES: readonly PushPermissionState[] = [
  "granted",
  "denied",
  "prompt",
  "prompt-with-rationale",
];

function normalizePermission(value: unknown): PushPermissionState {
  if (typeof value === "string" && (PERMISSION_STATES as readonly string[]).includes(value)) {
    return value as PushPermissionState;
  }
  return "prompt";
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function toCapacitorChannel(spec: NotificationChannelSpec): Record<string, unknown> {
  const visibility = spec.visibility === "public" ? 1 : spec.visibility === "private" ? 0 : -1;
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    importance: spec.importance,
    visibility,
    vibration: spec.vibration,
  };
}

export function createCapacitorPushAdapter(plugin: CapacitorPushPlugin): PushAdapter {
  return {
    kind: "capacitor",
    available: true,
    async checkPermission() {
      if (typeof plugin.checkPermissions !== "function") return "prompt";
      const result = await plugin.checkPermissions();
      return normalizePermission(result?.receive);
    },
    async requestPermission() {
      if (typeof plugin.requestPermissions !== "function") return "prompt";
      const result = await plugin.requestPermissions();
      return normalizePermission(result?.receive);
    },
    async register() {
      if (typeof plugin.register !== "function") {
        throw new Error("Push plugin does not expose register()");
      }
      await plugin.register();
    },
    async subscribe(event, handler) {
      if (typeof plugin.addListener !== "function") return () => {};
      const wrapped = (payload: unknown) => {
        if (event === "registration") {
          const token =
            typeof payload === "string" ? payload : recordOf(payload).value;
          if (typeof token === "string") {
            (handler as PushAdapterEventMap["registration"])(token);
          }
          return;
        }
        if (event === "registrationError") {
          (handler as PushAdapterEventMap["registrationError"])(payload);
          return;
        }
        if (event === "notificationReceived") {
          const record = recordOf(payload);
          (handler as PushAdapterEventMap["notificationReceived"])({
            id: typeof record.id === "string" ? record.id : undefined,
            data: recordOf(record.data),
          });
          return;
        }
        const record = recordOf(payload);
        const notification = recordOf(record.notification);
        (handler as PushAdapterEventMap["notificationActionPerformed"])({
          actionId: typeof record.actionId === "string" ? record.actionId : "tap",
          notification: {
            id: typeof notification.id === "string" ? notification.id : undefined,
            data: recordOf(notification.data),
          },
        });
      };
      const handle = (await Promise.resolve(plugin.addListener(event, wrapped))) as
        | CapacitorListenerHandle
        | undefined;
      return () => {
        try {
          void handle?.remove?.();
        } catch {
          // Listener teardown is best-effort; the OS drops listeners on exit.
        }
      };
    },
    async createChannel(channel) {
      if (typeof plugin.createChannel !== "function") return;
      await plugin.createChannel(toCapacitorChannel(channel));
    },
  };
}

export interface LoadCapacitorPushOptions {
  /** Test seam: substitute the module importer. */
  importer?: (specifier: string) => Promise<unknown>;
}

const PUSH_PLUGIN_SPECIFIER = "@capacitor/push-notifications";

/**
 * Attempt to load the optional Capacitor push plugin. Never imports a bundled
 * copy and never adds a dependency: the specifier is dynamic and a missing
 * module resolves to an honest unavailable adapter.
 */
export async function loadCapacitorPushAdapter(
  options: LoadCapacitorPushOptions = {},
): Promise<PushAdapter> {
  const importer = options.importer ?? ((specifier: string) => import(/* @vite-ignore */ specifier));
  try {
    const loaded = recordOf(await importer(PUSH_PLUGIN_SPECIFIER));
    const candidate = recordOf(loaded.PushNotifications).checkPermissions
      ? recordOf(loaded.PushNotifications)
      : recordOf(recordOf(loaded.default).PushNotifications).checkPermissions
        ? recordOf(recordOf(loaded.default).PushNotifications)
        : recordOf(loaded.default).checkPermissions
          ? recordOf(loaded.default)
          : null;
    if (!candidate) {
      return createUnavailablePushAdapter("Push plugin module has no PushNotifications export");
    }
    return createCapacitorPushAdapter(candidate as CapacitorPushPlugin);
  } catch {
    return createUnavailablePushAdapter("Push plugin is not installed in this build");
  }
}
