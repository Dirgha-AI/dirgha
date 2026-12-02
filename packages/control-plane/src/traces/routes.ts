/**
 * Trace ledger: ingest, list, read and offline-verify Lokahi trace bundles.
 *
 * Ingest verifies first and stores the verdict with the bundle, so a tampered
 * trace lands in the ledger as evidence with `valid: false` instead of being
 * silently dropped. The stored bytes are the RFC 8785 canonical document, which
 * is exactly what the signature covers.
 */

import { canonicalizeJcs, newId } from "../lib/crypto.ts";
import { isRecord, optionalString, requireString, type RequestContext } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { AppContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { TraceRow } from "../types.ts";
import { parseTraceEntries, recordedTracePublicKey, verifyTraceBundle, type TraceEntry } from "./verify.ts";

const TRACE_SOURCES: ReadonlyArray<TraceRow["source"]> = ["cli", "gateway", "lokahi", "demo", "api"];

export interface TraceDto {
  id: string;
  workspaceId: string;
  source: TraceRow["source"];
  traceId: string;
  entryCount: number;
  chainHead: string;
  signerFingerprint: string | null;
  valid: boolean;
  verificationReason: string | null;
  createdAt: string;
  publicKeyPem: string;
  entries: TraceEntry[];
  /** The full signed RFC 8785 bundle, exactly as stored. */
  document: Record<string, unknown>;
}

function traceDto(row: TraceRow): TraceDto {
  let bundle: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.bundleJson);
    if (isRecord(parsed)) bundle = parsed;
  } catch {
    bundle = {};
  }
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    source: row.source,
    traceId: row.traceId,
    entryCount: row.entryCount,
    chainHead: row.chainHead,
    signerFingerprint: row.signerFingerprint,
    valid: row.valid === 1,
    verificationReason: row.verificationReason,
    createdAt: row.createdAt,
    publicKeyPem: row.publicKeyPem,
    entries: parseTraceEntries(bundle),
    document: bundle,
  };
}

function emit(ctx: RequestContext, workspaceId: string, type: string, payload: unknown): void {
  const event = {
    id: newId("evt"),
    workspaceId,
    type,
    payload,
    createdAt: ctx.now().toISOString(),
  };
  ctx.repo.appendEvent({ ...event, payloadJson: JSON.stringify(payload) });
  ctx.events.publish(event);
}

export function registerTraceRoutes(router: Router, _ctx: AppContext): void {
  router.post("/api/v1/traces/ingest", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId");
    const source = requireString(ctx.body, "source");
    if (!TRACE_SOURCES.includes(source as TraceRow["source"])) {
      throw badRequest(`Field "source" must be one of ${TRACE_SOURCES.join(", ")}`);
    }
    const record = isRecord(ctx.body) ? ctx.body : {};
    const bundle = record.trace;
    if (!isRecord(bundle)) throw badRequest('Field "trace" must be the trace document object');
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");

    let publicKeyPem = optionalString(ctx.body, "publicKeyPem") ?? recordedTracePublicKey(bundle);
    if (!publicKeyPem) {
      publicKeyPem = ctx.repo.workspaceKey(workspaceId)?.publicKeyPem;
    }
    if (!publicKeyPem) {
      throw new ApiError(
        400,
        "public_key_required",
        "Supply publicKeyPem or save a signing key for this workspace",
      );
    }

    const verification = verifyTraceBundle(bundle, publicKeyPem);
    const entries = Array.isArray(bundle.entries) ? bundle.entries : [];
    const row = ctx.repo.createTrace({
      id: newId("trc"),
      workspaceId,
      source: source as TraceRow["source"],
      traceId: typeof bundle.traceId === "string" ? bundle.traceId : "",
      entryCount: entries.length,
      chainHead: typeof bundle.chainHead === "string" ? bundle.chainHead : "",
      signerFingerprint:
        typeof bundle.signer_key_fingerprint === "string" ? bundle.signer_key_fingerprint : null,
      bundleJson: canonicalizeJcs(bundle),
      publicKeyPem,
      valid: verification.valid,
      verificationReason: verification.reason ?? null,
      createdBy: identity.userId,
      createdAt: ctx.now().toISOString(),
    });

    emit(ctx, workspaceId, "trace.ingested", {
      traceId: row.id,
      bundleTraceId: row.traceId,
      source: row.source,
      entryCount: row.entryCount,
      chainHead: row.chainHead,
      valid: row.valid === 1,
      verificationReason: row.verificationReason,
    });

    return { status: 201, body: { trace: traceDto(row), verification } };
  });

  router.post("/api/v1/traces/verify", async (ctx) => {
    const identity = requireIdentity(ctx);
    const record = isRecord(ctx.body) ? ctx.body : {};
    if (!isRecord(record.trace)) throw badRequest('Field "trace" must be the trace document object');

    // A bundle may carry the key that signed it. That key beats the workspace's
    // current key, which a per-record signer never used; a key supplied in the
    // request still wins over both.
    let publicKeyPem = optionalString(ctx.body, "publicKeyPem") ?? recordedTracePublicKey(record.trace);
    const workspaceId = optionalString(ctx.body, "workspaceId");
    if (!publicKeyPem && workspaceId) {
      requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
      publicKeyPem = ctx.repo.workspaceKey(workspaceId)?.publicKeyPem;
    }

    return { body: verifyTraceBundle(record.trace, publicKeyPem) };
  });

  router.get("/api/v1/traces", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");

    const rows = ctx.repo.listTraces(workspaceId);
    const traces = rows.map(traceDto);
    const valid = traces.filter((trace) => trace.valid).length;
    return {
      body: {
        traces,
        counts: { total: traces.length, valid, invalid: traces.length - valid },
      },
    };
  });

  router.get("/api/v1/traces/:id", async (ctx) => {
    const identity = requireIdentity(ctx);
    const row = ctx.repo.traceById(ctx.params.id as string);
    if (!row) throw notFound("Trace not found");
    requireWorkspaceRole(ctx, identity, row.workspaceId, "viewer");
    return { body: { trace: traceDto(row) } };
  });
}
