/**
 * Avatar routes (Wave 1 core slice).
 *
 * First-class Avatars: listed (seeded with the three Dirgha-native defaults on
 * first read), created, inspected, edited, paused/archived and deleted, with
 * every instruction change recorded in `avatar_instruction_versions`.
 *
 * All routes live under `/api/v1/workspaces/:wid`; reads need `viewer`, writes
 * need `approver` plus CSRF (cookie sessions). Unknown ids and ids belonging to
 * another workspace both answer 404.
 */

import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import { ApiError, badRequest, conflict, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { canonicalizeJcs, newId, sha256Hex } from "../lib/crypto.ts";
import { createApproval, publishApprovalEvent, toApprovalDto } from "../approvals/service.ts";
import {
  AVATAR_BUDGET_APPROVAL_RULE_ID,
  AVATAR_BUDGET_APPROVAL_TOOL,
} from "../spend/apply.ts";
import {
  recordAvatarUsageWithSpend,
  scopeForAvatar,
  syncScopeEnvelopeCaps,
} from "../spend/service.ts";
import {
  AVATAR_STATUSES,
  MEMORY_SCOPES,
  THINKING_LEVELS,
  avatarById,
  avatarDto,
  createAvatar,
  deleteAvatar,
  ensureDefaultAvatars,
  listAvatarVersions,
  listAvatars,
  recordAvatarUsage,
  updateAvatar,
  versionDto,
  type AvatarPatch,
  type AvatarStatus,
  type MemoryScope,
  type ThinkingLevel,
} from "./store.ts";
import {
  buildAvatarFromTemplate,
  listAvatarTemplates,
  type AvatarTemplateOverrides,
} from "./templates.ts";
import { validateRoleModels, type RoleModelMap } from "./role-models.ts";
import {
  COST_LEDGER_ROLES,
  COST_PRICING_STATUSES,
  costLedgerDto,
  insertCostLedgerStep,
  listCostLedgerRows,
  summarizeCostLedgerRows,
  type CostLedgerRole,
  type CostPricingStatus,
} from "./cost-ledger.ts";
import { automationRunByIdInWorkspace } from "../automations/store.ts";

const MAX_NAME_LENGTH = 120;
const MAX_ROLE_LENGTH = 80;
const MAX_INSTRUCTIONS_LENGTH = 20_000;
const MAX_MODEL_LENGTH = 200;
const MAX_AVATAR_COLOR_LENGTH = 64;
const MAX_POLICY_PROFILE_LENGTH = 80;
const MAX_TEMPLATE_ID_LENGTH = 120;
const MAX_CHANGE_NOTE_LENGTH = 500;
const MAX_CAPABILITIES = 32;
const MAX_BUDGET_CENTS = 100_000_000;

function bodyRecord(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

function readName(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest('Field "name" is required');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_NAME_LENGTH) {
    throw badRequest(`Field "name" exceeds ${MAX_NAME_LENGTH} characters`);
  }
  return trimmed;
}

function readRole(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest('Field "role" is required');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_ROLE_LENGTH) {
    throw badRequest(`Field "role" exceeds ${MAX_ROLE_LENGTH} characters`);
  }
  return trimmed;
}

function readInstructions(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest('Field "instructions" is required');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_INSTRUCTIONS_LENGTH) {
    throw badRequest(`Field "instructions" exceeds ${MAX_INSTRUCTIONS_LENGTH} characters`);
  }
  return trimmed;
}

function readModel(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest('Field "model" is required');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_MODEL_LENGTH) {
    throw badRequest(`Field "model" exceeds ${MAX_MODEL_LENGTH} characters`);
  }
  return trimmed;
}

function readRoleModels(value: unknown): RoleModelMap {
  const result = validateRoleModels(value);
  if (!result.ok) throw badRequest(result.errors.join("; "));
  return result.roleModels;
}

function readThinkingLevel(value: unknown, fallback?: ThinkingLevel): ThinkingLevel {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw badRequest(`Field "thinkingLevel" must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  if (typeof value !== "string" || !(THINKING_LEVELS as readonly string[]).includes(value)) {
    throw badRequest(`Field "thinkingLevel" must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  return value as ThinkingLevel;
}

function readStatus(value: unknown): AvatarStatus {
  if (typeof value !== "string" || !(AVATAR_STATUSES as readonly string[]).includes(value)) {
    throw badRequest(`Field "status" must be one of ${AVATAR_STATUSES.join(", ")}`);
  }
  return value as AvatarStatus;
}

function readMemoryScope(value: unknown, fallback?: MemoryScope): MemoryScope {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw badRequest(`Field "memoryScope" must be one of ${MEMORY_SCOPES.join(", ")}`);
  }
  if (typeof value !== "string" || !(MEMORY_SCOPES as readonly string[]).includes(value)) {
    throw badRequest(`Field "memoryScope" must be one of ${MEMORY_SCOPES.join(", ")}`);
  }
  return value as MemoryScope;
}

