/**
 * DAG-facing receipt signer routes (/v1/...).
 *
 * POST /v1/receipts:append signs an unsigned dirgha.receipt/v1 with the
 * workspace Ed25519 key and appends it to the per-root hash chain.
 * GET /v1/receipts:verify re-verifies the stored chain with the workspace
 * public key. Bearer drg_live_... tokens (or a session) are required; the
 * workspace role is approver for append and viewer for verify.
 */

import type { AppContext } from "../http/context.ts";
import { isRecord, optionalString } from "../http/context.ts";
import { ApiError, badRequest } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { getOrCreateKey, listWorkspaceKeyVersions, loadPrivateKey } from "../policies/keys.ts";
import { isReceiptKind, payloadSha256, RECEIPT_ALGORITHM, RECEIPT_SCHEMA } from "./canonical.ts";
import { appendReceipt, ReceiptEventConflictError, verifyReceiptLedger } from "./ledger.ts";

const MAX_ID_LENGTH = 200;

function requiredId(body: unknown, camel: string, snake: string, maxLength: number): string {
  const value = optionalString(body, camel) ?? optionalString(body, snake);
  if (!value) throw badRequest('Field "' + camel + '" is required');
  if (value.length > maxLength) throw badRequest('Field "' + camel + '" exceeds ' + maxLength + " characters");
  return value;
}

export function registerReceiptRoutes(router: Router, _ctx: AppContext): void {
  router.post("/v1/receipts:append", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requiredId(ctx.body, "workspaceId", "workspace_id", MAX_ID_LENGTH);
    const rootDagId = requiredId(ctx.body, "rootDagId", "root_dag_id", MAX_ID_LENGTH);
    const eventId = requiredId(ctx.body, "eventId", "event_id", MAX_ID_LENGTH);
    const kind = requiredId(ctx.body, "kind", "kind", 120);
    if (!isReceiptKind(kind)) throw badRequest('Field "kind" must match ^[a-z][a-z0-9._-]*$');
    const record = isRecord(ctx.body) ? ctx.body : {};
    if (!isRecord(record.payload)) throw badRequest('Field "payload" must be a JSON object');
    const schema = optionalString(ctx.body, "schema");
    if (schema !== undefined && schema !== RECEIPT_SCHEMA) throw badRequest('Field "schema" must be "' + RECEIPT_SCHEMA + '"');
    const algorithm = optionalString(ctx.body, "algorithm");
    if (algorithm !== undefined && algorithm !== RECEIPT_ALGORITHM) throw badRequest('Field "algorithm" must be "' + RECEIPT_ALGORITHM + '"');
    const issuedAt = optionalString(ctx.body, "issued_at") ?? optionalString(ctx.body, "issuedAt");
    const nonce = optionalString(ctx.body, "nonce");
    if (nonce !== undefined && nonce.length < 16) throw badRequest('Field "nonce" must be at least 16 characters');
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");

    const key = getOrCreateKey(ctx.repo, ctx.config, workspaceId, ctx.now());
    const suppliedKeyId = optionalString(ctx.body, "key_id");
    if (suppliedKeyId !== undefined && suppliedKeyId !== key.keyFingerprint) {
      throw badRequest('Field "key_id" does not match the workspace signing key');
    }
    const suppliedPayloadHash = optionalString(ctx.body, "payload_sha256");
    if (suppliedPayloadHash !== undefined && suppliedPayloadHash !== payloadSha256(record.payload)) {
      throw badRequest('Field "payload_sha256" does not match the canonical payload digest');
    }
    const privateKeyPem = loadPrivateKey(ctx.repo, ctx.config, workspaceId);
    if (!privateKeyPem) throw new ApiError(500, "workspace_key_unavailable", "Workspace signing key is unavailable");

    try {
      const result = appendReceipt(ctx.repo, {
        workspaceId, rootDagId, eventId, kind, payload: record.payload,
        keyId: key.keyFingerprint, privateKeyPem, issuedAt, nonce, now: ctx.now(),
      });
      return {
        status: result.idempotent ? 200 : 201,
        body: {
          receipt: result.receipt, seq: result.seq, prevHash: result.prevHash, receiptHash: result.receiptHash,
          chainHead: result.chainHead, eventId, rootDagId, keyId: key.keyFingerprint,
          publicKeyPem: key.publicKeyPem, idempotent: result.idempotent,
        },
      };
    } catch (error) {
      if (error instanceof ReceiptEventConflictError) {
        throw new ApiError(409, "receipt_event_conflict", "event_id " + eventId + " already exists with different kind or payload");
      }
      throw error;
    }
  });

  router.get("/v1/receipts:verify", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    const rootDagId = (ctx.query.root_dag_id ?? ctx.query.rootDagId)?.trim();
    if (!rootDagId) throw badRequest('Query parameter "root_dag_id" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const key = ctx.repo.workspaceKey(workspaceId);
    if (!key) throw new ApiError(400, "receipt_key_required", "No signing key is stored for this workspace");
    listWorkspaceKeyVersions(ctx.repo, workspaceId, ctx.config);
    const result = verifyReceiptLedger(ctx.repo, {
      workspaceId, rootDagId, keyId: key.keyFingerprint, publicKeyPem: key.publicKeyPem,
      includeReceipts: ctx.query.include === "receipts",
    });
    ctx.metrics?.recordReceiptVerification(result.ok, "receipt");
    return { body: result };
  });
}
