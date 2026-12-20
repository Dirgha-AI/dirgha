/**
 * One read at a time, with the last good answer kept.
 *
 * The enterprise views must never invent rows. This hook is where that rule
 * lives: a failed read flips the phase to `offline` and keeps whatever the
 * previous successful read returned, flagged `stale`. A first read that fails
 * keeps nothing, so the view renders its offline notice instead of a table.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { EnterpriseError, type EnterpriseClient } from "./enterpriseClient";

export type EnterprisePhase = "unconfigured" | "loading" | "ready" | "offline";

export interface EnterpriseResource<T> {
  phase: EnterprisePhase;
  data: T | null;
  /** True when `data` comes from an earlier read, not the current one. */
  stale: boolean;
  error: EnterpriseError | null;
  reload(): void;
}

/**
 * A stable, module-level function. `scope` is the workspace id (or an
 * identity sentinel) so the same loader serves every view.
 */
export type EnterpriseLoader<T> = (
  client: EnterpriseClient,
  scope: string,
  signal: AbortSignal,
) => Promise<T>;

interface State<T> {
  phase: EnterprisePhase;
  data: T | null;
  error: EnterpriseError | null;
}

function toEnterpriseError(error: unknown): EnterpriseError {
  if (error instanceof EnterpriseError) return error;
  return new EnterpriseError("http", error instanceof Error ? error.message : String(error));
}

export function useEnterpriseResource<T>(
  client: EnterpriseClient | null,
  scope: string | null,
  loader: EnterpriseLoader<T> | null,
): EnterpriseResource<T> {
  const [state, setState] = useState<State<T>>({ phase: "unconfigured", data: null, error: null });
  const [revision, setRevision] = useState(0);
  // Data belongs to one (client, scope). Changing either drops it instead of
  // showing another workspace's rows under this workspace's heading.
  const scopeRef = useRef<{ client: EnterpriseClient | null; scope: string | null }>({
    client: null,
    scope: null,
  });

  useEffect(() => {
    const previous = scopeRef.current;
    const sameScope = previous.client === client && previous.scope === scope;
    scopeRef.current = { client, scope };

    if (!client || !scope || !loader) {
      setState((current) => ({
        phase: "unconfigured",
        data: sameScope ? current.data : null,
        error: null,
      }));
      return;
    }

    if (!sameScope) {
      setState({ phase: "loading", data: null, error: null });
    } else {
      setState((current) => ({ ...current, phase: "loading" }));
    }

    const controller = new AbortController();
    let cancelled = false;
    loader(client, scope, controller.signal).then(
      (data) => {
        if (cancelled) return;
        setState({ phase: "ready", data, error: null });
      },
      (error: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        setState((current) => ({
          phase: "offline",
          data: current.data,
          error: toEnterpriseError(error),
        }));
      },
    );

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, scope, loader, revision]);

  const reload = useCallback(() => setRevision((value) => value + 1), []);

  return {
    phase: state.phase,
    data: state.data,
    // Stale means exactly "the current read failed and these rows are older":
    // a read still in flight is not stale, it is refreshing.
    stale: state.phase === "offline" && state.data !== null,
    error: state.error,
    reload,
  };
}
