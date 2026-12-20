/**
 * The scope catalog client.
 *
 * The selector only knows this interface, which is injected by the caller:
 * production passes the control-plane-backed client below, tests pass a frozen
 * snapshot. A failure is a named phase (`unconfigured`, `offline`,
 * `unauthorized`, `error`) so the selector can state exactly what is missing
 * instead of rendering an empty organization.
 */

import {
  ControlPlaneClient,
  ControlPlaneError,
  targetOf,
  type ControlPlaneTarget,
} from "../controlplane/controlPlaneClient";
import {
  connectionUsable,
  loadConnection,
  type ControlPlaneConnection,
} from "../controlplane/controlPlaneConnection";
import type {
  ScopeOrganization,
  ScopePhase,
  ScopeSnapshot,
  ScopeWorkspace,
} from "./scopeContract";

export type ScopeErrorPhase = Exclude<ScopePhase, "connecting" | "ready">;

export class ScopeError extends Error {
  constructor(
    readonly phase: ScopeErrorPhase,
    message: string,
  ) {
    super(message);
    this.name = "ScopeError";
  }
}

export interface ScopeClient {
  /** Read the organizations, projects and workspaces this machine can see. */
  load(signal?: AbortSignal): Promise<ScopeSnapshot>;
}

/** The one call the catalog makes; keeps the client testable without a server. */
export interface ScopeIdentitySource {
  identity(signal?: AbortSignal): Promise<{
    user: { id: string; email: string; name: string };
    workspaces: ScopeWorkspace[];
  }>;
}

export interface ControlPlaneScopeClientOptions {
  /** Defaults to the saved connection, read at call time so a settings change
   * is picked up without remounting the selector. */
  connection?: ControlPlaneConnection;
  /** Defaults to a real `ControlPlaneClient` for the connection's target. */
  createClient?: (target: ControlPlaneTarget) => ScopeIdentitySource;
}

/**
 * Map a control-plane failure to the phase the selector should show. A 401 is
 * not "offline": the address answered and refused us, and the fix is a token,
 * not a network.
 */
function phaseFor(error: unknown): ScopeError {
  if (error instanceof ControlPlaneError) {
    if (error.kind === "unreachable") {
      return new ScopeError("offline", error.message);
    }
    if (error.kind === "unauthorized" || error.kind === "forbidden") {
      return new ScopeError("unauthorized", error.message);
    }
    return new ScopeError("error", error.message);
  }
  return new ScopeError("error", error instanceof Error ? error.message : String(error));
}

export function createControlPlaneScopeClient(
  options: ControlPlaneScopeClientOptions = {},
): ScopeClient {
  return {
    async load(signal) {
      let target: ControlPlaneTarget;
      try {
        const connection = options.connection ?? loadConnection();
        if (!connectionUsable(connection)) {
          throw new ScopeError(
            "unconfigured",
            "No control plane connection is configured on this machine.",
          );
        }
        target = targetOf(connection);
      } catch (error) {
        if (error instanceof ScopeError) throw error;
        throw new ScopeError("error", error instanceof Error ? error.message : String(error));
      }

      const client = options.createClient?.(target) ?? new ControlPlaneClient(target);
      let identity: Awaited<ReturnType<ScopeIdentitySource["identity"]>>;
      try {
        identity = await client.identity(signal);
      } catch (error) {
        if (error instanceof ScopeError) throw error;
        throw phaseFor(error);
      }

      const organization: ScopeOrganization = {
        // The control plane has no organization entity yet, so the account is
        // the organization. Naming it after the account keeps that honest.
        id: `account:${identity.user.id}`,
        name: identity.user.name.trim() || identity.user.email || "Control plane account",
        detail: identity.user.email,
      };

      return {
        organization,
        workspaces: identity.workspaces.filter(
          (workspace) => typeof workspace.id === "string" && workspace.id.length > 0,
        ),
      };
    },
  };
}
