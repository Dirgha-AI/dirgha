/**
 * The injectable identity client the Identity & access surface renders over.
 *
 * Two implementations ship: `unavailableIdentityClient`, used when Desktop has
 * no identity service configured, and `createControlPlaneIdentityClient`,
 * which speaks the control plane's existing routes (`/api/v1/auth/me`,
 * `/api/v1/auth/logout`, workspace devices, workspace API tokens). Every
 * operation either does the real work or throws a typed `IdentityError`;
 * there is no demo mode, no sample account and no fake session.
 *
 * Secrets: this module never stores or logs a credential. A caller hands in
 * the already-configured connection, and the control plane client puts the
 * bearer in a header. `onLocalSignOut` is the caller's hook to clear whatever
 * this device kept; this module only invokes it.
 */

import type { ControlPlaneConnection } from "../controlplane/controlPlaneConnection";
import {
  ControlPlaneClient,
  ControlPlaneError,
  targetOf,
} from "../controlplane/controlPlaneClient";
import {
  IdentityError,
  parseDeviceSessions,
  parseIdentity,
  parseTokenSessions,
  type IdentityLoad,
  type IdentityMembership,
  type IdentitySession,
  type IdentitySessions,
  type IdentityUser,
} from "./identityContract";

export interface IdentityClient {
  /** Short machine-ish origin, for diagnostics and tests only. */
  readonly source: string;
  /** One sentence the panel can show about where identity comes from. */
  readonly description: string;
  load(): Promise<IdentityLoad>;
  switchAccount(membershipId: string): Promise<void>;
  signOut(): Promise<void>;
  revokeSession(sessionId: string): Promise<void>;
}

const UNCONFIGURED_MESSAGE =
  "No identity service is configured for this app yet. Connect a control plane, then return here.";

/**
 * The honest default: every call fails with `unconfigured`. The panel renders
 * the configuration guidance instead of an empty account card.
 */
export function unavailableIdentityClient(
  reason: string = UNCONFIGURED_MESSAGE,
): IdentityClient {
  const fail = (): never => {
    throw new IdentityError("unconfigured", reason);
  };
  return {
    source: "none",
    description: reason,
    load: async () => fail(),
    switchAccount: async () => fail(),
    signOut: async () => fail(),
    revokeSession: async () => fail(),
  };
}

export interface ControlPlaneIdentityOptions {
  connection: ControlPlaneConnection;
  /** Injected for tests; production uses the platform fetch. */
  fetchImpl?: typeof fetch;
  /** Persist the chosen organization; the caller owns storage. */
  onWorkspaceChange(workspaceId: string): void;
  /** Clear this device's local credential. The caller owns storage. */
  onLocalSignOut(): void;
}

function mapControlPlaneError(error: unknown): IdentityError {
  if (error instanceof IdentityError) return error;
  if (error instanceof ControlPlaneError) {
    switch (error.kind) {
      case "unauthorized":
        return new IdentityError("unauthorized", "The identity service refused this device.", true);
      case "forbidden":
        return new IdentityError("forbidden", error.message);
      case "not_found":
        return new IdentityError("not_supported", error.message);
      case "unreachable":
        return new IdentityError("unreachable", error.message, true);
      case "invalid_response":
        return new IdentityError("invalid_response", error.message);
      default:
        return new IdentityError("failed", error.message);
    }
  }
  return new IdentityError(
    "failed",
    error instanceof Error && error.message
      ? error.message
      : "The identity service did not answer.",
  );
}

function sessionFailure(label: string, error: unknown): string {
  const kind = error instanceof ControlPlaneError ? error.kind : "unknown";
  if (kind === "forbidden") {
    return `${label} needs an admin role in this organization.`;
  }
  if (kind === "not_found") return `${label} is not available on this control plane.`;
  if (kind === "unreachable") return `${label} could not be reached.`;
  if (kind === "invalid_response") return `${label} answered with an unreadable list.`;
  return `${label} could not be listed.`;
}

