/**
 * Run records over HTTP: create, list, read, delete, share, and export.
 *
 * The trace attached to a record is verified at ingest and re-verified on every
 * read with the same verifier `/api/v1/traces/verify` uses, so an export is
 * evidence another agent can check rather than a claim it has to trust.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import type { Router } from "../http/router.ts";
import { canonicalizeJcs, newId, randomBase62, sha256Hex } from "../lib/crypto.ts";
import type { RunArtifact, RunRecordRow, RunShareRow, RunVerdict, RunVerdictStatus } from "../types.ts";
import { verifyTraceBundle, recordedTracePublicKey } from "../traces/verify.ts";
import { commentsOf } from "./comments.ts";
import { renderRunHtml } from "./html.ts";
import {
  VERDICT_STATUSES,
  artifactsJsonOf,
  redactedRunView,
  runView,
  sharedRunView,
  verdictsJsonOf,
} from "./records.ts";

const TITLE_MAX_LENGTH = 200;
const VERDICT_MAX_COUNT = 200;
const VERDICT_DETAIL_MAX_LENGTH = 2000;
const TRANSCRIPT_MAX_LENGTH = 200_000;
const ARTIFACT_MAX_COUNT = 50;
const ARTIFACT_FIELD_MAX_LENGTH = 500;
const RUN_LIST_DEFAULT_LIMIT = 50;
const SHARE_NAMESPACE = "drs_";
const SHARE_SECRET_LENGTH = 32;
const SHARE_PREFIX_LENGTH = 12;
const SHARE_MIN_TTL_SECONDS = 60;
const SHARE_MAX_TTL_SECONDS = 2_592_000;
const SHARE_READ_LIMIT = 60;
const SHARE_READ_WINDOW_MS = 60_000;

function parseVerdictInput(body: unknown): RunVerdict[] {
  const record = isRecord(body) ? body : {};
  const raw = record.verdicts;
  if (!Array.isArray(raw)) throw badRequest('Field "verdicts" must be an array');
  if (raw.length > VERDICT_MAX_COUNT) {
    throw badRequest(`Field "verdicts" must hold at most ${VERDICT_MAX_COUNT} entries`);
  }
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw badRequest(`verdicts[${index}] must be an object`);
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (id.length === 0 || id.length > 200) {
      throw badRequest(`verdicts[${index}].id must be 1-200 characters`);
    }
    const status = entry.status;
    if (typeof status !== "string" || !(VERDICT_STATUSES as readonly string[]).includes(status)) {
      throw badRequest(`verdicts[${index}].status must be one of ${VERDICT_STATUSES.join(", ")}`);
    }
    const detail = entry.detail ?? null;
    if (detail !== null && (typeof detail !== "string" || detail.length > VERDICT_DETAIL_MAX_LENGTH)) {
      throw badRequest(`verdicts[${index}].detail must be a string of at most ${VERDICT_DETAIL_MAX_LENGTH} characters`);
    }
    return { id, status: status as RunVerdictStatus, detail: detail as string | null };
  });
}

function parseArtifactInput(body: unknown): RunArtifact[] {
  const record = isRecord(body) ? body : {};
  const raw = record.artifacts ?? [];
  if (!Array.isArray(raw)) throw badRequest('Field "artifacts" must be an array');
  if (raw.length > ARTIFACT_MAX_COUNT) {
    throw badRequest(`Field "artifacts" must hold at most ${ARTIFACT_MAX_COUNT} entries`);
  }
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw badRequest(`artifacts[${index}] must be an object`);
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const path = typeof entry.path === "string" ? entry.path.trim() : "";
    if (name.length === 0 || name.length > ARTIFACT_FIELD_MAX_LENGTH) {
      throw badRequest(`artifacts[${index}].name must be 1-${ARTIFACT_FIELD_MAX_LENGTH} characters`);
    }
    if (path.length === 0 || path.length > ARTIFACT_FIELD_MAX_LENGTH) {
      throw badRequest(`artifacts[${index}].path must be 1-${ARTIFACT_FIELD_MAX_LENGTH} characters`);
    }
    return { name, path };
  });
}

function transcriptOf(body: unknown): string | null {
  const record = isRecord(body) ? body : {};
  const value = record.transcript;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw badRequest('Field "transcript" must be a string');
  if (value.length > TRANSCRIPT_MAX_LENGTH) {
    throw badRequest(`Field "transcript" exceeds ${TRANSCRIPT_MAX_LENGTH} characters`);
  }
  return value.length === 0 ? null : value;
}

function originOf(ctx: RequestContext): string {
  const forwarded = String(ctx.req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  const scheme = forwarded && forwarded.length > 0 ? forwarded : ctx.config.secureCookies ? "https" : "http";
  return `${scheme}://${String(ctx.req.headers.host ?? "127.0.0.1")}`;
}

function shareView(row: RunShareRow): Record<string, unknown> {
  return {
    id: row.id,
    runId: row.runId,
    tokenPrefix: row.tokenPrefix,
    scope: "run:read",
    redact: row.redact === 1,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
  };
}

function loadRun(ctx: RequestContext, role: "viewer" | "approver" | "admin"): RunRecordRow {
  const row = ctx.repo.runRecordById(ctx.params.id as string);
  if (!row) throw notFound("Run not found");
  requireWorkspaceRole(ctx, requireIdentity(ctx), row.workspaceId, role);
  return row;
}

function shareUnavailable(): ApiError {
  // One answer for unknown, expired, revoked and deleted-run tokens: the
  // endpoint must not tell a caller which tokens ever existed.
  return new ApiError(404, "share_unavailable", "This share link is not available");
}

export function registerRunRoutes(router: Router, ctx: AppContext): void {
  const shareReadLimiter = new SlidingWindowLimiter(SHARE_READ_LIMIT, SHARE_READ_WINDOW_MS);

  router.post("/api/v1/runs", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const body = isRecord(request.body) ? request.body : {};
    const workspaceId = requireString(body, "workspaceId");
    requireWorkspaceRole(request, identity, workspaceId, "approver");

    const title = requireString(body, "title", { maxLength: TITLE_MAX_LENGTH });
    const verdicts = parseVerdictInput(body);
    const artifacts = parseArtifactInput(body);
    const transcript = transcriptOf(body);

    let traceBundleJson: string | null = null;
    let tracePublicKeyPem: string | null = null;
    let traceValid: boolean | null = null;
    let traceReason: string | null = null;
    if (body.trace !== undefined && body.trace !== null) {
      if (!isRecord(body.trace)) throw badRequest('Field "trace" must be the trace document object');
      const publicKeyPem =
        optionalString(body, "publicKeyPem") ??
        recordedTracePublicKey(body.trace) ??
        request.repo.workspaceKey(workspaceId)?.publicKeyPem;
      if (!publicKeyPem) {
        throw new ApiError(
          400,
          "public_key_required",
          "Supply publicKeyPem or save a signing key for this workspace",
        );
      }
      const verification = verifyTraceBundle(body.trace, publicKeyPem);
      traceBundleJson = canonicalizeJcs(body.trace);
      tracePublicKeyPem = publicKeyPem;
      traceValid = verification.valid;
      traceReason = verification.reason ?? null;
    }

    const row = request.repo.createRunRecord({
      id: newId("run"),
      workspaceId,
      title,
      verdictsJson: verdictsJsonOf(verdicts),
      traceBundleJson,
      tracePublicKeyPem,
      traceValid,
      traceReason,
      transcript,
      artifactsJson: artifactsJsonOf(artifacts),
      createdBy: identity.userId,
      createdAt: request.now().toISOString(),
    });
    return { status: 201, body: { run: runView(row, { comments: [] }) } };
  });

  router.get("/api/v1/runs", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "viewer");

    const requested = Number(request.query.limit ?? RUN_LIST_DEFAULT_LIMIT);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : RUN_LIST_DEFAULT_LIMIT;
    const rows = request.repo.listRunRecords(workspaceId, limit);
    const runs = rows.map((row) => {
      const view = runView(row, { includeDocument: false });
      return {
        id: view.id,
        title: view.title,
        outcome: view.outcome,
        counts: view.counts,
        artifactCount: view.artifacts.length,
        commentCount: row.commentCount,
        shareCount: row.shareCount,
        createdBy: view.createdBy,
        createdAt: view.createdAt,
        trace: view.trace ?? null,
      };
    });
    const passing = runs.filter((run) => run.outcome === "pass").length;
    return {
      body: {
        runs,
        counts: {
          total: runs.length,
          passing,
          failing: runs.length - passing,
          shared: runs.filter((run) => run.shareCount > 0).length,
        },
      },
    };
  });

  router.get("/api/v1/runs/:id", async (request) => {
    const row = loadRun(request, "viewer");
    return { body: { run: runView(row, { comments: commentsOf(request, row.id) }) } };
  });

  router.delete("/api/v1/runs/:id", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const row = request.repo.runRecordById(request.params.id as string);
    if (!row) throw notFound("Run not found");
    requireWorkspaceRole(request, identity, row.workspaceId, "admin");
    request.repo.deleteRunRecord(row.workspaceId, row.id);
    return { status: 204 };
  });

  router.get("/api/v1/runs/:id/export", async (request) => {
    const row = loadRun(request, "viewer");
    const format = (request.query.format ?? "json").trim().toLowerCase();
    if (format !== "json" && format !== "html") {
      throw badRequest('Query parameter "format" must be "json" or "html"');
    }
    const exportedAt = request.now().toISOString();
    const view = runView(row, { comments: commentsOf(request, row.id) });

    if (format === "html") {
      return new Response(renderRunHtml(view, exportedAt), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-disposition": `inline; filename="${row.id}.html"`,
        },
      });
    }

    const { comments, ...run } = view;
    return {
      body: {
        schemaVersion: "dirgha.run-record.v1",
        exportedAt,
        run: comments ? { ...run, comments } : run,
        trace: view.trace ?? null,
        verify: {
          method: "POST /api/v1/traces/verify",
          body: { trace: view.trace?.document ?? null, publicKeyPem: view.trace?.publicKeyPem ?? null },
          equivalentLocal: "verifyTraceBundle(trace.document, trace.publicKeyPem)",
        },
      },
    };
  });

  router.post("/api/v1/runs/:id/share", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const row = loadRun(request, "admin");
    const body = isRecord(request.body) ? request.body : {};

    const requestedTtl = body.expiresInSeconds;
    let expiresAt: string | null = null;
    if (requestedTtl !== undefined && requestedTtl !== null) {
      if (
        !Number.isInteger(requestedTtl) ||
        (requestedTtl as number) < SHARE_MIN_TTL_SECONDS ||
        (requestedTtl as number) > SHARE_MAX_TTL_SECONDS
      ) {
        throw badRequest(
          `Field "expiresInSeconds" must be an integer between ${SHARE_MIN_TTL_SECONDS} and ${SHARE_MAX_TTL_SECONDS}`,
        );
      }
      expiresAt = new Date(request.now().getTime() + (requestedTtl as number) * 1000).toISOString();
    }
    const redact = body.redact;
    if (redact !== undefined && typeof redact !== "boolean") {
      throw badRequest('Field "redact" must be a boolean');
    }

    const secret = `${SHARE_NAMESPACE}${randomBase62(SHARE_SECRET_LENGTH)}`;
    const share = request.repo.createRunShare({
      id: newId("shr"),
      runId: row.id,
      workspaceId: row.workspaceId,
      tokenHash: sha256Hex(secret),
      tokenPrefix: secret.slice(0, SHARE_PREFIX_LENGTH),
      redact: redact === true ? 1 : 0,
      expiresAt,
      createdBy: identity.userId,
      createdAt: request.now().toISOString(),
      revokedAt: null,
      lastUsedAt: null,
    });
    return {
      status: 201,
      body: {
        share: shareView(share),
        token: secret,
        url: `${originOf(request)}/api/v1/share/${secret}`,
      },
    };
  });

  router.get("/api/v1/runs/:id/shares", async (request) => {
    const row = loadRun(request, "admin");
    return { body: { shares: request.repo.listRunShares(row.id).map(shareView) } };
  });

  router.delete("/api/v1/runs/:id/share/:shareId", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const row = loadRun(request, "admin");
    const revoked = request.repo.revokeRunShare(row.id, request.params.shareId as string, request.now().toISOString());
    if (!revoked) throw notFound("No live share token with that id on this run");
    return { status: 204 };
  });

  /**
   * The unauthenticated read. No cookie is consulted, no workspace metadata is
   * returned, and the rate limit is per client IP so one shared link cannot be
   * used to enumerate anything.
   */
  router.get("/api/v1/share/:token", async (request) => {
    const ip = request.req.socket.remoteAddress ?? "unknown";
    if (!shareReadLimiter.take(ip, request.now().getTime())) {
      throw new ApiError(429, "rate_limited", "Too many share reads; try again in a minute");
    }

    const token = (request.params.token as string).trim();
    const share = token.length > 0 ? request.repo.runShareByHash(sha256Hex(token)) : undefined;
    if (!share || share.revokedAt) throw shareUnavailable();
    if (share.expiresAt && Date.parse(share.expiresAt) <= request.now().getTime()) throw shareUnavailable();

    const run = request.repo.runRecordById(share.runId);
    if (!run) throw shareUnavailable();

    request.repo.touchRunShare(share.id, request.now().toISOString());
    return {
      headers: { "x-robots-tag": "noindex, nofollow" },
      body: {
        shared: {
          scope: "run:read",
          redact: share.redact === 1,
          expiresAt: share.expiresAt,
        },
        record: share.redact === 1 ? redactedRunView(run) : sharedRunView(run),
      },
    };
  });
}
