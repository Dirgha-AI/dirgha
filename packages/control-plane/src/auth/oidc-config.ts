/**
 * OIDC relying-party configuration, read from the environment.
 *
 * Kept out of `config.ts` so the generic-OIDC slice adds one line there. The
 * only thing that decides whether SSO is offered is `enabled`: an issuer (or an
 * explicit discovery URL) plus a client id and secret. Nothing else has a
 * default that could silently authenticate somebody.
 */

import type { Role } from "../types.ts";

export const OIDC_DEFAULT_SCOPES = "openid profile email";
export const OIDC_DEFAULT_GROUP_CLAIM = "groups";
export const OIDC_DEFAULT_EMAIL_VERIFIED_CLAIM = "email_verified";
export const OIDC_DEFAULT_ROLE: Role = "viewer";
export const OIDC_DEFAULT_DISCOVERY_TTL_SECONDS = 300;

/**
 * Roles a claim may grant. `owner` is deliberately absent: it belongs to the
 * person who created the workspace, never to an assertion from an IdP.
 */
export const OIDC_MAPPABLE_ROLES: readonly Role[] = ["admin", "approver", "viewer"];

/** The default role is a floor, not a promotion: never admin, never owner. */
const OIDC_DEFAULT_ROLE_CHOICES: readonly Role[] = ["approver", "viewer"];

export interface OidcConfig {
  issuerUrl: string | null;
  /** Explicit discovery document URL, overriding `<issuer>/.well-known/openid-configuration`. */
  discoveryUrl: string | null;
  clientId: string | null;
  clientSecret: string | null;
  /** Exact redirect URI registered with the IdP; derived from the request origin when unset. */
  redirectUri: string | null;
  scopes: string;
  groupClaim: string;
  /**
   * Claim that must be boolean-true before an address may link an account.
   * Entra ID omits email_verified for work accounts; xms_edov is its
   * equivalent there. There is deliberately no way to switch the check off.
   */
  emailVerifiedClaim: string;
  /** Group name to role. Empty when unset or unparseable. */
  roleMap: Record<string, Role>;
  defaultRole: Role;
  /** When non-empty, users outside every listed group lose SSO-owned access. */
  requiredGroups: string[];
  /** Workspace slug that SSO grants membership into; `null` leaves memberships to the workspace API. */
  workspaceSlug: string | null;
  discoveryTtlSeconds: number;
  /** Non-null when OIDC_ROLE_MAP was present but could not be used; surfaced in the README. */
  roleMapWarning: string | null;
}

export function oidcEnabled(config: OidcConfig): boolean {
  return (
    (config.issuerUrl !== null || config.discoveryUrl !== null) &&
    config.clientId !== null &&
    config.clientSecret !== null
  );
}

function trimmed(value: string | undefined): string | null {
  const candidate = value?.trim();
  return candidate ? candidate : null;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

/**
 * `OIDC_ROLE_MAP` is a flat JSON object of group name to role. Unusable entries
 * are dropped rather than guessed at, and a bad value never widens access.
 */
export function parseRoleMap(
  raw: string | undefined,
  envName = "OIDC_ROLE_MAP",
): {
  roleMap: Record<string, Role>;
  warning: string | null;
} {
  const text = trimmed(raw);
  if (!text) return { roleMap: {}, warning: null };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { roleMap: {}, warning: `${envName} is not valid JSON; every user gets the default role` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { roleMap: {}, warning: `${envName} must be a JSON object of group name to role` };
  }

  const roleMap: Record<string, Role> = {};
  const dropped: string[] = [];
  for (const [group, role] of Object.entries(parsed as Record<string, unknown>)) {
    const name = group.trim();
    if (!name) {
      dropped.push("(empty group name)");
      continue;
    }
    if (typeof role === "string" && (OIDC_MAPPABLE_ROLES as string[]).includes(role)) {
      roleMap[name] = role as Role;
    } else {
      dropped.push(name);
    }
  }
  return {
    roleMap,
    warning:
      dropped.length > 0
        ? `${envName} entries ignored (role must be one of ${OIDC_MAPPABLE_ROLES.join(", ")}): ${dropped.join(", ")}`
        : null,
  };
}

export function loadOidcConfig(env: NodeJS.ProcessEnv = process.env): OidcConfig {
  const { roleMap, warning } = parseRoleMap(env.OIDC_ROLE_MAP);
  const requestedDefault = trimmed(env.OIDC_DEFAULT_ROLE) as Role | null;
  const defaultRole =
    requestedDefault && (OIDC_DEFAULT_ROLE_CHOICES as string[]).includes(requestedDefault)
      ? requestedDefault
      : OIDC_DEFAULT_ROLE;
  const clamped =
    requestedDefault !== null && requestedDefault !== defaultRole
      ? `OIDC_DEFAULT_ROLE="${requestedDefault}" is not allowed (choose approver or viewer); using "${defaultRole}"`
      : null;

  return {
    issuerUrl: trimmed(env.OIDC_ISSUER_URL)?.replace(/\/+$/, "") ?? null,
    discoveryUrl: trimmed(env.OIDC_DISCOVERY_URL) ?? null,
    clientId: trimmed(env.OIDC_CLIENT_ID),
    clientSecret: trimmed(env.OIDC_CLIENT_SECRET),
    redirectUri: trimmed(env.OIDC_REDIRECT_URI),
    scopes: trimmed(env.OIDC_SCOPES) ?? OIDC_DEFAULT_SCOPES,
    groupClaim: trimmed(env.OIDC_GROUP_CLAIM) ?? OIDC_DEFAULT_GROUP_CLAIM,
    emailVerifiedClaim: trimmed(env.OIDC_EMAIL_VERIFIED_CLAIM) ?? OIDC_DEFAULT_EMAIL_VERIFIED_CLAIM,
    roleMap,
    defaultRole,
    requiredGroups: trimmed(env.OIDC_REQUIRED_GROUPS)?.split(",").map((group) => group.trim()).filter(Boolean) ?? [],
    workspaceSlug: trimmed(env.OIDC_WORKSPACE),
    discoveryTtlSeconds: positiveInt(env.OIDC_DISCOVERY_TTL_SECONDS, OIDC_DEFAULT_DISCOVERY_TTL_SECONDS),
    roleMapWarning: warning ?? clamped,
  };
}

/** The discovery document URL: explicit override, else the issuer's well-known path. */
export function discoveryUrlFor(config: OidcConfig): string | null {
  if (config.discoveryUrl) return config.discoveryUrl;
  if (!config.issuerUrl) return null;
  return `${config.issuerUrl}/.well-known/openid-configuration`;
}