function pickActive(
  memberships: IdentityMembership[],
  preferred: string | null,
): IdentityMembership | null {
  if (preferred) {
    const match = memberships.find((entry) => entry.id === preferred);
    if (match) return match;
  }
  return memberships[0] ?? null;
}

export function createControlPlaneIdentityClient(
  options: ControlPlaneIdentityOptions,
): IdentityClient {
  let connection = options.connection;
  const client = (): ControlPlaneClient =>
    options.fetchImpl
      ? new ControlPlaneClient(targetOf(connection), options.fetchImpl)
      : new ControlPlaneClient(targetOf(connection));

  async function loadIdentity(): Promise<{
    user: IdentityUser;
    memberships: IdentityMembership[];
  }> {
    try {
      return parseIdentity(await client().identity());
    } catch (error) {
      throw mapControlPlaneError(error);
    }
  }

  async function loadSessions(workspaceId: string | null): Promise<IdentitySessions> {
    if (!workspaceId) {
      return {
        status: "unavailable",
        reason: "No organization is selected for this account.",
      };
    }
    const [devices, tokens] = await Promise.allSettled([
      client().devices(workspaceId),
      client().apiTokens(workspaceId),
    ]);
    const items: IdentitySession[] = [];
    const omitted: string[] = [];
    if (devices.status === "fulfilled") {
      try {
        items.push(...parseDeviceSessions({ devices: devices.value }));
      } catch (error) {
        omitted.push(mapControlPlaneError(error).message);
      }
    } else {
      omitted.push(sessionFailure("The device list", devices.reason));
    }
    if (tokens.status === "fulfilled") {
      try {
        items.push(...parseTokenSessions({ tokens: tokens.value }));
      } catch (error) {
        omitted.push(mapControlPlaneError(error).message);
      }
    } else {
      omitted.push(sessionFailure("The access-token list", tokens.reason));
    }
    if (devices.status === "rejected" && tokens.status === "rejected") {
      return { status: "unavailable", reason: omitted.join(" ") };
    }
    return {
      status: "ready",
      items,
      omitted: omitted.length > 0 ? omitted.join(" ") : null,
    };
  }

  return {
    source: connection.baseUrl || "same-origin",
    description: connection.baseUrl
      ? `Signed-in account from the control plane at ${connection.baseUrl}.`
      : "Signed-in account from the control plane serving this page.",
    async load(): Promise<IdentityLoad> {
      try {
        const identity = await loadIdentity();
        const active = pickActive(identity.memberships, connection.workspaceId);
        const sessions = await loadSessions(active?.id ?? null);
        return {
          status: "ready",
          snapshot: {
            user: identity.user,
            memberships: identity.memberships,
            activeMembershipId: active?.id ?? null,
            sessions,
          },
        };
      } catch (error) {
        const mapped = mapControlPlaneError(error);
        if (mapped.kind === "unauthorized") return { status: "signed_out" };
        throw mapped;
      }
    },

    async switchAccount(membershipId: string): Promise<void> {
      const identity = await loadIdentity();
      const match = identity.memberships.find((entry) => entry.id === membershipId);
      if (!match) {
        throw new IdentityError(
          "failed",
          "That organization is not available to this account.",
        );
      }
      connection = { ...connection, workspaceId: match.id };
      options.onWorkspaceChange(match.id);
    },

    async signOut(): Promise<void> {
      if (connection.authMode === "session") {
        try {
          await client().logout();
        } catch (error) {
          const mapped = mapControlPlaneError(error);
          // An expired session is already signed out; anything else is real.
          if (mapped.kind !== "unauthorized") throw mapped;
        }
      }
      options.onLocalSignOut();
    },

    async revokeSession(sessionId: string): Promise<void> {
      const identity = await loadIdentity();
      const active = pickActive(identity.memberships, connection.workspaceId);
      if (!active) {
        throw new IdentityError(
          "not_supported",
          "No organization is selected, so there is nothing to revoke.",
        );
      }
      try {
        await client().revokeApiToken(active.id, sessionId);
      } catch (error) {
        throw mapControlPlaneError(error);
      }
    },
  };
}
