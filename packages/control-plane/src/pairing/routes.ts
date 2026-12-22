/**
 * Mobile pairing and device-management routes.
 *
 * - `POST /api/v1/pairing/codes`  (authenticated) mint a short-lived code
 * - `POST /api/v1/pairing/redeem` (public, the code is the credential)
 * - `GET/PATCH/DELETE /api/v1/mobile/devices` list, rename and revoke
 *
 * The raw code is returned exactly once from the create call. Redeem responses
 * carry the new session and CSRF tokens in the body (a native client stores
 * them itself) and also set the ordinary cookies for the WebView.
 */

import type { AppContext } from "../http/context.ts";
import { optionalString, requireString } from "../http/context.ts";
import { badRequest, conflict, gone, notFound, tooManyRequests } from "../http/errors.ts";
import { requireCsrf, requireIdentity } from "../http/guards.ts";
import { limiterFor } from "../http/rate-limit.ts";
import type { Router } from "../http/router.ts";
import {
  csrfCookie,
  issueSession,
  revokeSession,
  sessionCookie,
  userAgentOf,
} from "../auth/sessions.ts";
import type { PairedDeviceRow } from "../types.ts";
import { NoopPushRegistration } from "./push.ts";
import {
  DEFAULT_REDEEM_LIMIT,
  DEFAULT_REDEEM_WINDOW_MS,
  PairingError,
  PairingService,
  type PairingSessionPort,
} from "./service.ts";
import { RepositoryPairingStore } from "./store.ts";

/** The link a QR encodes. The code rides in the query so the app can pass it straight to redeem. */
export function pairingDeepLink(code: string): string {
  return `dirgha://pair?code=${encodeURIComponent(code)}`;
}

function repositorySessionPort(ctx: Pick<AppContext, "repo" | "config">): PairingSessionPort {
  return {
    issue({ userId, userAgent, now }) {
      const issued = issueSession({ repo: ctx.repo, config: ctx.config, userId, userAgent, now });
      return {
        sessionId: issued.session.id,
        token: issued.token,
        csrfToken: issued.csrfToken,
        expiresAt: issued.session.expiresAt,
      };
    },
    revoke(sessionId, now) {
      revokeSession(ctx.repo, sessionId, now);
    },
  };
}

/** Public projection: no session id and never the push token. */
function deviceDto(row: PairedDeviceRow, currentSessionId?: string) {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    revokedAt: row.revokedAt,
    pushRegistered: row.pushToken !== null,
    current: currentSessionId !== undefined && row.sessionId === currentSessionId,
  };
}

function toApiError(error: unknown): never {
  if (error instanceof PairingError) {
    switch (error.code) {
      case "rate_limited":
        throw tooManyRequests(
          error.message,
          error.retryAfterSeconds === undefined ? undefined : { retryAfterSeconds: error.retryAfterSeconds },
        );
      case "expired_code":
        throw gone(error.message);
      case "code_used":
        throw conflict(error.message);
      case "device_not_found":
        throw notFound(error.message);
      case "invalid_code":
      case "invalid_device_name":
        throw badRequest(error.message);
      default:
        throw error;
    }
  }
  throw error;
}

export function registerPairingRoutes(router: Router, ctx: AppContext): void {
  const overrides = ctx.pairing ?? {};
  // Redeem is public (the code is the credential), so its per-client budget has
  // to survive a restart too: the limiter is repository-backed unless a caller
  // injected one, and a store outage keeps the in-memory limit armed.
  const redeemLimiter =
    overrides.redeemLimiter ??
    limiterFor(
      ctx,
      "pairing.redeem",
      Math.max(1, overrides.redeemLimit ?? DEFAULT_REDEEM_LIMIT),
      overrides.redeemWindowMs ?? DEFAULT_REDEEM_WINDOW_MS,
    );
  const service = new PairingService({
    ...overrides,
    redeemLimiter,
    store: overrides.store ?? new RepositoryPairingStore(ctx.repo),
    sessions: overrides.sessions ?? repositorySessionPort(ctx),
    push: overrides.push ?? new NoopPushRegistration(),
    now: ctx.now,
  });

  router.post("/api/v1/pairing/codes", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const deviceName = optionalString(request.body, "deviceName");
    const platform = optionalString(request.body, "platform");
    try {
      const created = service.createCode({ userId: identity.userId, deviceName, platform });
      return {
        status: 201,
        body: {
          pairing: {
            code: created.code,
            expiresAt: created.expiresAt,
            deepLink: pairingDeepLink(created.code),
          },
        },
      };
    } catch (error) {
      toApiError(error);
    }
  });

  router.post("/api/v1/pairing/redeem", async (request) => {
    const code = requireString(request.body, "code", { maxLength: 512 });
    const clientKey = request.req.socket.remoteAddress ?? "unknown";
    try {
      const redeemed = await service.redeem({
        code,
        clientKey,
        deviceName: optionalString(request.body, "deviceName"),
        platform: optionalString(request.body, "platform"),
        pushToken: optionalString(request.body, "pushToken"),
        userAgent: userAgentOf(request.req.headers["user-agent"]),
      });
      request.res.setHeader("set-cookie", [
        sessionCookie(request.config, redeemed.sessionToken),
        csrfCookie(request.config, redeemed.csrfToken),
      ]);
      return {
        body: {
          session: {
            token: redeemed.sessionToken,
            csrfToken: redeemed.csrfToken,
            expiresAt: redeemed.sessionExpiresAt,
          },
          device: deviceDto(redeemed.device),
        },
      };
    } catch (error) {
      toApiError(error);
    }
  });

  router.get("/api/v1/mobile/devices", async (request) => {
    const identity = requireIdentity(request);
    const devices = service
      .listDevices(identity.userId)
      .map((device) => deviceDto(device, identity.sessionId));
    return { body: { devices } };
  });

  router.patch("/api/v1/mobile/devices/:deviceId", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const name = requireString(request.body, "name", { maxLength: 60 });
    try {
      const device = service.renameDevice({
        userId: identity.userId,
        deviceId: request.params.deviceId as string,
        name,
      });
      return { body: { device: deviceDto(device, identity.sessionId) } };
    } catch (error) {
      toApiError(error);
    }
  });

  router.delete("/api/v1/mobile/devices/:deviceId", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    try {
      const device = await service.revokeDevice({
        userId: identity.userId,
        deviceId: request.params.deviceId as string,
      });
      return { body: { device: deviceDto(device) } };
    } catch (error) {
      toApiError(error);
    }
  });
}
