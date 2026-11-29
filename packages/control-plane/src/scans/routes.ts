/**
 * Arniko release evidence: ingest a scan (SARIF, CycloneDX, arniko JSON,
 * OpenVEX or CSAF), list what was ingested, and download the evidence bundle
 * that pins the findings to the exact upstream document.
 */

import { newId } from "../lib/crypto.ts";
import { isRecord, optionalString, requireString, type RequestContext } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { AppContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { ScanRow } from "../types.ts";
import {
  SCAN_KINDS,
  UnrecognisedScanError,
  detectScanKind,
  isScanKind,
  parseScanDocument,
  type ScanCoverage,
  type ScanFinding,
  type ScanState,
} from "./ingest.ts";

export interface ScanDto {
  id: string;
  workspaceId: string;
  kind: ScanRow["kind"];
  tool: string;
  toolVersion: string | null;
  target: string | null;
  findingCount: number;
  createdAt: string;
  states: Record<ScanState, ScanFinding[]>;
  coverage: ScanCoverage;
  evidence: Record<string, unknown>;
}

export function registerScanRoutes(router: Router, _ctx: AppContext): void {
  router.post("/api/v1/scans/ingest", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId");
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");

    const payload = isRecord(ctx.body) ? ctx.body.payload : undefined;
    if (!isRecord(payload)) throw new ApiError(400, "invalid_scan_document", "Field \"payload\" must be a JSON object");

    const requestedKind = optionalString(ctx.body, "kind");
    const kind = requestedKind ?? detectScanKind(payload);
    if (!kind) {
      throw new ApiError(
        400,
        "invalid_scan_document",
        `Cannot detect the scan format; supply one of ${SCAN_KINDS.join(", ")}`,
      );
    }
    if (!isScanKind(kind)) {
      throw badRequest(`Field "kind" must be one of ${SCAN_KINDS.join(", ")}`);
    }

    let parsed;
    try {
      parsed = parseScanDocument(payload, kind, optionalString(ctx.body, "target"));
    } catch (error) {
      if (error instanceof UnrecognisedScanError) {
        throw new ApiError(400, "invalid_scan_document", error.message);
      }
      throw error;
    }

    const createdAt = ctx.now().toISOString();
    const scanId = newId("scn");
    const evidence = {
      schema: "dirgha.scan-evidence.v1",
      scanId,
      kind: parsed.kind,
      tool: parsed.tool,
      toolVersion: parsed.toolVersion,
      target: parsed.target,
      ingestedAt: createdAt,
      coverage: parsed.coverage,
      states: Object.fromEntries(
        Object.entries(parsed.states).map(([state, findings]) => [state, findings.length]),
      ),
      findings: parsed.findings,
      upstream: parsed.evidence,
    };

    const row = ctx.repo.createScan({
      id: scanId,
      workspaceId,
      kind: parsed.kind,
      tool: parsed.tool,
      toolVersion: parsed.toolVersion,
      target: parsed.target,
      findingCount: parsed.findings.length,
      coverageJson: JSON.stringify(parsed.coverage),
      statesJson: JSON.stringify(parsed.states),
      evidenceJson: JSON.stringify(evidence),
      createdBy: identity.userId,
      createdAt,
    });

    const event = {
      id: newId("evt"),
      workspaceId,
      type: "scan.ingested",
      payload: {
        scanId: row.id,
        kind: row.kind,
        tool: row.tool,
        findingCount: row.findingCount,
        coverage: parsed.coverage,
      },
      createdAt,
    };
    ctx.repo.appendEvent({ ...event, payloadJson: JSON.stringify(event.payload) });
    ctx.events.publish(event);

    return { status: 201, body: { scan: scanDto(row) } };
  });

  router.get("/api/v1/scans", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    return { body: { scans: ctx.repo.listScans(workspaceId).map(scanDto) } };
  });

  router.get("/api/v1/scans/:id", async (ctx) => {
    const identity = requireIdentity(ctx);
    const row = ctx.repo.scanById(ctx.params.id as string);
    if (!row) throw notFound("Scan not found");
    requireWorkspaceRole(ctx, identity, row.workspaceId, "viewer");
    return { body: { scan: scanDto(row) } };
  });
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function scanDto(row: ScanRow): ScanDto {
  const stored = parseJson<Record<string, unknown>>(row.evidenceJson, {});
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind,
    tool: row.tool,
    toolVersion: row.toolVersion,
    target: row.target,
    findingCount: row.findingCount,
    createdAt: row.createdAt,
    states: parseJson<Record<ScanState, ScanFinding[]>>(row.statesJson, {
      exploitable: [],
      reachable: [],
      present: [],
      unreachable: [],
      not_applicable: [],
      unknown: [],
    }),
    coverage: parseJson<ScanCoverage>(row.coverageJson, {
      requested: 0,
      completed: 0,
      ran: [],
      skipped: [],
      failed: [],
      notes: [],
    }),
    evidence: { bundle: stored },
  };
}
