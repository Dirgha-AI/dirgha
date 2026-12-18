/**
 * Applies an approved Captain (`avatar.captain`) approval to its target Avatar.
 *
 * Captain tools only ever open a pending approval; this module is the single
 * place where an approved one becomes a real mutation. It fails closed: any
 * tool that is not an approved `avatar.captain` approval, any malformed input,
 * and any missing or cross-workspace target returns `{ applied: false, error }`
 * without throwing, so the decision itself (which was already validly signed)
 * is never undone.
 */

import type { Repository } from "../db/repository.ts";
import { isRecord } from "../http/context.ts";
import type { ApprovalRow } from "../types.ts";
import { avatarById, updateAvatar, type AvatarPatch } from "./store.ts";

export interface CaptainApplyResult {
  applied: boolean;
  tool?: string;
  targetAvatarId?: string;
  error?: string;
}

export const CAPTAIN_APPROVAL_TOOL = "avatar.captain";

const MAX_INSTRUCTIONS_LENGTH = 20_000;
const MAX_MODEL_LENGTH = 200;
const MAX_CHANGE_NOTE_LENGTH = 500;
const DEFAULT_CHANGE_NOTE = "Approved captain action";

function parseInput(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

function boundedNonEmptyString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function changeNoteOf(payload: Record<string, unknown> | null): string {
  const raw = payload?.changeNote;
  if (typeof raw !== "string") return DEFAULT_CHANGE_NOTE;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CHANGE_NOTE_LENGTH) return DEFAULT_CHANGE_NOTE;
  return trimmed;
}

export function applyApprovedCaptainAction(
  repo: Repository,
  approval: ApprovalRow,
  nowIso: string,
): CaptainApplyResult {
  if (approval.tool !== CAPTAIN_APPROVAL_TOOL) {
    return { applied: false, error: "not_captain_action" };
  }
  if (approval.status !== "approved") {
    return { applied: false, error: "not_approved" };
  }

  const input = parseInput(approval.inputJson);
  if (!isRecord(input)) {
    return { applied: false, error: "invalid_input" };
  }
  const tool = typeof input.tool === "string" && input.tool.length > 0 ? input.tool : undefined;
  const targetAvatarId =
    typeof input.targetAvatarId === "string" && input.targetAvatarId.length > 0
      ? input.targetAvatarId
      : undefined;
  if (!tool || !targetAvatarId) {
    return { applied: false, error: "invalid_input", ...(tool ? { tool } : {}) };
  }

  // The signed approval binds action/target to the canonical input. Refuse to
  // act if the stored input disagrees, rather than guessing which one is true.
  if (tool !== approval.action || targetAvatarId !== approval.target) {
    return { applied: false, tool, targetAvatarId, error: "action_mismatch" };
  }

  const payload = isRecord(input.payload) ? input.payload : null;
  const target = avatarById(repo, approval.workspaceId, targetAvatarId);
  if (!target) {
    return { applied: false, tool, targetAvatarId, error: "target_not_found" };
  }

  const changedBy = approval.decidedBy ?? null;
  let patch: AvatarPatch;
  switch (tool) {
    case "set_child_instructions": {
      const instructions = boundedNonEmptyString(payload?.instructions, MAX_INSTRUCTIONS_LENGTH);
      if (instructions === undefined) {
        return { applied: false, tool, targetAvatarId, error: "invalid_instructions" };
      }
      patch = {
        instructions,
        changeNote: changeNoteOf(payload),
        changedBy,
        updatedAt: nowIso,
      };
      break;
    }
    case "set_child_model": {
      const model = boundedNonEmptyString(payload?.model, MAX_MODEL_LENGTH);
      if (model === undefined) {
        return { applied: false, tool, targetAvatarId, error: "invalid_model" };
      }
      patch = { model, changedBy, updatedAt: nowIso };
      break;
    }
    case "archive_child": {
      patch = { status: "archived", changedBy, updatedAt: nowIso };
      break;
    }
    default:
      return { applied: false, tool, targetAvatarId, error: "unknown_tool" };
  }

  const updated = updateAvatar(repo, approval.workspaceId, targetAvatarId, patch);
  if (!updated) {
    return { applied: false, tool, targetAvatarId, error: "target_not_found" };
  }
  return { applied: true, tool, targetAvatarId };
}
