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
import type { TraceRow, WorkspaceRow } from "../types.ts";
import { loadPrivateKey } from "../policies/keys.ts";
import { chargebackToCsv, summarizeChargebackTraces } from "./chargeback.ts";
import {
  AuditExportFilterError,
  MAX_AUDIT_EXPORT_LIMIT,
  auditExportToNdjson,
  buildAuditExportBundle,
  computePolicyDigests,
  parseAuditExportFilter,
  type AuditExportBundle,
  type AuditExportFilter,
} from "./export.ts";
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

/** Parse the shared export filter, mapping validation failures to a 400. */
function parseExportFilter(ctx: RequestContext): AuditExportFilter {
  try {
    return parseAuditExportFilter(ctx.query);
  } catch (error) {
    if (error instanceof AuditExportFilterError) throw badRequest(error.message);
    throw error;
  }
}

/**
 * Resolve an export's workspace: authenticated (401) first, then the named
 * workspace must exist (404), then the caller must hold at least the admin
 * role in it (403). An unknown workspace is therefore answered as not found,
 * while a known workspace the caller cannot administer is a role failure.
 */
function exportWorkspace(ctx: RequestContext): { workspaceId: string; workspace: WorkspaceRow } {
  const identity = requireIdentity(ctx);
  const workspaceId = ctx.query.workspaceId?.trim();
  if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
  const workspace = ctx.repo.workspaceById(workspaceId);
  if (!workspace) throw notFound("Workspace not found");
  requireWorkspaceRole(ctx, identity, workspaceId, "admin");
  return { workspaceId, workspace };
}

/**
 * Scan one workspace's ledger for an export. The repository caps a scan at
 * the export maximum, so a count query (the exposed `repo.db` one-off) tells
 * the bundle honestly when the scan window may have left traces out.
 */
function scannedTraces(ctx: RequestContext, workspaceId: string): { rows: TraceRow[]; scanCapped: boolean } {
  const rows = ctx.repo.listTraces(workspaceId, MAX_AUDIT_EXPORT_LIMIT);
  let scanCapped = rows.length >= MAX_AUDIT_EXPORT_LIMIT;
  try {
    const row = ctx.repo.db
      .prepare("SELECT COUNT(*) AS total FROM traces WHERE workspace_id = ?")
      .get(workspaceId) as { total?: unknown } | undefined;
    if (typeof row?.total === "number" || typeof row?.total === "bigint") {
      scanCapped = Number(row.total) > rows.length;
    }
  } catch {
    // Keep the length-based answer; the export stays bounded either way.
  }
  return { rows, scanCapped };
}

/**
 * Build the audit bundle for one workspace. Signing is best-effort by design:
 * only a workspace key that decrypts under the configured master key signs,
 * anything else yields an explicitly unsigned-digest-only bundle.
 */
function buildBundle(
  ctx: RequestContext,
  workspaceId: string,
  workspace: WorkspaceRow,
  filter: AuditExportFilter,
): AuditExportBundle {
  const { rows, scanCapped } = scannedTraces(ctx, workspaceId);
  const keyRow = ctx.repo.workspaceKey(workspaceId);
  let privateKeyPem: string | undefined;
  if (keyRow && ctx.config.masterKey) {
    try {
      privateKeyPem = loadPrivateKey(ctx.repo, ctx.config, workspaceId);
    } catch {
      privateKeyPem = undefined;
    }
  }
  return buildAuditExportBundle({
    workspaceId,
    workspace: { name: workspace.name, slug: workspace.slug },
    traces: rows,
    filter,
    generatedAt: ctx.now().toISOString(),
    policyDigests: computePolicyDigests(ctx.repo.listPolicies(workspaceId)),
    scanCapped,
    privateKeyPem,
    publicKeyPem: keyRow?.publicKeyPem,
  });
}

/** Write a plain-text export body directly so its headers survive (app.ts). */
function writeText(ctx: RequestContext, text: string, headers: Record<string, string>): undefined {
  for (const [name, value] of Object.entries(headers)) ctx.res.setHeader(name, value);
  ctx.res.setHeader("content-length", String(Buffer.byteLength(text)));
  ctx.res.writeHead(200);
  ctx.res.end(text);
  return undefined;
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
    ctx.metrics?.recordReceiptVerification(verification.valid, "trace");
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

    const verification = verifyTraceBundle(record.trace, publicKeyPem);
    ctx.metrics?.recordReceiptVerification(verification.valid, "trace");
    return { body: verification };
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

  // Registered before `/api/v1/traces/:id` so "export" and "chargeback" are
  // never captured as a trace id (the router matches in registration order).
  router.get("/api/v1/traces/export", async (ctx) => {
    const { workspaceId, workspace } = exportWorkspace(ctx);
    const filter = parseExportFilter(ctx);
    const format = (ctx.query.format?.trim() || "json").toLowerCase();
    if (format !== "json" && format !== "ndjson") {
      throw badRequest('Query parameter "format" must be one of json, ndjson');
    }
    const bundle = buildBundle(ctx, workspaceId, workspace, filter);
    // Register the exact bytes handed out. A newer export rotates this row;
    // only rotated rows are ever retention-eligible.
    const payloadText = format === "ndjson" ? auditExportToNdjson(bundle) : JSON.stringify(bundle);
    ctx.repo.recordAuditExportArtifact({
      id: newId("aexp"),
      workspaceId,
      format,
      bodyDigest: bundle.bundleDigest,
      generatedAt: bundle.generatedAt,
      payload: payloadText.length <= 4_000_000 ? payloadText : null,
    });
    if (format === "ndjson") {
      return writeText(ctx, payloadText, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "x-dirgha-bundle-digest": bundle.bundleDigest,
      });
    }
    return {
      body: bundle,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-dirgha-bundle-digest": bundle.bundleDigest,
      },
    };
  });

  router.get("/api/v1/traces/chargeback", async (ctx) => {
    const { workspaceId, workspace } = exportWorkspace(ctx);
    const parsed = parseExportFilter(ctx);
    const format = (ctx.query.format?.trim() || "json").toLowerCase();
    if (format !== "json" && format !== "csv") {
      throw badRequest('Query parameter "format" must be one of json, csv');
    }
    // A chargeback total must cover the whole bounded scan, not the export's
    // first page, unless the caller explicitly asks for a smaller limit.
    const filter: AuditExportFilter = ctx.query.limit?.trim()
      ? parsed
      : { ...parsed, limit: MAX_AUDIT_EXPORT_LIMIT };
    const bundle = buildBundle(ctx, workspaceId, workspace, filter);
    const summary = summarizeChargebackTraces({
      workspaceId,
      generatedAt: bundle.generatedAt,
      filter,
      truncated: bundle.truncated,
      traces: bundle.traces,
    });
    if (format === "csv") {
      return writeText(ctx, chargebackToCsv(summary), {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="dirgha-chargeback.csv"',
      });
    }
    return { body: summary };
  });

  router.get("/api/v1/traces/:id", async (ctx) => {
    const identity = requireIdentity(ctx);
    const row = ctx.repo.traceById(ctx.params.id as string);
    if (!row) throw notFound("Trace not found");
    requireWorkspaceRole(ctx, identity, row.workspaceId, "viewer");
    return { body: { trace: traceDto(row) } };
  });
}
