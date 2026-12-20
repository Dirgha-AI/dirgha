/**
 * Per-role model selection (planner / writer / reviewer).
 *
 * A single base model remains the fallback for every role. A role entry is
 * only used when it is a non-empty model id; otherwise the base model wins.
 * Pure functions so config validation, the agent loop, slash commands and
 * tests share one resolution rule.
 */

export const AGENT_ROLES = ["planner", "writer", "reviewer"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export type RoleModelMap = Partial<Record<AgentRole, string>>;

export const ROLE_MODEL_MAX_CHARS = 200;

export interface RoleModelResolution {
  role: AgentRole;
  model: string;
  /** "role" when the role-specific model was chosen, "fallback" otherwise. */
  source: "role" | "fallback";
}

export function isAgentRole(value: unknown): value is AgentRole {
  return typeof value === "string" && (AGENT_ROLES as readonly string[]).includes(value);
}

/**
 * Resolve the model for a role. Empty/whitespace role values fall back to the
 * base model rather than producing a broken request.
 */
export function resolveRoleModel(
  roleModels: RoleModelMap | undefined,
  baseModel: string,
  role: AgentRole,
): RoleModelResolution {
  const candidate = roleModels?.[role];
  const trimmed = typeof candidate === "string" ? candidate.trim() : "";
  if (trimmed.length > 0) {
    return { role, model: trimmed, source: "role" };
  }
  return { role, model: baseModel.trim(), source: "fallback" };
}

export type RoleModelsValidation =
  | { ok: true; roleModels: RoleModelMap }
  | { ok: false; errors: string[] };

/**
 * Strict validation for config/API inputs. Unknown role keys are rejected so a
 * typo like "review" cannot silently do nothing.
 */
export function validateRoleModels(value: unknown): RoleModelsValidation {
  if (value === undefined || value === null) {
    return { ok: true, roleModels: {} };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: ["roleModels must be an object mapping planner/writer/reviewer to model ids"] };
  }
  const errors: string[] = [];
  const out: RoleModelMap = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isAgentRole(key)) {
      errors.push(`roleModels.${key} is not a supported role (expected one of ${AGENT_ROLES.join(", ")})`);
      continue;
    }
    if (typeof raw !== "string" || raw.trim().length === 0) {
      errors.push(`roleModels.${key} must be a non-empty model id`);
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length > ROLE_MODEL_MAX_CHARS) {
      errors.push(`roleModels.${key} exceeds ${ROLE_MODEL_MAX_CHARS} characters`);
      continue;
    }
    out[key] = trimmed;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, roleModels: out };
}

/**
 * Lenient variant for hand-edited config: keeps valid entries, drops invalid
 * ones, and reports each dropped entry through `onWarn` so the user sees why.
 */
export function sanitizeRoleModels(
  value: unknown,
  onWarn?: (message: string) => void,
): RoleModelMap {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    onWarn?.("roleModels must be an object; ignoring it");
    return {};
  }
  const out: RoleModelMap = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isAgentRole(key)) {
      onWarn?.(`roleModels.${key} is not a supported role; ignoring it`);
      continue;
    }
    if (typeof raw !== "string" || raw.trim().length === 0) {
      onWarn?.(`roleModels.${key} must be a non-empty model id; ignoring it`);
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length > ROLE_MODEL_MAX_CHARS) {
      onWarn?.(`roleModels.${key} exceeds ${ROLE_MODEL_MAX_CHARS} characters; ignoring it`);
      continue;
    }
    out[key] = trimmed;
  }
  return out;
}
