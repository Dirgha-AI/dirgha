/**
 * Canonical Dirgha decision-evidence ingest, verification and read APIs.
 *
 * Bundles are verified offline under the workspace signing key before any row
 * is written. The stored document is the RFC 8785 canonical form, so Desktop
 * and audit exports project the same bytes the signatures cover.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, newId, sha256Hex } from "../lib/crypto.ts";
import { isRecord, optionalString, requireString, type RequestContext } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { AppContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { EvidenceBundleRow } from "../types.ts";
import { verifyEvidenceBundle } from "./verify.ts";

export interface EvidenceBundleDto {
  id: string;
  workspaceId: string;
  bundleId: string | null;
  bundleDigest: string;
  receiptCount: number;
  signerFingerprint: string | null;
  verified: boolean;
  createdAt: string;
  document: Record<string, unknown>;
}

function dto(row: EvidenceBundleRow): EvidenceBundleDto {
  const parsed: unknown = JSON.parse(row.bundleJson);
  if (!isRecord(parsed)) throw new Error("stored evidence bundle is not an object");
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    bundleId: row.bundleId,
    bundleDigest: row.bundleDigest,
    receiptCount: row.receiptCount,
    signerFingerprint: row.signerFingerprint,
    verified: row.verified === 1,
    createdAt: row.createdAt,
    document: parsed,
  };
}

function workspaceKey(ctx: RequestContext, workspaceId: string): { publicKeyPem: string; keyFingerprint: string } {
  const key = ctx.repo.workspaceKey(workspaceId);
  if (!key) {
    throw new ApiError(
      400,
      "evidence_key_required",
      "Save a signing key for this workspace before ingesting decision evidence",
    );
  }
  return { publicKeyPem: key.publicKeyPem, keyFingerprint: key.keyFingerprint };
}

export function registerEvidenceRoutes(router: Router, _ctx: AppContext): void {
  router.post("/api/v1/evidence/bundles/ingest", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId");
    const record = isRecord(ctx.body) ? ctx.body : {};
    if (!isRecord(record.bundle)) throw badRequest('Field "bundle" must be the evidence bundle object');
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const key = workspaceKey(ctx, workspaceId);
    const bundle = record.bundle;
    const verification = verifyEvidenceBundle(bundle, key.publicKeyPem);
    ctx.metrics?.recordReceiptVerification(verification.ok, "evidence");
    if (!verification.ok) {
      throw new ApiError(422, "evidence_verification_failed", "Evidence bundle verification failed");
    }

    const bundleJson = canonicalizeJcs(bundle);
    const bundleDigest = sha256Hex(bundleJson);
    const createdAt = ctx.now().toISOString();
    const receiptCount = Array.isArray(bundle.receipts) ? bundle.receipts.length : verification.verified;
    const payload = {
      evidenceBundleId: newId("evb"),
      bundleId: optionalString(bundle, "bundleId") ?? null,
      bundleDigest,
      receiptCount,
    };
    // Bundle row and its ingestion event commit together: a failed event
    // write rolls the bundle back, so a retry re-ingests with its event.
    // `inserted` is the actual insert outcome, so concurrent writers cannot
    // both claim 201 or both emit. SSE publishes only after the commit.
    const eventId = newId("evt");
    const result = ctx.repo.ingestEvidenceBundle(
      {
        id: payload.evidenceBundleId,
        workspaceId,
        bundleId: payload.bundleId,
        bundleDigest,
        receiptCount,
        signerFingerprint: key.keyFingerprint,
        bundleJson,
        publicKeyPem: key.publicKeyPem,
        createdBy: identity.userId,
        createdAt,
      },
      {
        id: eventId,
        type: "evidence.ingested",
        payloadJson: JSON.stringify(payload),
        createdAt,
      },
    );
    if (result.inserted) {
      ctx.events.publish({
        id: eventId,
        workspaceId,
        type: "evidence.ingested",
        payload: { ...payload, evidenceBundleId: result.bundle.id },
        createdAt,
      });
    }
    return {
      status: result.inserted ? 201 : 200,
      body: { bundle: dto(result.bundle), verification, duplicate: !result.inserted },
    };
  });

  router.post("/api/v1/evidence/bundles/verify", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = requireString(ctx.body, "workspaceId");
    const record = isRecord(ctx.body) ? ctx.body : {};
    if (!isRecord(record.bundle)) throw badRequest('Field "bundle" must be the evidence bundle object');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const key = workspaceKey(ctx, workspaceId);
    const verification = verifyEvidenceBundle(record.bundle, key.publicKeyPem);
    ctx.metrics?.recordReceiptVerification(verification.ok, "evidence");
    return { body: verification };
  });

  router.get("/api/v1/evidence/bundles", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    return {
      body: {
        bundles: ctx.repo.listEvidenceBundles(workspaceId).map((row) => ({
          id: row.id,
          workspaceId: row.workspaceId,
          bundleId: row.bundleId,
          bundleDigest: row.bundleDigest,
          receiptCount: row.receiptCount,
          signerFingerprint: row.signerFingerprint,
          verified: row.verified === 1,
          createdAt: row.createdAt,
        })),
      },
    };
  });

  router.get("/api/v1/evidence/bundles/:id", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const row = ctx.repo.evidenceBundleById(ctx.params.id as string);
    if (!row || row.workspaceId !== workspaceId) throw notFound("Evidence bundle not found");
    return { body: { bundle: dto(row) } };
  });
}
