/** Workspace role parsing, shared by the workspace and token slices. */

import { badRequest } from "../http/errors.ts";
import type { Role } from "../types.ts";

export const ROLES: Role[] = ["owner", "admin", "approver", "viewer"];

export function parseRole(value: unknown, fallback: Role): Role {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string" && (ROLES as string[]).includes(value)) return value as Role;
  throw badRequest(`Field "role" must be one of ${ROLES.join(", ")}`);
}