function readBoundedString(value: unknown, field: string, maxLength: number, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`Field "${field}" must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw badRequest(`Field "${field}" exceeds ${maxLength} characters`);
  }
  return trimmed;
}

function readBudgetCents(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_BUDGET_CENTS
  ) {
    throw badRequest(`Field "budgetCents" must be an integer between 0 and ${MAX_BUDGET_CENTS}`);
  }
  return value;
}

function readCapabilities(value: unknown, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value)) {
    throw badRequest('Field "capabilities" must be an array of strings');
  }
  if (value.length > MAX_CAPABILITIES) {
    throw badRequest(`Field "capabilities" may contain at most ${MAX_CAPABILITIES} entries`);
  }
  if (!value.every((item) => typeof item === "string")) {
    throw badRequest('Field "capabilities" must be an array of strings');
  }
  return value as string[];
}

function readTemplateId(value: unknown): string | null {
  // Absent `templateId` (undefined) takes the explicit-create path. Any other
  // value must be a non-empty string: null, numbers, and empty/blank strings
  // are rejected with 400 rather than silently falling back, so a typo cannot
  // skip template validation.
  if (value === undefined) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest('Field "templateId" must be a non-empty string');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_TEMPLATE_ID_LENGTH) {
    throw badRequest(`Field "templateId" exceeds ${MAX_TEMPLATE_ID_LENGTH} characters`);
  }
  return trimmed;
}

function readUsageCents(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_BUDGET_CENTS) {
    throw badRequest(`Field "cents" must be an integer between 1 and ${MAX_BUDGET_CENTS}`);
  }
  return value;
}

function readUsageNote(value: unknown): void {
  // `note` is accepted for contract stability but not persisted: usage
  // accounting lives on the avatar row (spent_cents, last_active_at) with no
  // schema change, so there is nowhere to store the note.
  if (value === undefined) return;
  if (typeof value !== "string") {
    throw badRequest('Field "note" must be a string');
  }
  if (value.length > MAX_CHANGE_NOTE_LENGTH) {
    throw badRequest(`Field "note" exceeds ${MAX_CHANGE_NOTE_LENGTH} characters`);
  }
}

function readUsageIdempotencyKey(ctx: { body: unknown; req: { headers: Record<string, string | string[] | undefined> } }): string {
  const body = bodyRecord(ctx.body);
  const header = ctx.req.headers["idempotency-key"];
  const headerValue = Array.isArray(header) ? header[0] : header;
  const raw = body.idempotencyKey !== undefined ? body.idempotencyKey : headerValue;
  if (raw === undefined) return `usage_${newId("idem")}`;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw badRequest('Field "idempotencyKey" must be a non-empty string');
  }
  const trimmed = raw.trim();
  if (trimmed.length > 200) {
    throw badRequest('Field "idempotencyKey" exceeds 200 characters');
  }
  return trimmed;
}

function readDryRun(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw badRequest('Field "dryRun" must be a boolean');
  }
  return value;
}

function readUsageNoteText(value: unknown): string | null {
  readUsageNote(value);
  return typeof value === "string" ? value : null;
}

function readChangeNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw badRequest('Field "changeNote" must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_CHANGE_NOTE_LENGTH) {
    throw badRequest(`Field "changeNote" exceeds ${MAX_CHANGE_NOTE_LENGTH} characters`);
  }
  return trimmed;
}

export function registerAvatarRoutes(router: Router, ctx: AppContext): void {
  // ── built-in templates (read-only catalogue) ──────────────────────────────
  router.get("/api/v1/workspaces/:wid/avatar-templates", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    return { body: { templates: listAvatarTemplates() } };
  });

  // ── list (seeds defaults on first read) ───────────────────────────────────
  router.get("/api/v1/workspaces/:wid/avatars", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const avatars = ensureDefaultAvatars(ctx.repo, workspaceId, ctx.now().toISOString()).map(avatarDto);
    return { body: { avatars, count: avatars.length } };
  });

  // ── create ────────────────────────────────────────────────────────────────
  router.post("/api/v1/workspaces/:wid/avatars", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = bodyRecord(ctx.body);
    const templateId = readTemplateId(body.templateId);
    const nowIso = ctx.now().toISOString();

    if (templateId !== null) {
      // Template creation: validate + fill defaults through the pure builder,
      // then persist with the same transaction as explicit creation.
      const overrides: AvatarTemplateOverrides = {
        name: body.name as string | undefined,
        model: body.model as string,
        thinkingLevel: body.thinkingLevel as AvatarTemplateOverrides["thinkingLevel"],
        avatarColor: body.avatarColor as AvatarTemplateOverrides["avatarColor"],
        budgetCents: body.budgetCents as number | undefined,
        capabilities: body.capabilities as string[] | undefined,
        instructions: body.instructions as string | undefined,
        policyProfile: body.policyProfile as string | undefined,
        memoryScope: body.memoryScope as AvatarTemplateOverrides["memoryScope"],
      };
      const built = buildAvatarFromTemplate(templateId, overrides);
      if (!built.ok) {
        throw badRequest(built.errors.join("; "));
      }
      const fields = built.avatar;
      const row = createAvatar(ctx.repo, {
        id: newId("avt"),
        workspaceId,
        name: fields.name,
        role: fields.role,
        instructions: fields.instructions,
        model: fields.model,
        roleModels: readRoleModels(body.roleModels),
        thinkingLevel: fields.thinkingLevel,
        status: "idle",
        avatarColor: fields.avatarColor,
        policyProfile: fields.policyProfile,
        memoryScope: fields.memoryScope,
        budgetCents: fields.budgetCents,
        spentCents: 0,
        capabilities: fields.capabilities,
        templateId: fields.templateId,
        createdBy: identity.userId,
        createdAt: nowIso,
      });
      return { status: 201, body: { avatar: avatarDto(row) } };
    }

    const name = readName(body.name);
    const role = readRole(body.role);
    // `instructions` is the canonical field; `systemPrompt` is accepted as an
    // alias on create so legacy agent-shaped payloads keep working.
    const rawInstructions = body.instructions !== undefined ? body.instructions : body.systemPrompt;
    const instructions = readInstructions(rawInstructions);
    const model = readModel(body.model);
    const roleModels = readRoleModels(body.roleModels);
    const thinkingLevel = readThinkingLevel(body.thinkingLevel, "medium");
    const avatarColor = readBoundedString(body.avatarColor, "avatarColor", MAX_AVATAR_COLOR_LENGTH, "terracotta");
    const policyProfile = readBoundedString(body.policyProfile, "policyProfile", MAX_POLICY_PROFILE_LENGTH, "standard");
    const memoryScope = readMemoryScope(body.memoryScope, "workspace");
    const budgetCents = readBudgetCents(body.budgetCents, 0);
    const capabilities = readCapabilities(body.capabilities, []);
    const row = createAvatar(ctx.repo, {
      id: newId("avt"),
      workspaceId,
      name,
      role,
      instructions,
      model,
      roleModels,
      thinkingLevel,
      status: "idle",
      avatarColor,
      policyProfile,
      memoryScope,
      budgetCents,
      spentCents: 0,
      capabilities,
      templateId: null,
      createdBy: identity.userId,
      createdAt: nowIso,
    });
    return { status: 201, body: { avatar: avatarDto(row) } };
  });

  // ── inspect ───────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/avatars/:aid", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const avatar = avatarById(ctx.repo, workspaceId, ctx.params.aid as string);
    if (!avatar) throw notFound("Avatar not found");
    const versions = listAvatarVersions(ctx.repo, workspaceId, avatar.id).map(versionDto);
    return { body: { avatar: avatarDto(avatar), versions } };
  });

  // ── instruction history ───────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/avatars/:aid/versions", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const avatar = avatarById(ctx.repo, workspaceId, ctx.params.aid as string);
    if (!avatar) throw notFound("Avatar not found");
    const versions = listAvatarVersions(ctx.repo, workspaceId, avatar.id).map(versionDto);
    return { body: { versions } };
  });

  // ── edit ──────────────────────────────────────────────────────────────────
  router.patch("/api/v1/workspaces/:wid/avatars/:aid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    const existing = avatarById(ctx.repo, workspaceId, avatarId);
    if (!existing) throw notFound("Avatar not found");
    const body = bodyRecord(ctx.body);
    const nowIso = ctx.now().toISOString();
    const patch: AvatarPatch = { updatedAt: nowIso, changedBy: identity.userId };
    if (body.name !== undefined) patch.name = readName(body.name);
    if (body.role !== undefined) patch.role = readRole(body.role);
    if (body.model !== undefined) patch.model = readModel(body.model);
    if (body.roleModels !== undefined) patch.roleModels = readRoleModels(body.roleModels);
    if (body.thinkingLevel !== undefined) patch.thinkingLevel = readThinkingLevel(body.thinkingLevel);
    if (body.status !== undefined) patch.status = readStatus(body.status);
    if (body.avatarColor !== undefined) {
      patch.avatarColor = readBoundedString(body.avatarColor, "avatarColor", MAX_AVATAR_COLOR_LENGTH, existing.avatarColor);
    }
    if (body.policyProfile !== undefined) {
      patch.policyProfile = readBoundedString(
        body.policyProfile,
        "policyProfile",
        MAX_POLICY_PROFILE_LENGTH,
        existing.policyProfile,
      );
    }
    if (body.memoryScope !== undefined) patch.memoryScope = readMemoryScope(body.memoryScope);
    if (body.budgetCents !== undefined) {
      const nextBudget = readBudgetCents(body.budgetCents, existing.budgetCents);
      if (existing.budgetCents > 0 && nextBudget > existing.budgetCents) {
        const approvalInput = {
          avatarId,
          additionalCents: nextBudget - existing.budgetCents,
        };
        const hostDigest = sha256Hex(canonicalizeJcs(approvalInput));
        const now = ctx.now();
        const row = createApproval(
          ctx.repo,
          ctx.config,
          {
            workspaceId,
            tool: AVATAR_BUDGET_APPROVAL_TOOL,
            action: "raise_budget",
            target: avatarId,
            input: approvalInput,
            hostDigest,
            ruleId: AVATAR_BUDGET_APPROVAL_RULE_ID,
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
      }
      if (nextBudget !== existing.budgetCents) {
        const synced = syncScopeEnvelopeCaps({
          repo: ctx.repo,
          config: ctx.config,
          workspaceId,
          scope: scopeForAvatar(avatarId),
          budgetCents: nextBudget,
          reason: "avatar.budget.set",
          now: ctx.now(),
        });
        if (!synced.ok) {
          throw new ApiError(
            409,
            "conflict",
            `Avatar budget update rejected: ${synced.reasonCode ?? "cap_update_failed"}`,
            { reasonCode: synced.reasonCode, detail: synced.detail },
          );
        }
        patch.budgetCents = nextBudget;
      }
    }
    if (body.capabilities !== undefined) patch.capabilities = readCapabilities(body.capabilities, existing.capabilities);
    const changeNote = body.changeNote !== undefined ? readChangeNote(body.changeNote) : null;
    if (body.instructions !== undefined) {
      const nextInstructions = readInstructions(body.instructions);
      if (nextInstructions !== existing.instructions) {
        patch.instructions = nextInstructions;
        patch.changeNote = changeNote;
      }
    }
    const row = updateAvatar(ctx.repo, workspaceId, avatarId, patch);
    if (!row) throw notFound("Avatar not found");
    return { body: { avatar: avatarDto(row) } };
  });

  // ── usage / budget accounting ─────────────────────────────────────────────
  router.post("/api/v1/workspaces/:wid/avatars/:aid/usage", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    const existing = avatarById(ctx.repo, workspaceId, avatarId);
    if (!existing) throw notFound("Avatar not found");
    const body = bodyRecord(ctx.body);
    const cents = readUsageCents(body.cents);
    const note = readUsageNoteText(body.note);
    const idempotencyKey = readUsageIdempotencyKey(ctx);
    const dryRun = readDryRun(body.dryRun);
    const now = ctx.now();
    const result = recordAvatarUsageWithSpend({
      repo: ctx.repo,
      config: ctx.config,
      workspaceId,
      avatar: existing,
      cents,
      note,
      idempotencyKey,
      dryRun,
      now,
    });
    if (!result.ok) {
      throw new ApiError(409, "conflict", result.message, {
        reasonCode: result.reasonCode,
        scope: result.scope,
        scopeId: result.scopeId,
        envelopeId: result.envelopeId,
        remaining: result.remaining,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      });
    }
    return {
      body: {
        avatar: avatarDto(result.avatar),
        ...(result.spend === null ? {} : { spend: result.spend }),
        ...(result.dryRun ? { dryRun: true } : {}),
      },
    };
  });

  // ── per-step cost ledger (AV3) ───────────────────────────────────────────
  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/step-cost", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    requireString(ctx.body, "leaseToken", { maxLength: 512 });
    const runId = ctx.params.rid as string;
    const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, runId);
    if (!run) throw notFound("Automation run not found");
    const body = bodyRecord(ctx.body);
    const rawUsage = body.usage;
    if (!isRecord(rawUsage)) throw badRequest('Field "usage" is required');
    const role = rawUsage.role;
    if (typeof role !== "string" || !(COST_LEDGER_ROLES as readonly string[]).includes(role)) {
      throw badRequest(`usage.role must be one of ${COST_LEDGER_ROLES.join(", ")}`);
    }
    const model = typeof rawUsage.model === "string" ? rawUsage.model.trim() : "";
    if (!model || model.length > MAX_MODEL_LENGTH) {
      throw badRequest(`usage.model must be a non-empty string of at most ${MAX_MODEL_LENGTH} characters`);
    }
    const provider = typeof rawUsage.provider === "string" ? rawUsage.provider.trim() : "";
    if (!provider || provider.length > MAX_MODEL_LENGTH) {
      throw badRequest(`usage.provider must be a non-empty string of at most ${MAX_MODEL_LENGTH} characters`);
    }
    const tokenField = (name: string): number => {
      const value = rawUsage[name];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
        throw badRequest(`usage.${name} must be a non-negative integer`);
      }
      return value;
    };
    const inputTokens = tokenField("inputTokens");
    const outputTokens = tokenField("outputTokens");
    const cachedTokens = rawUsage.cachedTokens === undefined ? 0 : tokenField("cachedTokens");
    const pricingRaw = rawUsage.pricing;
    if (typeof pricingRaw !== "string" || !(COST_PRICING_STATUSES as readonly string[]).includes(pricingRaw)) {
      throw badRequest(`usage.pricing must be one of ${COST_PRICING_STATUSES.join(", ")}`);
    }
    const pricing = pricingRaw as CostPricingStatus;
    let costUsd: number | null = null;
    if (rawUsage.costUsd !== null && rawUsage.costUsd !== undefined) {
      if (typeof rawUsage.costUsd !== "number" || !Number.isFinite(rawUsage.costUsd) || rawUsage.costUsd < 0) {
        throw badRequest("usage.costUsd must be a non-negative number or null");
      }
      costUsd = rawUsage.costUsd;
    }
    let avatarId: string | null = null;
    if (body.avatarId !== undefined && body.avatarId !== null) {
      if (typeof body.avatarId !== "string" || body.avatarId.trim().length === 0) {
        throw badRequest('Field "avatarId" must be a non-empty string');
      }
      avatarId = body.avatarId.trim();
    }
    const sessionId = typeof body.sessionId === "string" && body.sessionId.trim().length > 0
      ? body.sessionId.trim()
      : null;
    const row = insertCostLedgerStep(
      ctx.repo,
      workspaceId,
      {
        avatarId,
        runId,
        sessionId,
        role: role as CostLedgerRole,
        model,
        provider,
        inputTokens,
        outputTokens,
        cachedTokens,
        costUsd,
        pricing,
      },
      ctx.now().toISOString(),
    );
    return { status: 201, body: { step: costLedgerDto(row) } };
  });

  router.get("/api/v1/workspaces/:wid/cost-ledger", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const avatarId = ctx.query.avatarId?.trim() || undefined;
    const runId = ctx.query.runId?.trim() || undefined;
    const sessionId = ctx.query.sessionId?.trim() || undefined;
    const rows = listCostLedgerRows(ctx.repo, workspaceId, { avatarId, runId, sessionId });
    return {
      body: {
        summary: summarizeCostLedgerRows(rows),
        steps: rows.map(costLedgerDto),
      },
    };
  });

  // ── delete ────────────────────────────────────────────────────────────────
  router.delete("/api/v1/workspaces/:wid/avatars/:aid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    if (!deleteAvatar(ctx.repo, workspaceId, ctx.params.aid as string)) {
      throw notFound("Avatar not found");
    }
    return { body: { ok: true } };
  });
}
