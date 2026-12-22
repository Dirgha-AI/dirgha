/**
 * Lokahi policy manifests: list, create (from a starter pack or a custom
 * fragment), sign with the workspace Ed25519 key, and export the signed
 * manifest plus the `/etc/dirgha/policy.json` organisation lock.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.ts";
import { attributeRequestWorkspace, requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { canonicalizeJcs, newId, sha256Hex, signManifest } from "../lib/crypto.ts";
import type { PolicyRow } from "../types.ts";
import { ROLE_RANK, type Identity, type Role } from "../types.ts";
import { getOrCreateKey, loadPrivateKey } from "./keys.ts";
import {
  STARTER_PACKS,
  TOOL_CLASSES,
  findStarterPack,
  instantiatePack,
  packToolSummaries,
  type PolicyManifest,
} from "./packs.ts";

interface PolicyDto {
  id: string;
  workspaceId: string;
  name: string;
  starterKey: string | null;
  status: "draft" | "signed";
  signerFingerprint: string | null;
  createdBy: string;
  createdAt: string;
  signedAt: string | null;
  manifest: Record<string, unknown>;
  signedManifest: Record<string, unknown> | null;
}

function parseObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function toPolicyDto(row: PolicyRow): PolicyDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    starterKey: row.starterKey,
    status: row.status,
    signerFingerprint: row.signerFingerprint,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    signedAt: row.signedAt,
    manifest: parseObject(row.manifestJson) ?? {},
    signedManifest: parseObject(row.signedManifestJson),
  };
}

/** Validate a caller-supplied manifest: version + a non-empty typed tools table. */
function validateManifest(value: unknown): PolicyManifest {
  if (!isRecord(value)) throw badRequest('Field "manifest" must be a JSON object');
  const version = value.manifest_version;
  if (typeof version !== "string" || version.trim().length === 0) {
    throw badRequest('Manifest requires a non-empty "manifest_version" (for example "1.1")');
  }
  if (!isRecord(value.tools)) throw badRequest('Manifest requires a "tools" table');
  const entries = Object.entries(value.tools);
  if (entries.length === 0) throw badRequest('Manifest "tools" table must declare at least one tool');
  for (const [name, rule] of entries) {
    if (!isRecord(rule)) throw badRequest(`Tool "${name}" must be an object carrying a class`);
    if (typeof rule.class !== "string" || !TOOL_CLASSES.includes(rule.class as never)) {
      throw badRequest(`Tool "${name}" class must be one of ${TOOL_CLASSES.join(", ")}`);
    }
  }
  return value as PolicyManifest;
}

/** The caller's role in the policy's workspace, or undefined for a non-member. */
function workspaceRoleOf(ctx: RequestContext, identity: Identity, workspaceId: string): Role | undefined {
  if (identity.kind === "token") {
    return identity.workspaceId === workspaceId ? identity.role : undefined;
  }
  return ctx.repo.memberRole(workspaceId, identity.userId);
}

function readPolicy(
  ctx: RequestContext,
  identity: Identity,
  policyId: string,
  minimum: Role,
): PolicyRow {
  const policy = ctx.repo.policyById(policyId);
  if (!policy) throw notFound("Policy not found");
  const role = workspaceRoleOf(ctx, identity, policy.workspaceId);
  if (!role || ROLE_RANK[role] < ROLE_RANK.viewer) throw notFound("Policy not found");
  if (ROLE_RANK[role] < ROLE_RANK[minimum]) throw forbidden(`Requires role ${minimum} or higher`);
  attributeRequestWorkspace(ctx, policy.workspaceId);
  return policy;
}

function workspaceIdFromQuery(ctx: RequestContext): string {
  const workspaceId = ctx.query.workspaceId?.trim();
  if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
  return workspaceId;
}

