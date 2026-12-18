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
import { isRecord } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId } from "../lib/crypto.ts";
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
  updateAvatar,
  versionDto,
  type AvatarPatch,
  type AvatarStatus,
  type MemoryScope,
  type ThinkingLevel,
} from "./store.ts";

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
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw badRequest('Field "templateId" must be a string or null');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_TEMPLATE_ID_LENGTH) {
    throw badRequest(`Field "templateId" exceeds ${MAX_TEMPLATE_ID_LENGTH} characters`);
  }
  return trimmed;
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

export function registerAvatarRoutes(router: Router, _ctx: AppContext): void {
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
    const name = readName(body.name);
    const role = readRole(body.role);
    // `instructions` is the canonical field; `systemPrompt` is accepted as an
    // alias on create so legacy agent-shaped payloads keep working.
    const rawInstructions = body.instructions !== undefined ? body.instructions : body.systemPrompt;
    const instructions = readInstructions(rawInstructions);
    const model = readModel(body.model);
    const thinkingLevel = readThinkingLevel(body.thinkingLevel, "medium");
    const avatarColor = readBoundedString(body.avatarColor, "avatarColor", MAX_AVATAR_COLOR_LENGTH, "terracotta");
    const policyProfile = readBoundedString(body.policyProfile, "policyProfile", MAX_POLICY_PROFILE_LENGTH, "standard");
    const memoryScope = readMemoryScope(body.memoryScope, "workspace");
    const budgetCents = readBudgetCents(body.budgetCents, 0);
    const capabilities = readCapabilities(body.capabilities, []);
    const templateId = readTemplateId(body.templateId);
    const nowIso = ctx.now().toISOString();
    const row = createAvatar(ctx.repo, {
      id: newId("avt"),
      workspaceId,
      name,
      role,
      instructions,
      model,
      thinkingLevel,
      status: "idle",
      avatarColor,
      policyProfile,
      memoryScope,
      budgetCents,
      spentCents: 0,
      capabilities,
      templateId,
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
    if (body.budgetCents !== undefined) patch.budgetCents = readBudgetCents(body.budgetCents, existing.budgetCents);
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
