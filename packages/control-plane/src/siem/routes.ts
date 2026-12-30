/**
 * SIEM export administration: configure one sink per workspace, flush on
 * demand, send a test event, inspect and replay dead letters.
 *
 * Every mutation requires the admin role and CSRF (or an admin API token).
 * The sink secret is write-only: responses only ever say `hasSecret`.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, conflict, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { encryptSecret, newId } from "../lib/crypto.ts";
import type { SiemConfigRow } from "../types.ts";
import { flushWorkspaceSiem, replaySiemDeadLetter, sendSiemTestEvent, siemRuntime } from "./exporter.ts";
import { assertSiemDestinationAllowed, isValidDestinationHost, normalizeHostname } from "./ssrf.ts";

interface SiemConfigDto {
  workspaceId: string;
  enabled: boolean;
  sinkType: "webhook" | "syslog";
  format: "json" | "cef";
  url: string | null;
  host: string | null;
  port: number | null;
  transport: "tcp" | "udp" | "tls" | null;
  hasSecret: boolean;
  batchSize: number;
  updatedBy: string;
  updatedAt: string;
}

function toConfigDto(row: SiemConfigRow): SiemConfigDto {
  return {
    workspaceId: row.workspaceId,
    enabled: row.enabled,
    sinkType: row.sinkType,
    format: row.format,
    url: row.url,
    host: row.host,
    port: row.port,
    transport: row.transport,
    hasSecret: row.secretCiphertext !== null,
    batchSize: row.batchSize,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  };
}

function emit(request: RequestContext, workspaceId: string, type: string, payload: unknown): void {
  const event = {
    id: newId("evt"),
    workspaceId,
    type,
    payload,
    createdAt: request.now().toISOString(),
  };
  request.repo.appendEvent({ ...event, payloadJson: JSON.stringify(payload) });
  request.events.publish(event);
}

function parseWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest('Field "url" must be a valid URL');
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw badRequest('Field "url" must use http or https');
  }
  if (url.username || url.password) {
    throw badRequest('Field "url" must not embed credentials; use the "secret" field for HMAC signing');
  }
  return url.toString();
}

function parsePort(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw badRequest('Field "port" must be an integer between 1 and 65535');
  }
  return value;
}

function parseBatchSize(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1_000) {
    throw badRequest('Field "batchSize" must be an integer between 1 and 1000');
  }
  return value;
}

export function registerSiemRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/workspaces/:workspaceId/siem", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const cfg = request.repo.siemConfig(workspaceId);
    const checkpoint = request.repo.siemCheckpoint(workspaceId);
    return {
      body: {
        config: cfg ? toConfigDto(cfg) : null,
        status: {
          checkpoint: {
            lastSeq: checkpoint.lastSeq,
            lastSequence: checkpoint.lastSequence,
            lastEventId: checkpoint.lastEventId,
            lastDigest: checkpoint.lastDigest,
            consecutiveFailures: checkpoint.consecutiveFailures,
            lastError: checkpoint.lastError,
            lastDeliveryAt: checkpoint.lastDeliveryAt,
          },
          pending: request.repo.countEventsAfterSeq(workspaceId, checkpoint.lastSeq),
          deadLetters: request.repo.listSiemDeadLetters(workspaceId, 500).length,
        },
      },
    };
  });

  router.put("/api/v1/workspaces/:workspaceId/siem", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const body = isRecord(request.body) ? request.body : {};

    const sinkType = requireString(body, "type", { maxLength: 20 });
    if (sinkType !== "webhook" && sinkType !== "syslog") {
      throw badRequest('Field "type" must be "webhook" or "syslog"');
    }
    const formatRaw = optionalString(body, "format") ?? "json";
    if (formatRaw !== "json" && formatRaw !== "cef") {
      throw badRequest('Field "format" must be "json" or "cef"');
    }
    const enabled = body.enabled === undefined ? true : body.enabled;
    if (typeof enabled !== "boolean") throw badRequest('Field "enabled" must be a boolean');
    const runtime = siemRuntime(request.config);
    const batchSize = parseBatchSize(body.batchSize, runtime.batchSize);

    let url: string | null = null;
    let host: string | null = null;
    let port: number | null = null;
    let transport: "tcp" | "udp" | "tls" | null = null;
    let secretCiphertext: string | null = null;
    const existing = request.repo.siemConfig(workspaceId);

    if (sinkType === "webhook") {
      url = parseWebhookUrl(requireString(body, "url", { maxLength: 2048 }));
      await assertSiemDestinationAllowed(runtime, { kind: "webhook", url }, { resolve: false });
      if (body.secret === undefined) {
        // Omitted on update: keep the stored HMAC secret. Switching from a
        // syslog sink has no secret to keep. Send `secret: null` to clear it.
        secretCiphertext = existing?.sinkType === "webhook" ? existing.secretCiphertext : null;
      } else if (body.secret === null) {
        secretCiphertext = null;
      } else if (typeof body.secret === "string") {
        if (body.secret.length === 0) {
          throw badRequest('Field "secret" must not be empty; send null to clear the stored secret');
        }
        if (body.secret.length > 512) throw badRequest('Field "secret" exceeds 512 characters');
        if (!request.config.masterKey) {
          throw new ApiError(
            503,
            "master_key_unconfigured",
            "DIRGHA_MASTER_KEY is required to seal a SIEM sink secret",
          );
        }
        secretCiphertext = encryptSecret(body.secret, request.config.masterKey);
      } else {
        throw badRequest('Field "secret" must be a string or null');
      }
    } else {
      if (body.secret !== undefined && body.secret !== null) {
        throw badRequest('Field "secret" is only valid for webhook sinks');
      }
      host = normalizeHostname(requireString(body, "host", { maxLength: 255 }));
      if (/\s/.test(host)) throw badRequest('Field "host" must not contain whitespace');
      if (!isValidDestinationHost(host)) throw badRequest('Field "host" must be a hostname or IP address');
      port = parsePort(body.port);
      const transportRaw = optionalString(body, "transport") ?? "tcp";
      if (transportRaw !== "tcp" && transportRaw !== "udp" && transportRaw !== "tls") {
        throw badRequest('Field "transport" must be "tcp", "udp" or "tls"');
      }
      transport = transportRaw;
      await assertSiemDestinationAllowed(runtime, { kind: "syslog", host, transport }, { resolve: false });
    }

    const nowIso = request.now().toISOString();
    const saved = request.repo.upsertSiemConfig({
      workspaceId,
      enabled,
      sinkType,
      format: formatRaw,
      url,
      host,
      port,
      transport,
      secretCiphertext,
      batchSize,
      updatedBy: identity.userId,
      updatedAt: nowIso,
    });
    emit(request, workspaceId, "siem.configured", {
      workspaceId,
      sinkType,
      format: formatRaw,
      enabled,
      hasSecret: secretCiphertext !== null,
      actorUserId: identity.userId,
    });
    return { body: { config: toConfigDto(saved) } };
  });

  router.delete("/api/v1/workspaces/:workspaceId/siem", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const deleted = request.repo.deleteSiemConfig(workspaceId);
    if (deleted) {
      emit(request, workspaceId, "siem.configured", {
        workspaceId,
        removed: true,
        actorUserId: identity.userId,
      });
    }
    return { body: { deleted } };
  });

  router.post("/api/v1/workspaces/:workspaceId/siem/flush", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const result = await flushWorkspaceSiem(request.repo, request.config, workspaceId, { now: request.now() });
    return { body: { flush: result } };
  });

  router.post("/api/v1/workspaces/:workspaceId/siem/test", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const result = await sendSiemTestEvent(request.repo, request.config, workspaceId, identity.userId, {
      now: request.now(),
    });
    return { body: result };
  });

  router.get("/api/v1/workspaces/:workspaceId/siem/dead-letters", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const rows = request.repo.listSiemDeadLetters(workspaceId).map((row) => ({
      id: row.id,
      sinkType: row.sinkType,
      format: row.format,
      eventIds: row.eventIds,
      error: row.error,
      attempts: row.attempts,
      createdAt: row.createdAt,
      replayedAt: row.replayedAt,
      replayCount: row.replayCount,
    }));
    return { body: { deadLetters: rows } };
  });

  router.post("/api/v1/workspaces/:workspaceId/siem/dead-letters/:deadLetterId/replay", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const deadLetterId = request.params.deadLetterId as string;
    const result = await replaySiemDeadLetter(request.repo, request.config, workspaceId, deadLetterId, {
      now: request.now(),
    });
    if (!result) throw notFound("No dead letter with that id in this workspace");
    if (!result.replayed) {
      throw conflict(`Replay failed: ${result.result.error ?? "destination refused the batch"}`);
    }
    return { body: result };
  });
}
