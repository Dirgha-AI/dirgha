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
  RELAY_MAX_SLOTS,
  RELAY_MODES,
  RELAY_PROMOTE_REASON_MAX_LENGTH,
  RELAY_TIERS,
  RelayConflictError,
  RelayValidationError,
  appendRelayEvent,
  cancelRelay,
  createRelay,
  listRelayEvents,
  listRelayLegs,
  listRelaySlots,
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
  relaySlotByIndex,
  relaySlotDto,
  type RelayArtifactResult,
  type RelayDirection,
  type RelayMode,
  type RelaySlotConfigInput,
  type RelayTier,
  type RelayTierTargets,
} from "./relay-store.ts";
import {
  RELAY_APPLY_RULE_ID,
  RELAY_APPROVAL_RULE_ID,
  RELAY_APPROVAL_TOOL,
  RELAY_START_RULE_ID,
} from "./relay-apply.ts";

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

function rawSlotCount(body: unknown): number | undefined {
  const record = bodyRecord(body);
  for (const key of ["slotCount", "laneCount", "slot_count"]) {
    if (record[key] !== undefined) {
      const value = record[key];
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw badRequest('Field "slotCount" must be an integer');
      }
      return value;
    }
  }
  for (const key of ["slots", "lanes"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
    if (Array.isArray(value)) return value.length;
  }
  return undefined;
}

function readMode(body: unknown): RelayMode {
  const record = bodyRecord(body);
  if (record.mode === undefined) {
    const hinted = rawSlotCount(body);
    return hinted !== undefined && hinted > 1 ? "swarm" : "single";
  }
  if (typeof record.mode !== "string" || !(RELAY_MODES as readonly string[]).includes(record.mode)) {
    throw badRequest(`Field "mode" must be one of ${RELAY_MODES.join(", ")}`);
  }
  return record.mode as RelayMode;
}

function readSlotCount(body: unknown, mode: RelayMode): number {
  if (mode !== "swarm") return 1;
  const value = rawSlotCount(body);
  if (value === undefined) return 3;
  if (value < 2 || value > RELAY_MAX_SLOTS) {
    throw badRequest(`Field "slotCount" must be an integer between 2 and ${RELAY_MAX_SLOTS}`);
  }
  return value;
}

function readMaxConcurrentLegs(body: unknown, slotCount: number, mode: RelayMode): number {
  const record = bodyRecord(body);
  if (mode !== "swarm") return 1;
  const value = record.maxConcurrentLegs ?? record.max_concurrent_legs;
  if (value === undefined) return slotCount;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > slotCount) {
    throw badRequest(`Field "maxConcurrentLegs" must be an integer between 1 and ${slotCount}`);
  }
  return value;
}

function readRequireStartApproval(body: unknown): boolean {
  const record = bodyRecord(body);
  for (const key of ["requireStartApproval", "startApproval", "approvalRequired", "requireApproval"]) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw badRequest(`Field "${key}" must be a boolean`);
    return value;
  }
  return false;
}

function readTierTargets(body: unknown): Partial<RelayTierTargets> | undefined {
  const record = bodyRecord(body);
  const raw = record.tierTargets ?? record.targets;
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw badRequest('Field "tierTargets" must be an object');
  const out: Partial<RelayTierTargets> = {};
  for (const tier of RELAY_TIERS) {
    const value = raw[tier];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
      throw badRequest(`Field "tierTargets.${tier}" must be a finite number or null`);
    }
    out[tier] = value as number | null;
  }
  return out;
}

