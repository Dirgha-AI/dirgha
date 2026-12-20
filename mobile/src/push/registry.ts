/**
 * Device token registry client.
 *
 * Keeps the device's current push token in an injectable state store, talks
 * to the control-plane registry routes, and rotates tokens on refresh. Tokens
 * are never logged: log entries carry action/device/platform/status only.
 */

import { safeLog } from "./redaction.ts";
import type { PushLogger, PushPlatform } from "./types.ts";

const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9:_.\-]{20,4096}$/;

export interface DeviceRegistrationInput {
  workspaceId: string;
  deviceId: string;
  platform: PushPlatform;
  token: string;
  appVersion?: string;
}

export interface DeviceRefreshInput {
  workspaceId: string;
  deviceId: string;
  token: string;
}

export interface DeviceDeregisterInput {
  workspaceId: string;
  deviceId: string;
}

export class PushRegistryValidationError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Invalid push registration: ${reason}`);
    this.name = "PushRegistryValidationError";
    this.reason = reason;
  }
}

export class PushRegistryError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Push registry request failed with status ${status}`);
    this.name = "PushRegistryError";
    this.status = status;
  }
}

export function validateDeviceRegistration(input: DeviceRegistrationInput): DeviceRegistrationInput {
  if (typeof input.workspaceId !== "string" || !WORKSPACE_ID_PATTERN.test(input.workspaceId)) {
    throw new PushRegistryValidationError("workspaceId");
  }
  if (typeof input.deviceId !== "string" || !DEVICE_ID_PATTERN.test(input.deviceId)) {
    throw new PushRegistryValidationError("deviceId");
  }
  if (input.platform !== "android" && input.platform !== "ios") {
    throw new PushRegistryValidationError("platform");
  }
  if (typeof input.token !== "string" || !TOKEN_PATTERN.test(input.token)) {
    throw new PushRegistryValidationError("token");
  }
  if (input.appVersion !== undefined && (typeof input.appVersion !== "string" || input.appVersion.length > 40)) {
    throw new PushRegistryValidationError("appVersion");
  }
  return input;
}

export interface PushRegistryResponse {
  status: number;
  body?: unknown;
}

export interface PushRegistryTransport {
  register(input: DeviceRegistrationInput): Promise<PushRegistryResponse>;
  refresh(input: DeviceRefreshInput): Promise<PushRegistryResponse>;
  deregister(input: DeviceDeregisterInput): Promise<PushRegistryResponse>;
}

export interface HttpTransportOptions {
  baseUrl: string;
  bearerToken: string;
  fetchImpl?: typeof fetch;
}

export function createHttpPushRegistryTransport(options: HttpTransportOptions): PushRegistryTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    authorization: `Bearer ${options.bearerToken}`,
  };

  async function call(method: string, path: string, body?: unknown): Promise<PushRegistryResponse> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let parsed: unknown;
    const text = await response.text();
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    return { status: response.status, body: parsed };
  }

  return {
    register(input) {
      return call("POST", "/api/v1/push/devices", input);
    },
    refresh(input) {
      return call(
        "POST",
        `/api/v1/push/devices/${encodeURIComponent(input.deviceId)}/refresh`,
        { workspaceId: input.workspaceId, token: input.token },
      );
    },
    deregister(input) {
      return call(
        "DELETE",
        `/api/v1/push/devices/${encodeURIComponent(input.deviceId)}?workspaceId=${encodeURIComponent(input.workspaceId)}`,
      );
    },
  };
}

export interface StoredDeviceToken {
  workspaceId: string;
  deviceId: string;
  platform: PushPlatform;
  token: string;
  updatedAt: string;
}

export interface PushTokenStateStore {
  get(deviceId: string): StoredDeviceToken | undefined;
  set(record: StoredDeviceToken): void;
  clear(deviceId: string): void;
}

export function createMemoryTokenStateStore(): PushTokenStateStore {
  const records = new Map<string, StoredDeviceToken>();
  return {
    get(deviceId) {
      return records.get(deviceId);
    },
    set(record) {
      records.set(record.deviceId, { ...record });
    },
    clear(deviceId) {
      records.delete(deviceId);
    },
  };
}

export type TokenSyncResult =
  | { action: "unchanged"; deviceId: string }
  | { action: "registered"; deviceId: string; status: number }
  | { action: "refreshed"; deviceId: string; status: number }
  | { action: "reregistered"; deviceId: string; status: number };

export interface DeviceTokenRegistry {
  register(input: DeviceRegistrationInput): Promise<TokenSyncResult>;
  refresh(input: DeviceRefreshInput): Promise<TokenSyncResult>;
  /** Used on a plugin registration event: registers first, refreshes on change. */
  syncToken(input: DeviceRegistrationInput): Promise<TokenSyncResult>;
  deregister(input: DeviceDeregisterInput): Promise<{ status: number }>;
  currentToken(deviceId: string): StoredDeviceToken | undefined;
}

