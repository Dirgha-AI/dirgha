/**
 * One read path for the Organization settings sections that are backed by the
 * control plane (Policy, Members, Billing, Activity, Audit log).
 *
 * Settings has no control-plane connection of its own: it uses the app's
 * existing connection (`controlPlaneConnection.ts`) and the same
 * `ControlPlaneClient` the Enterprise workspace speaks. A section supplies a
 * loader; this hook resolves the connection, picks the workspace the account
 * is looking at, runs the read once, and reports one of five honest states.
 * With no usable connection it never calls out and says "not configured";
 * a refusal is named by kind rather than collapsed into an empty list.
 */

import { useCallback, useEffect, useState } from "react";

import {
  ControlPlaneClient,
  ControlPlaneError,
  targetOf,
  type ControlPlaneTarget,
} from "../../controlplane/controlPlaneClient";
import {
  connectionUsable,
  loadConnection,
} from "../../controlplane/controlPlaneConnection";

export type SettingsResourceState =
  | "unconfigured"
  | "loading"
  | "ready"
  | "error";

export interface SettingsResource<T> {
  state: SettingsResourceState;
  data: T | null;
  /** The human sentence for `state === "error"`; null otherwise. */
  error: string | null;
  reload(): void;
}

export const SETTINGS_NOT_CONFIGURED =
  "No control plane is configured for this app yet. Connect one in Connection settings to read this section.";

/** Name a control-plane refusal in words a reader can act on. */
export function describeControlPlaneFailure(error: unknown): string {
  const kind = error instanceof ControlPlaneError ? error.kind : "unknown";
  switch (kind) {
    case "unauthorized":
      return "The control plane refused this device's credential. Sign in again in Connection settings.";
    case "forbidden":
      return "This account's role in the organization cannot read this section.";
    case "not_found":
      return "This control plane does not expose that read.";
    case "unreachable":
      return "The control plane could not be reached.";
    case "invalid_response":
      return "The control plane answered with a response this app could not read.";
    case "server":
    case "http":
      return "The control plane answered with an error.";
    default:
      return "The control plane did not answer.";
  }
}

/** Test seam: the production path builds a client from the stored connection. */
export interface SettingsControlPlaneSource {
  target: ControlPlaneTarget | null;
  /** The workspace the app last selected, if any. */
  workspaceId: string | null;
}

export function settingsControlPlaneSource(): SettingsControlPlaneSource {
  const connection = loadConnection();
  if (!connectionUsable(connection)) {
    return { target: null, workspaceId: null };
  }
  return { target: targetOf(connection), workspaceId: connection.workspaceId };
}

/**
 * Run one workspace read. `load` is part of the effect's identity only by
 * revision, because callers pass an inline closure; the section id is stable
 * for the lifetime of the mounted page.
 */
export function useControlPlaneSettingsResource<T>(
  load: (client: ControlPlaneClient, workspaceId: string, signal: AbortSignal) => Promise<T>,
): SettingsResource<T> {
  const [state, setState] = useState<SettingsResourceState>("unconfigured");
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const source = settingsControlPlaneSource();
    if (!source.target) {
      setState("unconfigured");
      setData(null);
      setError(null);
      return;
    }
    const client = new ControlPlaneClient(source.target);
    const controller = new AbortController();
    let cancelled = false;
    setState("loading");
    setData(null);
    setError(null);
    void (async () => {
      try {
        let workspaceId = source.workspaceId;
        if (!workspaceId) {
          const identity = await client.identity(controller.signal);
          workspaceId = identity.workspaces[0]?.id ?? null;
        }
        if (!workspaceId) {
          if (cancelled) return;
          setError("This account has no workspace to read here.");
          setState("error");
          return;
        }
        const next = await load(client, workspaceId, controller.signal);
        if (cancelled) return;
        setData(next);
        setState("ready");
      } catch (failure) {
        if (cancelled) return;
        setData(null);
        setError(describeControlPlaneFailure(failure));
        setState("error");
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
    // The loader closes over nothing but the client and workspace; rerunning on
    // its identity would refetch on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);

  const reload = useCallback(() => setRevision((current) => current + 1), []);
  return { state, data, error, reload };
}
