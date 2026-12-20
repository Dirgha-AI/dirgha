/**
 * Pairing HTTP client.
 *
 * Transport is a port so the flow can be tested against scripted responses,
 * and the logger only ever receives a status/reason - never a pairing code,
 * session token, CSRF token or push token.
 */

import { normalizeDeviceName } from "./device-name.ts";

export interface PairingSession {
  token: string;
  csrfToken: string;
  expiresAt: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  platform: string | null;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  pushRegistered: boolean;
  current: boolean;
}

export interface PairingHttpRequest {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  session?: PairingSession;
}

export interface PairingHttpResponse {
  status: number;
  body?: unknown;
}

export type PairingTransport = (request: PairingHttpRequest) => Promise<PairingHttpResponse>;

export interface PairingLogger {
  warn(message: string, fields?: Record<string, string | number | boolean>): void;
}

export const silentPairingLogger: PairingLogger = {
  warn(): void {},
};

export type PairingFailureReason =
  | "expired"
  | "replayed"
  | "rate_limited"
  | "invalid"
  | "unauthorized"
  | "not_found"
  | "network"
  | "server";

export interface PairingFailure {
  ok: false;
  reason: PairingFailureReason;
  status?: number;
  retryAfterSeconds?: number;
}

export type RedeemOutcome =
  | { ok: true; session: PairingSession; device: PairedDevice }
  | PairingFailure;
export type DeviceListOutcome = { ok: true; devices: PairedDevice[] } | PairingFailure;
export type DeviceOutcome = { ok: true; device: PairedDevice } | PairingFailure;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function retryAfterFrom(body: unknown): number | undefined {
  const error = asRecord(asRecord(body)?.error);
  const details = asRecord(error?.details);
  const value = details?.retryAfterSeconds;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** fetch credentials mode; mirrors the DOM union without depending on DOM lib types. */
export type FetchCredentials = "include" | "omit" | "same-origin";

/** fetch-based transport for the shell; cookies stay in the WebView's jar. */
export function createFetchTransport(input: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  credentials?: FetchCredentials;
}): PairingTransport {
  const base = input.baseUrl.replace(/\/+$/, "");
  const fetchImpl = input.fetchImpl ?? fetch;
  return async (request) => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (request.body !== undefined) headers["content-type"] = "application/json";
    if (request.session) headers["x-dirgha-csrf"] = request.session.csrfToken;
    const response = await fetchImpl(`${base}${request.path}`, {
      method: request.method,
      headers,
      credentials: input.credentials ?? "include",
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
    });
    const text = await response.text();
    let body: unknown;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, body };
  };
}

export class PairingClient {
  private readonly transport: PairingTransport;
  private readonly logger: PairingLogger;

  constructor(transport: PairingTransport, logger: PairingLogger = silentPairingLogger) {
    this.transport = transport;
    this.logger = logger;
  }

  private async request(operation: string, input: PairingHttpRequest): Promise<PairingHttpResponse | null> {
    try {
      return await this.transport(input);
    } catch {
      this.logger.warn("pairing request failed", { operation, reason: "network" });
      return null;
    }
  }

  private failure(operation: string, response: PairingHttpResponse): PairingFailure {
    const status = response.status;
    const retryAfterSeconds = retryAfterFrom(response.body);
    let reason: PairingFailureReason;
    switch (status) {
      case 410:
        reason = "expired";
        break;
      case 409:
        reason = "replayed";
        break;
      case 429:
        reason = "rate_limited";
        break;
      case 401:
      case 403:
        reason = "unauthorized";
        break;
      case 404:
        reason = "not_found";
        break;
      case 400:
      case 422:
        reason = "invalid";
        break;
      default:
        reason = "server";
    }
    this.logger.warn("pairing request rejected", { operation, status, reason });
    return {
      ok: false,
      reason,
      status,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  }

  /** Spend a scanned code. The code is only ever sent in the request body. */
  async redeem(input: {
    code: string;
    deviceName: string;
    platform?: string;
    pushToken?: string;
  }): Promise<RedeemOutcome> {
    const deviceName = normalizeDeviceName(input.deviceName);
    const response = await this.request("redeem", {
      method: "POST",
      path: "/api/v1/pairing/redeem",
      body: {
        code: input.code,
        deviceName,
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.pushToken ? { pushToken: input.pushToken } : {}),
      },
    });
    if (!response) return { ok: false, reason: "network" };
    if (response.status !== 200) return this.failure("redeem", response);
    const body = asRecord(response.body);
    const session = asRecord(body?.session);
    const device = asRecord(body?.device);
    if (
      typeof session?.token !== "string" ||
      typeof session.csrfToken !== "string" ||
      typeof session.expiresAt !== "string" ||
      typeof device?.id !== "string"
    ) {
      this.logger.warn("pairing redeem returned an unexpected response", { operation: "redeem", status: 200 });
      return { ok: false, reason: "server", status: 200 };
    }
    return {
      ok: true,
      session: {
        token: session.token,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      },
      device: device as unknown as PairedDevice,
    };
  }

  async listDevices(session: PairingSession): Promise<DeviceListOutcome> {
    const response = await this.request("list_devices", {
      method: "GET",
      path: "/api/v1/mobile/devices",
      session,
    });
    if (!response) return { ok: false, reason: "network" };
    if (response.status !== 200) return this.failure("list_devices", response);
    const devices = asRecord(response.body)?.devices;
    if (!Array.isArray(devices)) {
      this.logger.warn("device list returned an unexpected response", { operation: "list_devices", status: 200 });
      return { ok: false, reason: "server", status: 200 };
    }
    return { ok: true, devices: devices as PairedDevice[] };
  }

  async renameDevice(session: PairingSession, deviceId: string, name: string): Promise<DeviceOutcome> {
    let deviceName: string;
    try {
      deviceName = normalizeDeviceName(name, "");
    } catch {
      return { ok: false, reason: "invalid" };
    }
    const response = await this.request("rename_device", {
      method: "PATCH",
      path: `/api/v1/mobile/devices/${encodeURIComponent(deviceId)}`,
      session,
      body: { name: deviceName },
    });
    if (!response) return { ok: false, reason: "network" };
    if (response.status !== 200) return this.failure("rename_device", response);
    const device = asRecord(response.body)?.device;
    if (!asRecord(device)?.id) return { ok: false, reason: "server", status: 200 };
    return { ok: true, device: device as unknown as PairedDevice };
  }

  /** Revoke on the server; the server kills the device session and its push registration. */
  async revokeDevice(session: PairingSession, deviceId: string): Promise<DeviceOutcome> {
    const response = await this.request("revoke_device", {
      method: "DELETE",
      path: `/api/v1/mobile/devices/${encodeURIComponent(deviceId)}`,
      session,
    });
    if (!response) return { ok: false, reason: "network" };
    if (response.status !== 200) return this.failure("revoke_device", response);
    const device = asRecord(response.body)?.device;
    if (!asRecord(device)?.id) return { ok: false, reason: "server", status: 200 };
    return { ok: true, device: device as unknown as PairedDevice };
  }
}