export interface DeviceTokenRegistryOptions {
  transport: PushRegistryTransport;
  state?: PushTokenStateStore;
  logger?: PushLogger;
  now?: () => Date;
}

export function createDeviceTokenRegistry(options: DeviceTokenRegistryOptions): DeviceTokenRegistry {
  const state = options.state ?? createMemoryTokenStateStore();
  const now = options.now ?? (() => new Date());

  function store(workspaceId: string, deviceId: string, platform: PushPlatform, token: string): void {
    state.set({
      workspaceId,
      deviceId,
      platform,
      token,
      updatedAt: now().toISOString(),
    });
  }

  async function register(input: DeviceRegistrationInput): Promise<TokenSyncResult> {
    validateDeviceRegistration(input);
    const response = await options.transport.register(input);
    if (response.status !== 200 && response.status !== 201) {
      throw new PushRegistryError(response.status);
    }
    store(input.workspaceId, input.deviceId, input.platform, input.token);
    safeLog(options.logger, "push_device_registered", {
      deviceId: input.deviceId,
      platform: input.platform,
      status: response.status,
    });
    return { action: "registered", deviceId: input.deviceId, status: response.status };
  }

  async function refresh(input: DeviceRefreshInput): Promise<TokenSyncResult> {
    if (typeof input.deviceId !== "string" || !DEVICE_ID_PATTERN.test(input.deviceId)) {
      throw new PushRegistryValidationError("deviceId");
    }
    if (typeof input.workspaceId !== "string" || !WORKSPACE_ID_PATTERN.test(input.workspaceId)) {
      throw new PushRegistryValidationError("workspaceId");
    }
    if (typeof input.token !== "string" || !TOKEN_PATTERN.test(input.token)) {
      throw new PushRegistryValidationError("token");
    }
    const response = await options.transport.refresh(input);
    if (response.status !== 200) throw new PushRegistryError(response.status);
    const existing = state.get(input.deviceId);
    store(input.workspaceId, input.deviceId, existing?.platform ?? "android", input.token);
    safeLog(options.logger, "push_token_refreshed", {
      deviceId: input.deviceId,
      status: response.status,
    });
    return { action: "refreshed", deviceId: input.deviceId, status: response.status };
  }

  async function syncToken(input: DeviceRegistrationInput): Promise<TokenSyncResult> {
    validateDeviceRegistration(input);
    const existing = state.get(input.deviceId);
    if (
      existing &&
      existing.workspaceId === input.workspaceId &&
      existing.platform === input.platform &&
      existing.token === input.token
    ) {
      safeLog(options.logger, "push_token_unchanged", {
        deviceId: input.deviceId,
        platform: input.platform,
      });
      return { action: "unchanged", deviceId: input.deviceId };
    }
    if (!existing) return register(input);

    const response = await options.transport.refresh({
      workspaceId: input.workspaceId,
      deviceId: input.deviceId,
      token: input.token,
    });
    if (response.status === 404) {
      // The server no longer knows this device (e.g. store reset); register it
      // again with the fresh token instead of leaving the device unregistered.
      const registered = await options.transport.register(input);
      if (registered.status !== 200 && registered.status !== 201) {
        throw new PushRegistryError(registered.status);
      }
      store(input.workspaceId, input.deviceId, input.platform, input.token);
      safeLog(options.logger, "push_token_reregistered", {
        deviceId: input.deviceId,
        platform: input.platform,
        status: registered.status,
      });
      return { action: "reregistered", deviceId: input.deviceId, status: registered.status };
    }
    if (response.status !== 200) throw new PushRegistryError(response.status);
    store(input.workspaceId, input.deviceId, input.platform, input.token);
    safeLog(options.logger, "push_token_refreshed", {
      deviceId: input.deviceId,
      platform: input.platform,
      status: response.status,
    });
    return { action: "refreshed", deviceId: input.deviceId, status: response.status };
  }

  async function deregister(input: DeviceDeregisterInput): Promise<{ status: number }> {
    if (typeof input.deviceId !== "string" || !DEVICE_ID_PATTERN.test(input.deviceId)) {
      throw new PushRegistryValidationError("deviceId");
    }
    if (typeof input.workspaceId !== "string" || !WORKSPACE_ID_PATTERN.test(input.workspaceId)) {
      throw new PushRegistryValidationError("workspaceId");
    }
    const response = await options.transport.deregister(input);
    if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
      throw new PushRegistryError(response.status);
    }
    state.clear(input.deviceId);
    safeLog(options.logger, "push_device_deregistered", {
      deviceId: input.deviceId,
      status: response.status,
    });
    return { status: response.status };
  }

  return {
    register,
    refresh,
    syncToken,
    deregister,
    currentToken(deviceId) {
      return state.get(deviceId);
    },
  };
}
