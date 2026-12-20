/**
 * Per-role model overrides for Avatars (planner / writer / reviewer).
 *
 * Pure helpers shared by routes, persistence and the runner. An absent or
 * empty role entry falls back to the Avatar's single `model`.
 */

export const AGENT_ROLES = ["planner", "writer", "reviewer"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export type RoleModelMap = Partial<Record<AgentRole, string>>;

export const ROLE_MODEL_MAX_CHARS = 200;

export interface RoleModelResolution {
  role: AgentRole;
  model: string;
  source: "role" | "fallback";
}

export function isAgentRole(value: unknown): value is AgentRole {
  return typeof value === "string" && (AGENT_ROLES as readonly string[]).includes(value);
}

export function resolveRoleModel(
  roleModels: RoleModelMap | undefined | null,
  baseModel: string,
  role: AgentRole,
): RoleModelResolution {
  const candidate = roleModels?.[role];
  const trimmed = typeof candidate === "string" ? candidate.trim() : "";
  if (trimmed.length > 0) return { role, model: trimmed, source: "role" };
  return { role, model: baseModel.trim(), source: "fallback" };
}

export type RoleModelsValidation =
  | { ok: true; roleModels: RoleModelMap }
  | { ok: false; errors: string[] };

export function validateRoleModels(value: unknown): RoleModelsValidation {
  if (value === undefined || value === null) return { ok: true, roleModels: {} };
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

/** Parse persisted `role_models_json`; malformed rows degrade to `{}`. */
export function parseRoleModels(raw: unknown): RoleModelMap {
  if (typeof raw !== "string" || raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: RoleModelMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isAgentRole(key)) continue;
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed.length === 0 || trimmed.length > ROLE_MODEL_MAX_CHARS) continue;
      out[key] = trimmed;
    }
    return out;
  } catch {
    return {};
  }
}