export function registerPolicyRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/policies", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = workspaceIdFromQuery(request);
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    return {
      body: {
        policies: request.repo.listPolicies(workspaceId).map(toPolicyDto),
        starterPacks: STARTER_PACKS.map((pack) => ({
          key: pack.key,
          name: pack.name,
          description: pack.description,
          ttlSeconds: pack.ttlSeconds,
          tools: packToolSummaries(pack.manifest),
        })),
      },
    };
  });

  router.post("/api/v1/policies", async (request) => {
    const identity = requireIdentity(request);
    const body = isRecord(request.body) ? request.body : {};
    const workspaceId = requireString(body, "workspaceId");
    requireWorkspaceRole(request, identity, workspaceId, "admin");

    const name = requireString(body, "name", { maxLength: 200 });
    const starterKey = optionalString(body, "starterKey");
    if (starterKey !== undefined && body.manifest !== undefined) {
      throw badRequest('Provide either "starterKey" or "manifest", not both');
    }

    let manifest: PolicyManifest;
    let manifestStarterKey: string | null = null;
    if (starterKey !== undefined) {
      const pack = findStarterPack(starterKey);
      if (!pack) {
        throw badRequest(
          `Unknown starterKey "${starterKey}"; available: ${STARTER_PACKS.map((entry) => entry.key).join(", ")}`,
        );
      }
      manifest = instantiatePack(pack, request.now());
      manifestStarterKey = pack.key;
    } else {
      manifest = validateManifest(body.manifest);
    }

    const now = request.now();
    const row = request.repo.createPolicy({
      id: newId("pol"),
      workspaceId,
      name,
      starterKey: manifestStarterKey,
      manifestJson: JSON.stringify(manifest),
      createdBy: identity.userId,
      createdAt: now.toISOString(),
    });
    return { status: 201, body: { policy: toPolicyDto(row) } };
  });

  router.get("/api/v1/policies/:id", async (request) => {
    const identity = requireIdentity(request);
    const policy = readPolicy(request, identity, request.params.id as string, "viewer");
    return { body: { policy: toPolicyDto(policy) } };
  });

  router.post("/api/v1/policies/:id/sign", async (request) => {
    const identity = requireIdentity(request);
    const policy = readPolicy(request, identity, request.params.id as string, "admin");
    requireCsrf(request, identity);

    const key = getOrCreateKey(request.repo, request.config, policy.workspaceId, request.now());
    const privateKeyPem = loadPrivateKey(request.repo, request.config, policy.workspaceId);
    if (!privateKeyPem) throw conflict("Workspace signing key is unavailable");

    const manifest = parseObject(policy.manifestJson);
    if (!manifest) throw conflict("Stored manifest is not a JSON object");

    const signed = signManifest(manifest, privateKeyPem);
    const saved = request.repo.savePolicySignature({
      id: policy.id,
      signedManifestJson: JSON.stringify(signed.signedManifest),
      signerFingerprint: signed.signerFingerprint,
      signedAt: request.now().toISOString(),
    });
    if (!saved) throw notFound("Policy not found");

    return {
      body: {
        policy: toPolicyDto(saved),
        signedManifest: signed.signedManifest,
        signerFingerprint: saved.signerFingerprint ?? key.keyFingerprint,
      },
    };
  });

  router.get("/api/v1/policies/:id/export", async (request) => {
    const identity = requireIdentity(request);
    const policy = readPolicy(request, identity, request.params.id as string, "viewer");

    const signedManifest = parseObject(policy.signedManifestJson);
    if (policy.status !== "signed" || !signedManifest || !policy.signedAt) {
      throw conflict("Policy is not signed yet");
    }
    const key = request.repo.workspaceKey(policy.workspaceId);
    if (!key) throw conflict("Workspace signing key is missing");

    const orgLock = {
      schema: "dirgha.org-policy.v1",
      workspaceId: policy.workspaceId,
      policyId: policy.id,
      manifestPath: `/etc/dirgha/policies/${policy.id}.json`,
      manifestSha256: sha256Hex(canonicalizeJcs(signedManifest)),
      signerKeyFingerprint: policy.signerFingerprint ?? key.keyFingerprint,
      signedAt: policy.signedAt,
      enforcement: { mode: "enforce" },
    };

    return {
      body: {
        policy: toPolicyDto(policy),
        signedManifest,
        orgLock,
        publicKeyPem: key.publicKeyPem,
      },
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": 'attachment; filename="dirgha-policy.json"',
      },
    };
  });
}
