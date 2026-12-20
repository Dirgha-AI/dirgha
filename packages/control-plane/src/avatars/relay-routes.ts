/**
 * Avatar relay routes (Wave 3, P0 single-slot relay).
 *
 * Reads need `viewer`; mutations need `approver` plus CSRF for cookie callers
 * (bearer runner tokens are exempt from CSRF by the shared guard). Every route
 * is workspace-scoped: another workspace's relay or run is a 404.
 *
 * The evaluator command/arguments never leave the control plane through the
 * leg brief endpoint. Submitting an artifact runs the evaluator host-side in a
 * throwaway directory and only numeric scores/hashes enter events.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import { ApiError, badRequest, conflict, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { canonicalizeJcs, newId, sha256Hex } from "../lib/crypto.ts";
import {
  AutomationRunNotFoundError,
  LeaseConflictError,
  automationRunByIdInWorkspace,
} from "../automations/store.ts";
import { createApproval, publishApprovalEvent, toApprovalDto } from "../approvals/service.ts";
import { avatarById } from "./store.ts";
import {
  ARTIFACT_MAX_BYTES,
  isValidArtifactPath,
  runEvaluator,
  type RelayEvaluatorResult,
} from "./relay-evaluator.ts";
import {
  RELAY_BUDGET_MAX_CENTS,
  RELAY_DIRECTIONS,
  RELAY_MAX_LEGS_LIMIT,
  RELAY_PROMOTE_REASON_MAX_LENGTH,
  RelayConflictError,
  RelayValidationError,
  cancelRelay,
  createRelay,
  listRelayEvents,
  listRelayLegs,
  listRelays,
  promoteRelayLeg,
  recordRelayArtifact,
  redactArtifactContent,
  relayArtifactPrecheck,
  relayById,
  relayDto,
  relayEventDto,
  relayLegContextForRun,
  relayLegDto,
  type RelayArtifactResult,
  type RelayDirection,
} from "./relay-store.ts";
import { RELAY_APPROVAL_RULE_ID, RELAY_APPROVAL_TOOL } from "./relay-apply.ts";

const BASE = "/api/v1/workspaces/:wid/avatar-relays";
const MAX_NAME_LENGTH = 200;
const MAX_GOAL_LENGTH = 8000;
const MAX_COMMAND_LENGTH = 1000;
const MAX_EVALUATOR_ARGS = 64;
const MAX_EVALUATOR_ARG_LENGTH = 2000;
const MAX_ARTIFACT_PATH_LENGTH = 200;

function bodyRecord(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

function readDirection(value: unknown): RelayDirection {
  if (value === undefined) return "minimize";
  if (typeof value !== "string" || !(RELAY_DIRECTIONS as readonly string[]).includes(value)) {
    throw badRequest(`Field "direction" must be one of ${RELAY_DIRECTIONS.join(", ")}`);
  }
  return value as RelayDirection;
}

function readEvaluatorArgs(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw badRequest('Field "evaluatorArgs" must be an array of strings');
  if (value.length > MAX_EVALUATOR_ARGS) {
    throw badRequest(`Field "evaluatorArgs" may contain at most ${MAX_EVALUATOR_ARGS} entries`);
  }
  const args: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw badRequest('Field "evaluatorArgs" must be an array of strings');
    if (item.length > MAX_EVALUATOR_ARG_LENGTH) {
      throw badRequest(`Field "evaluatorArgs" entries exceed ${MAX_EVALUATOR_ARG_LENGTH} characters`);
    }
    args.push(item);
  }
  return args;
}

function readArtifactPath(value: unknown): string {
  if (value === undefined) return "artifact.txt";
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest('Field "artifactPath" must be a non-empty string');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_ARTIFACT_PATH_LENGTH || !isValidArtifactPath(trimmed)) {
    throw badRequest('Field "artifactPath" must be a safe relative path');
  }
  return trimmed;
}

function readSeedArtifact(body: unknown): string {
  const record = bodyRecord(body);
  const value = record.seedArtifact;
  if (typeof value !== "string" || value.length === 0) {
    throw badRequest('Field "seedArtifact" is required');
  }
  if (Buffer.byteLength(value, "utf8") > ARTIFACT_MAX_BYTES) {
    throw badRequest(`Field "seedArtifact" exceeds ${ARTIFACT_MAX_BYTES} bytes`);
  }
  return value;
}

function readOptionalFiniteNumber(body: unknown, field: string): number | null {
  const record = bodyRecord(body);
  const value = record[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`Field "${field}" must be a finite number`);
  }
  return value;
}

function readNonNegativeInt(body: unknown, field: string, fallback: number): number {
  const record = bodyRecord(body);
  const value = record[field];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > RELAY_BUDGET_MAX_CENTS) {
    throw badRequest(`Field "${field}" must be an integer between 0 and ${RELAY_BUDGET_MAX_CENTS}`);
  }
  return value;
}

function readMaxLegs(body: unknown): number {
  const record = bodyRecord(body);
  const value = record.maxLegs;
  if (value === undefined) return 6;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > RELAY_MAX_LEGS_LIMIT) {
    throw badRequest(`Field "maxLegs" must be an integer between 1 and ${RELAY_MAX_LEGS_LIMIT}`);
  }
  return value;
}

function mapRelayError(error: unknown): never {
  if (error instanceof AutomationRunNotFoundError) throw notFound("Automation run not found");
  if (error instanceof LeaseConflictError) throw new ApiError(409, "lease_conflict", error.message);
  if (error instanceof RelayConflictError) throw conflict(error.message);
  if (error instanceof RelayValidationError) throw badRequest(error.message);
  throw error;
}

function relaySync<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    mapRelayError(error);
  }
}

export function registerAvatarRelayRoutes(router: Router, _ctx: AppContext): void {
  // ── list ──────────────────────────────────────────────────────────────────
  router.get(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const relays = listRelays(ctx.repo, workspaceId).map(relayDto);
    return { body: { relays, count: relays.length } };
  });

  // ── create ────────────────────────────────────────────────────────────────
  router.post(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = bodyRecord(ctx.body);

    const name = requireString(ctx.body, "name", { maxLength: MAX_NAME_LENGTH });
    const goalPrompt = requireString(ctx.body, "goalPrompt", { maxLength: MAX_GOAL_LENGTH });
    const direction = readDirection(body.direction);
    const evaluatorCmd = requireString(ctx.body, "evaluatorCmd", { maxLength: MAX_COMMAND_LENGTH });
    const evaluatorArgs = readEvaluatorArgs(body.evaluatorArgs);
    const artifactPath = readArtifactPath(body.artifactPath);
    const seedArtifact = redactArtifactContent(readSeedArtifact(ctx.body));
    const targetScore = readOptionalFiniteNumber(ctx.body, "targetScore");
    const budgetCents = readNonNegativeInt(ctx.body, "budgetCents", 0);
    const legBudgetCents = readNonNegativeInt(ctx.body, "legBudgetCents", 0);
    const maxLegs = readMaxLegs(ctx.body);

    let avatarId: string | null = null;
    if (body.avatarId !== undefined && body.avatarId !== null) {
      if (typeof body.avatarId !== "string" || body.avatarId.trim().length === 0) {
        throw badRequest('Field "avatarId" must reference an Avatar in this workspace');
      }
      const candidate = body.avatarId.trim();
      if (!avatarById(ctx.repo, workspaceId, candidate)) {
        throw badRequest('Field "avatarId" must reference an Avatar in this workspace');
      }
      avatarId = candidate;
    }

    const seedEvaluation: RelayEvaluatorResult = await runEvaluator(
      { command: evaluatorCmd, args: evaluatorArgs, artifactPath },
      { candidate: seedArtifact },
    );
    if (!seedEvaluation.ok || typeof seedEvaluation.score !== "number") {
      throw badRequest(
        `Seed artifact failed host evaluation: ${seedEvaluation.error ?? "evaluator_error"}`,
      );
    }

    const nowIso = ctx.now().toISOString();
    const created = relaySync(() =>
      createRelay(ctx.repo, {
        id: newId("rly"),
        workspaceId,
        avatarId,
        name,
        goalPrompt,
        direction,
        evaluatorCmd,
        evaluatorArgs,
        artifactPath,
        targetScore,
        budgetCents,
        legBudgetCents,
        maxLegs,
        seedArtifact,
        seedScore: seedEvaluation.score as number,
        createdBy: identity.userId,
        nowIso,
      }, ctx.config),
    );
    return {
      status: 201,
      body: {
        relay: relayDto(created.relay),
        leg: created.leg ? relayLegDto(created.leg) : null,
      },
    };
  });

  // ── inspect ───────────────────────────────────────────────────────────────
  router.get(`${BASE}/:id`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const relay = relayById(ctx.repo, workspaceId, ctx.params.id as string);
    if (!relay) throw notFound("Relay not found");
    const legs = listRelayLegs(ctx.repo, workspaceId, relay.id).map(relayLegDto);
    const events = listRelayEvents(ctx.repo, workspaceId, relay.id).map(relayEventDto);
    return { body: { relay: relayDto(relay), legs, events } };
  });

  // ── cancel ────────────────────────────────────────────────────────────────
  router.post(`${BASE}/:id/cancel`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const result = relaySync(() =>
      cancelRelay(
        ctx.repo,
        workspaceId,
        ctx.params.id as string,
        identity.userId,
        ctx.now().toISOString(),
        ctx.config,
      ),
    );
    if (!result) throw notFound("Relay not found");
    return {
      body: {
        relay: relayDto(result.relay),
        cancelledLegIds: result.cancelledLegIds,
      },
    };
  });

  // ── promote a scored runner-up leg as the new best (P1 slice) ─────────────
  router.post(`${BASE}/:id/promote`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = bodyRecord(ctx.body);
    const legId = requireString(ctx.body, "legId", { maxLength: 200 });
    let reason: string | null = null;
    if (body.reason !== undefined && body.reason !== null) {
      if (typeof body.reason !== "string") throw badRequest('Field "reason" must be a string');
      const trimmed = body.reason.trim();
      if (trimmed.length > RELAY_PROMOTE_REASON_MAX_LENGTH) {
        throw badRequest(`Field "reason" exceeds ${RELAY_PROMOTE_REASON_MAX_LENGTH} characters`);
      }
      reason = trimmed.length > 0 ? trimmed : null;
    }
    const result = relaySync(() =>
      promoteRelayLeg(
        ctx.repo,
        workspaceId,
        ctx.params.id as string,
        legId,
        reason,
        ctx.now().toISOString(),
      ),
    );
    if (!result) throw notFound("Relay not found");
    return {
      body: {
        relay: relayDto(result.relay),
        promotedLegId: result.promotedLegId,
      },
    };
  });

  // ── raise budget: opens a pending `avatar.relay` approval, never mutates ──
  router.post(`${BASE}/:id/raise-budget`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const relay = relayById(ctx.repo, workspaceId, ctx.params.id as string);
    if (!relay) throw notFound("Relay not found");

    const body = bodyRecord(ctx.body);
    const additionalCents = body.additionalCents;
    if (
      typeof additionalCents !== "number" ||
      !Number.isInteger(additionalCents) ||
      additionalCents <= 0
    ) {
      throw badRequest('Field "additionalCents" must be a positive integer');
    }
    if (relay.status !== "parked") {
      throw conflict("Only a parked relay can raise its budget");
    }
    if (relay.budgetCents + additionalCents > RELAY_BUDGET_MAX_CENTS) {
      throw badRequest(`Field "additionalCents" exceeds the relay budget cap of ${RELAY_BUDGET_MAX_CENTS}`);
    }

    const approvalInput = { relayId: relay.id, additionalCents };
    const hostDigest = sha256Hex(canonicalizeJcs(approvalInput));
    const now = ctx.now();
    const row = createApproval(
      ctx.repo,
      ctx.config,
      {
        workspaceId,
        tool: RELAY_APPROVAL_TOOL,
        action: "raise_budget",
        target: relay.id,
        input: approvalInput,
        hostDigest,
        ruleId: RELAY_APPROVAL_RULE_ID,
        requestedBy: identity.userId,
      },
      now,
    );
    const approval = toApprovalDto(row, now);
    publishApprovalEvent(ctx, "approval.requested", workspaceId, approval);
    return {
      status: 202,
      body: { status: "pending_approval", approvalId: row.id, approval },
    };
  });

  // ── runner leg brief (viewer; the runner always holds an approver token) ──
  router.get("/api/v1/workspaces/:wid/automation-runs/:rid/relay-leg", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, ctx.params.rid as string);
    if (!run) throw notFound("Automation run not found");
    const leg = relayLegContextForRun(ctx.repo, workspaceId, run);
    return { body: { leg } };
  });

  // ── artifact submission (approver + CSRF/bearer; evaluated host-side) ─────
  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/relay-artifact", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const record = bodyRecord(ctx.body);
    const leaseToken = requireString(ctx.body, "leaseToken", { maxLength: 512 });
    if (typeof record.content !== "string") throw badRequest('Field "content" is required');
    const candidate = redactArtifactContent(record.content);
    if (Buffer.byteLength(candidate, "utf8") > ARTIFACT_MAX_BYTES) {
      throw badRequest(`Field "content" exceeds ${ARTIFACT_MAX_BYTES} bytes`);
    }

    const runId = ctx.params.rid as string;
    const pre = relaySync(() =>
      relayArtifactPrecheck(ctx.repo, workspaceId, runId, leaseToken, ctx.now().toISOString()),
    );
    const evaluation = await runEvaluator(
      {
        command: pre.relay.evaluatorCmd,
        args: pre.relay.evaluatorArgs,
        artifactPath: pre.relay.artifactPath,
      },
      { candidate },
    );
    const outcome: RelayArtifactResult = relaySync(() =>
      recordRelayArtifact(
        ctx.repo,
        workspaceId,
        runId,
        leaseToken,
        candidate,
        evaluation,
        ctx.now().toISOString(),
        ctx.config,
      ),
    );
    return { body: outcome };
  });
}
