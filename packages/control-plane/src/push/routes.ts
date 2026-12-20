/**
 * Device push-token registry routes: register, refresh (token rotation),
 * list and deregister. Every handler requires an authenticated workspace
 * member; cookie-authenticated mutations require the CSRF double-submit.
 * Raw tokens never leave the server after registration and are never logged.
 */

import { optionalString, requireString } from "../http/context.ts";
import type { AppContext } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId } from "../lib/crypto.ts";
import { InMemoryPushTokenStore, toPublicPushDevice, type PushPlatform, type PushTokenStore } from "./store.ts";

const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9:_.\-]{20,4096}$/;
const APP_VERSION_MAX = 40;

function parsePlatform(value: unknown): PushPlatform {
  if (value === "android" || value === "ios") return value;
  throw badRequest('Field "platform" must be "android" or "ios"');
}

function parseDeviceId(value: unknown): string {
  if (typeof value !== "string" || !DEVICE_ID_PATTERN.test(value.trim())) {
    throw badRequest('Field "deviceId" must be 1-64 characters of letters, digits, ".", "_", ":" or "-"');
  }
  return value.trim();
}

function parseToken(value: unknown): string {
  if (typeof value !== "string") throw badRequest('Field "token" is required');
  const token = value.trim();
  if (!TOKEN_PATTERN.test(token)) {
    throw badRequest('Field "token" must be a 20-4096 character push registration token');
  }
  return token;
}

function workspaceIdFromQuery(request: { query: Record<string, string> }): string {
  const workspaceId = request.query.workspaceId?.trim();
  if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
  return workspaceId;
}

export function registerPushRoutes(router: Router, ctx: AppContext): void {
  const store: PushTokenStore = ctx.pushTokens ?? new InMemoryPushTokenStore();

  router.post("/api/v1/push/devices", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = requireString(request.body, "workspaceId");
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const deviceId = parseDeviceId((request.body as Record<string, unknown> | undefined)?.deviceId);
    const platform = parsePlatform((request.body as Record<string, unknown> | undefined)?.platform);
    const token = parseToken((request.body as Record<string, unknown> | undefined)?.token);
    const appVersionRaw = optionalString(request.body, "appVersion");
    if (appVersionRaw && appVersionRaw.length > APP_VERSION_MAX) {
      throw badRequest(`Field "appVersion" exceeds ${APP_VERSION_MAX} characters`);
    }

    const { device, created } = store.register({
      id: newId("push"),
      workspaceId,
      userId: identity.userId,
      deviceId,
      platform,
      token,
      appVersion: appVersionRaw ?? null,
      now: request.now().toISOString(),
    });
    return { status: created ? 201 : 200, body: { device: toPublicPushDevice(device) } };
  });

  router.post("/api/v1/push/devices/:deviceId/refresh", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = requireString(request.body, "workspaceId");
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const deviceId = parseDeviceId(request.params.deviceId);
    const token = parseToken((request.body as Record<string, unknown> | undefined)?.token);

    const device = store.refresh({
      workspaceId,
      userId: identity.userId,
      deviceId,
      token,
      now: request.now().toISOString(),
    });
    if (!device) throw notFound("No active push registration for that device");
    return { body: { device: toPublicPushDevice(device) } };
  });

  router.get("/api/v1/push/devices", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const devices = store
      .listForUser(workspaceId, identity.userId)
      .map(toPublicPushDevice);
    return { body: { devices } };
  });

  router.delete("/api/v1/push/devices/:deviceId", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const deviceId = parseDeviceId(request.params.deviceId);
    const revoked = store.revoke(workspaceId, identity.userId, deviceId, request.now().toISOString());
    if (!revoked) throw notFound("No active push registration for that device");
    return { status: 204 };
  });
}
