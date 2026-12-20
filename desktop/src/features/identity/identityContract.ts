/**
 * The identity surface's typed contract, and the only place its wire shapes
 * are parsed.
 *
 * Desktop reads identity from the control plane that already answers
 * `GET /api/v1/auth/me` (the same response `ControlPlaneClient.identity`
 * consumes) plus the organization's device and access-token lists. Those are
 * the existing server contracts; nothing here is invented. A response that is
 * missing required fields, carries the wrong type, or has no parseable
 * workspace/session is rejected whole (`invalid_response`) rather than
 * rendered half-known — the same fail-closed rule the generated app-server
 * contracts follow.
 *
 * No credential is modelled here: access-token entries keep the server's
 * public `tokenPrefix`, never a plaintext token. The renderer never sees a
 * secret through this module.
 */

import type {
  ControlPlaneApiToken,
  ControlPlaneDevice,
} from "../controlplane/controlPlaneContract";
import {
  asApiToken,
  asDevice,
  isRecord,
} from "../controlplane/controlPlaneContract";

export interface IdentityUser {
  id: string;
  email: string;
  name: string;
}

export interface IdentityMembership {
  id: string;
  name: string;
  slug: string;
  role: string | null;
}

export type IdentitySessionKind = "device" | "access_token";

export interface IdentitySession {
  id: string;
  kind: IdentitySessionKind;
  /** Hostname for a device, token name for an access token. */
  label: string;
  /** Public context only: platform/repo for a device, prefix for a token. */
  detail: string | null;
  lastSeenAt: string | null;
  /** Only access tokens have a revoke route on the control plane today. */
  revocable: boolean;
}

export type IdentitySessions =
  | {
      status: "ready";
      items: IdentitySession[];
      /** Set when one of the two lists could not be read; the other stands. */
      omitted: string | null;
    }
  | { status: "unavailable"; reason: string };

export interface IdentitySnapshot {
  user: IdentityUser;
  memberships: IdentityMembership[];
  /** The organization the rest of the surface is scoped to, if any. */
  activeMembershipId: string | null;
  sessions: IdentitySessions;
}

export type IdentityLoad =
  | { status: "signed_out" }
  | { status: "ready"; snapshot: IdentitySnapshot };

export const IDENTITY_ERROR_KINDS = [
  "unconfigured",
  "unreachable",
  "unauthorized",
  "forbidden",
  "not_supported",
  "invalid_response",
  "failed",
] as const;

export type IdentityErrorKind = (typeof IDENTITY_ERROR_KINDS)[number];

export class IdentityError extends Error {
  constructor(
    readonly kind: IdentityErrorKind,
    message: string,
    readonly retryable: boolean = kind === "unreachable" || kind === "failed",
  ) {
    super(message);
    this.name = "IdentityError";
  }
}

export function identityErrorKind(error: unknown): IdentityErrorKind {
  return error instanceof IdentityError ? error.kind : "failed";
}

export function identityErrorMessage(error: unknown): string {
  if (error instanceof IdentityError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "The identity service did not answer.";
}

function invalid(detail: string): IdentityError {
  return new IdentityError(
    "invalid_response",
    `The identity service answered with something Desktop cannot read: ${detail}.`,
  );
}

function requiredString(
  record: Record<string, unknown>,
  key: string,
  context: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw invalid(`${context}.${key} is missing`);
  }
  return value;
}

/**
 * Parse `GET /api/v1/auth/me` strictly. The existing client method returns the
 * same body; this rejects a body whose workspaces are not usable instead of
 * letting an empty dropdown pretend the account has no organizations.
 */
export function parseIdentity(raw: unknown): {
  user: IdentityUser;
  memberships: IdentityMembership[];
} {
  if (!isRecord(raw)) throw invalid("the body is not an object");
  if (!isRecord(raw.user)) throw invalid("user is missing");
  const userRecord = raw.user;
  const user: IdentityUser = {
    id: requiredString(userRecord, "id", "user"),
    email: requiredString(userRecord, "email", "user"),
    name: requiredString(userRecord, "name", "user"),
  };
  if (!Array.isArray(raw.workspaces)) {
    throw invalid("workspaces is missing");
  }
  const memberships = raw.workspaces.map((entry, index) => {
    if (!isRecord(entry)) throw invalid(`workspaces[${index}] is not an object`);
    const id = requiredString(entry, "id", `workspaces[${index}]`);
    const name = requiredString(entry, "name", `workspaces[${index}]`);
    return {
      id,
      name,
      slug:
        typeof entry.slug === "string" && entry.slug.length > 0
          ? entry.slug
          : id,
      role:
        typeof entry.role === "string" && entry.role.length > 0
          ? entry.role
          : null,
    } satisfies IdentityMembership;
  });
  return { user, memberships };
}

function deviceSession(device: ControlPlaneDevice): IdentitySession {
  const detail = [device.platform, device.repo, device.branch]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" · ");
  return {
    id: device.id,
    kind: "device",
    label: device.hostname,
    detail: detail || null,
    lastSeenAt: device.lastSeenAt,
    revocable: false,
  };
}

function tokenSession(token: ControlPlaneApiToken): IdentitySession {
  return {
    id: token.id,
    kind: "access_token",
    label: token.name,
    detail: token.tokenPrefix,
    lastSeenAt: token.lastUsedAt,
    revocable: true,
  };
}

/** Parse `GET /api/v1/workspaces/:id/devices`. */
export function parseDeviceSessions(raw: unknown): IdentitySession[] {
  if (!isRecord(raw) || !Array.isArray(raw.devices)) {
    throw invalid("devices is missing");
  }
  return raw.devices.map((entry, index) => {
    const device = asDevice(entry);
    if (!device) throw invalid(`devices[${index}] is malformed`);
    return deviceSession(device);
  });
}

/**
 * Parse `GET /api/v1/workspaces/:id/tokens`. Revoked rows are already inactive
 * credentials; they are filtered rather than shown as revocable entries.
 */
export function parseTokenSessions(raw: unknown): IdentitySession[] {
  if (!isRecord(raw) || !Array.isArray(raw.tokens)) {
    throw invalid("tokens is missing");
  }
  return raw.tokens
    .map((entry, index) => {
      const token = asApiToken(entry);
      if (!token) throw invalid(`tokens[${index}] is malformed`);
      return token;
    })
    .filter((token) => token.revokedAt === null)
    .map(tokenSession);
}