function readSlotConfigs(body: unknown, slotCount: number, mode: RelayMode): RelaySlotConfigInput[] | undefined {
  if (mode !== "swarm") return undefined;
  const record = bodyRecord(body);
  const raw = Array.isArray(record.slots) ? record.slots : Array.isArray(record.lanes) ? record.lanes : undefined;
  if (!raw) return undefined;
  if (raw.length > slotCount) {
    throw badRequest(`Field "slots" may contain at most ${slotCount} entries`);
  }
  const configs: RelaySlotConfigInput[] = [];
  for (const item of raw) {
    if (!isRecord(item)) throw badRequest('Field "slots" entries must be objects');
    const config: RelaySlotConfigInput = {};
    if (item.tier !== undefined) {
      if (typeof item.tier !== "string" || !(RELAY_TIERS as readonly string[]).includes(item.tier)) {
        throw badRequest(`Field "slots[].tier" must be one of ${RELAY_TIERS.join(", ")}`);
      }
      config.tier = item.tier as RelayTier;
    }
    if (item.direction !== undefined) {
      if (typeof item.direction !== "string" || !(RELAY_DIRECTIONS as readonly string[]).includes(item.direction)) {
        throw badRequest(`Field "slots[].direction" must be one of ${RELAY_DIRECTIONS.join(", ")}`);
      }
      config.direction = item.direction as RelayDirection;
    }
    if (item.targetScore !== undefined) {
      if (item.targetScore !== null && (typeof item.targetScore !== "number" || !Number.isFinite(item.targetScore))) {
        throw badRequest('Field "slots[].targetScore" must be a finite number or null');
      }
      config.targetScore = item.targetScore as number | null;
    }
    configs.push(config);
  }
  return configs;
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
    const mode = readMode(ctx.body);
    const slotCount = readSlotCount(ctx.body, mode);
    const maxConcurrentLegs = readMaxConcurrentLegs(ctx.body, slotCount, mode);
    const requireStartApproval = readRequireStartApproval(ctx.body);
    const tierTargets = readTierTargets(ctx.body);
    const slotConfigs = readSlotConfigs(ctx.body, slotCount, mode);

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

    const now = ctx.now();
    const nowIso = now.toISOString();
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
        mode,
        slotCount,
        maxConcurrentLegs,
        requireStartApproval,
        ...(tierTargets ? { tierTargets } : {}),
        ...(slotConfigs ? { slotConfigs } : {}),
      }, ctx.config),
    );

    let approval: Record<string, unknown> | null = null;
    if (requireStartApproval) {
      const approvalInput = { relayId: created.relay.id };
      const hostDigest = sha256Hex(canonicalizeJcs(approvalInput));
      const row = createApproval(
        ctx.repo,
        ctx.config,
        {
          workspaceId,
          tool: RELAY_APPROVAL_TOOL,
          action: "start",
          target: created.relay.id,
          input: approvalInput,
          hostDigest,
          ruleId: RELAY_START_RULE_ID,
          requestedBy: identity.userId,
        },
        now,
      );
      const approvalDto = toApprovalDto(row, now);
      publishApprovalEvent(ctx, "approval.requested", workspaceId, approvalDto);
      appendRelayEvent(
        ctx.repo,
        created.relay.id,
        workspaceId,
        "relay_start_requested",
        { approvalId: row.id, actor: identity.userId, mode, slotCount },
        nowIso,
      );
      approval = { ...approvalDto, id: row.id };
    }

    const slots = listRelaySlots(ctx.repo, workspaceId, created.relay.id).map(relaySlotDto);
    return {
      status: 201,
      body: {
        relay: relayDto(created.relay),
        leg: created.leg ? relayLegDto(created.leg) : null,
        slots,
        lanes: slots,
        ...(approval ? { approvalId: approval.id, approval } : {}),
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
    const slots = listRelaySlots(ctx.repo, workspaceId, relay.id).map(relaySlotDto);
    return { body: { relay: relayDto(relay), legs, events, slots, lanes: slots } };
  });

  // ── lanes (slots) list / inspect ──────────────────────────────────────────
  router.get(`${BASE}/:id/lanes`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const relay = relayById(ctx.repo, workspaceId, ctx.params.id as string);
    if (!relay) throw notFound("Relay not found");
    const lanes = listRelaySlots(ctx.repo, workspaceId, relay.id).map(relaySlotDto);
    return { body: { lanes, slots: lanes, count: lanes.length } };
  });

  router.get(`${BASE}/:id/slots`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const relay = relayById(ctx.repo, workspaceId, ctx.params.id as string);
    if (!relay) throw notFound("Relay not found");
    const lanes = listRelaySlots(ctx.repo, workspaceId, relay.id).map(relaySlotDto);
    return { body: { lanes, slots: lanes, count: lanes.length } };
  });

  router.get(`${BASE}/:id/lanes/:slotIndex`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const relay = relayById(ctx.repo, workspaceId, ctx.params.id as string);
    if (!relay) throw notFound("Relay not found");
    const raw = ctx.params.slotIndex as string;
    if (!/^\d+$/.test(raw)) throw badRequest('Field "slotIndex" must be a non-negative integer');
    const slotIndex = Number(raw);
    const slot = relaySlotByIndex(ctx.repo, workspaceId, relay.id, slotIndex);
    if (!slot) throw notFound("Lane not found");
    const legs = listRelayLegs(ctx.repo, workspaceId, relay.id)
      .filter((leg) => leg.slotIndex === slotIndex)
      .map(relayLegDto);
    return { body: { lane: relaySlotDto(slot), legs, count: legs.length } };
  });

  router.get(`${BASE}/:id/events`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const relay = relayById(ctx.repo, workspaceId, ctx.params.id as string);
    if (!relay) throw notFound("Relay not found");
    const events = listRelayEvents(ctx.repo, workspaceId, relay.id).map(relayEventDto);
    return { body: { events, count: events.length } };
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

  // ── apply best artifact: opens a pending `avatar.relay` approval ──────────
  router.post(`${BASE}/:id/apply`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const relay = relayById(ctx.repo, workspaceId, ctx.params.id as string);
    if (!relay) throw notFound("Relay not found");
    const body = bodyRecord(ctx.body);

    let computerId: string | undefined;
    if (body.computerId !== undefined && body.computerId !== null) {
      if (typeof body.computerId !== "string" || body.computerId.trim().length === 0) {
        throw badRequest('Field "computerId" must reference a computer in this workspace');
      }
      computerId = body.computerId.trim();
      const computer = ctx.repo.db
        .prepare("SELECT * FROM avatar_computers WHERE id = ? AND workspace_id = ?")
        .get(computerId, workspaceId) as Record<string, unknown> | undefined;
      if (!computer) throw badRequest('Field "computerId" must reference a computer in this workspace');
      if (relay.avatarId && computer.avatar_id !== relay.avatarId) {
        throw badRequest('Field "computerId" must reference a computer in this workspace');
      }
      const kind = typeof computer.kind === "string" ? computer.kind : "";
      const root = typeof computer.root_path === "string" ? computer.root_path.trim() : "";
      if ((kind !== "local" && kind !== "worktree") || root.length === 0) {
        throw badRequest("Selected computer cannot receive an applied artifact");
      }
    }

    let rootPath: string | undefined;
    if (body.rootPath !== undefined && body.rootPath !== null) {
      if (typeof body.rootPath !== "string" || body.rootPath.trim().length === 0 || body.rootPath.trim().length > 1000) {
        throw badRequest('Field "rootPath" must be a non-empty path of at most 1000 characters');
      }
      rootPath = body.rootPath.trim();
    }
    if (!computerId && !rootPath) {
      throw badRequest('Field "computerId" or "rootPath" is required');
    }

    const rawOutputPath = body.outputPath ?? body.path;
    let outputPath = relay.artifactPath;
    if (rawOutputPath !== undefined && rawOutputPath !== null) {
      if (typeof rawOutputPath !== "string" || rawOutputPath.trim().length === 0) {
        throw badRequest('Field "outputPath" must be a safe relative path');
      }
      const trimmed = rawOutputPath.trim();
      if (trimmed.length > MAX_ARTIFACT_PATH_LENGTH || !isValidArtifactPath(trimmed)) {
        throw badRequest('Field "outputPath" must be a safe relative path');
      }
      outputPath = trimmed;
    }

    if (relay.status === "cancelled" || relay.status === "awaiting_approval") {
      throw conflict("Relay cannot be applied in its current state");
    }
    if (relay.bestArtifact === null) throw conflict("Relay has no best artifact to apply");

    const approvalInput: Record<string, unknown> = { relayId: relay.id, outputPath };
    if (computerId) approvalInput.computerId = computerId;
    if (rootPath) approvalInput.rootPath = rootPath;
    const hostDigest = sha256Hex(canonicalizeJcs(approvalInput));
    const now = ctx.now();
    const row = createApproval(
      ctx.repo,
      ctx.config,
      {
        workspaceId,
        tool: RELAY_APPROVAL_TOOL,
        action: "apply",
        target: relay.id,
        input: approvalInput,
        hostDigest,
        ruleId: RELAY_APPLY_RULE_ID,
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
