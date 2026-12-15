/**
 * Stack-health projection for workspace members (G14).
 *
 * Everything beyond this process's own liveness is read from the stack
 * lockfile the operator points `DIRGHA_STACK_LOCK_PATH` at — the same
 * `dirgha.stack-lock/1` document the CLI stack commands resolve and verify.
 * A field the lock does not carry, or a lock that cannot be read, is reported
 * as an explicit unknown in `unknowns`; nothing here is synthesised. The
 * control plane does not supervise stack services, so per-service readiness
 * is always `unknown` and only the declared health target is surfaced.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { isRecord, type AppContext, type RequestContext } from "../http/context.ts";
import { badRequest } from "../http/errors.ts";
import { requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { SERVICE, VERSION, databaseHealthy } from "../health/routes.ts";
import { BUNDLE_SCHEMA, CHECKPOINT_SCHEMA, RECEIPT_SCHEMA } from "../evidence/verify.ts";

const STACK_LOCK_SCHEMA = "dirgha.stack-lock/1";
const STACK_CONTRACT = "dirgha/1";

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

interface LockProjection {
  source: "lockfile";
  schema: string;
  contract: string;
  profile: string | null;
  createdAt: string | null;
  signaturePresent: boolean;
  modules: Array<{
    name: string;
    version: string | null;
    apiVersion: number | null;
    artifactDigest: string | null;
    sourceCommit: string | null;
  }>;
  policy: { pack: string | null; mode: string | null; digest: string | null };
  evidence: { receipt: string | null; export: string | null };
  controlPlane: { enabled: boolean | null };
  services: Array<{ name: string; readiness: "unknown"; healthTarget: Record<string, unknown> | null }>;
}

function healthTargetOf(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (value.type === "http" && typeof value.url === "string") {
    return { type: "http", url: value.url };
  }
  if (value.type === "tcp" && typeof value.host === "string" && typeof value.port === "number") {
    return { type: "tcp", host: value.host, port: value.port };
  }
  return null;
}

function projectLock(lock: Record<string, unknown>, unknowns: string[]): LockProjection {
  const modules: LockProjection["modules"] = [];
  if (Array.isArray(lock.modules)) {
    for (const entry of lock.modules) {
      if (!isRecord(entry) || typeof entry.name !== "string") continue;
      const artifact = isRecord(entry.artifact) ? entry.artifact : null;
      const source = isRecord(entry.source) ? entry.source : null;
      modules.push({
        name: entry.name,
        version: stringOrNull(entry.version),
        apiVersion: typeof entry.apiVersion === "number" ? entry.apiVersion : null,
        artifactDigest: artifact ? stringOrNull(artifact.digest) : null,
        sourceCommit: source ? stringOrNull(source.commit) : null,
      });
    }
  }

  const policy = isRecord(lock.policy) ? lock.policy : null;
  const policyProjection: LockProjection["policy"] = {
    pack: policy ? stringOrNull(policy.pack) : null,
    mode: policy ? stringOrNull(policy.mode) : null,
    digest: policy ? stringOrNull(policy.digest) : null,
  };
  if (!policy) unknowns.push("policy block absent from lockfile");
  else if (policyProjection.digest === null) unknowns.push("policy.digest absent from lockfile");

  const evidence = isRecord(lock.evidence) ? lock.evidence : null;
  const evidenceProjection: LockProjection["evidence"] = {
    receipt: evidence ? stringOrNull(evidence.receipt) : null,
    export: evidence ? stringOrNull(evidence.export) : null,
  };
  if (!evidence) unknowns.push("evidence block absent from lockfile");

  const controlPlane = isRecord(lock.controlPlane) ? lock.controlPlane : null;
  const controlPlaneProjection: LockProjection["controlPlane"] = {
    enabled: controlPlane && typeof controlPlane.enabled === "boolean" ? controlPlane.enabled : null,
  };
  if (controlPlaneProjection.enabled === null) {
    unknowns.push("controlPlane.enabled absent from lockfile");
  }

  const services: LockProjection["services"] = [];
  if (isRecord(lock.services)) {
    for (const [name, service] of Object.entries(lock.services)) {
      services.push({
        name,
        readiness: "unknown",
        healthTarget: isRecord(service) ? healthTargetOf(service.health) : null,
      });
    }
  }
  if (services.length > 0 || isRecord(lock.services)) {
    unknowns.push("service readiness unknown: the control plane does not supervise stack services");
  }

  return {
    source: "lockfile",
    schema: STACK_LOCK_SCHEMA,
    contract: STACK_CONTRACT,
    profile: stringOrNull(lock.profile),
    createdAt: stringOrNull(lock.createdAt),
    signaturePresent: isRecord(lock.signature),
    modules,
    policy: policyProjection,
    evidence: evidenceProjection,
    controlPlane: controlPlaneProjection,
    services,
  };
}

function readLockProjection(
  lockPath: string | null | undefined,
  unknowns: string[],
): LockProjection | null {
  if (!lockPath) {
    unknowns.push("stack lockfile not configured (DIRGHA_STACK_LOCK_PATH unset)");
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockPath, "utf8")) as unknown;
  } catch {
    unknowns.push("stack lockfile unreadable");
    return null;
  }
  if (!isRecord(parsed) || parsed.schema !== STACK_LOCK_SCHEMA || parsed.stack !== STACK_CONTRACT) {
    unknowns.push("stack lockfile schema unsupported");
    return null;
  }
  return projectLock(parsed, unknowns);
}

export function registerStackHealthRoutes(router: Router, app: AppContext): void {
  router.get("/api/v1/stack/health", async (ctx: RequestContext) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");

    const database = databaseHealthy(app);
    const unknowns: string[] = [];
    const stack = readLockProjection(app.config.stackLockPath, unknowns);
    return {
      body: {
        workspaceId,
        generatedAt: ctx.now().toISOString(),
        status: stack === null ? "unknown" : database ? "ok" : "degraded",
        service: {
          name: SERVICE,
          version: VERSION,
          database: database ? "ok" : "unavailable",
        },
        receiptSchema: RECEIPT_SCHEMA,
        bundleSchema: BUNDLE_SCHEMA,
        checkpointSchema: CHECKPOINT_SCHEMA,
        stack,
        unknowns,
      },
    };
  });
}
