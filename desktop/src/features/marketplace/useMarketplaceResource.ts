/**
 * One marketplace read at a time, keeping the last good answer.
 *
 * A failed read flips the phase to `offline` and keeps whatever the previous
 * successful read returned, flagged `stale`. A first read that fails keeps
 * nothing, so the view renders its offline notice instead of rows. Changing
 * the request key drops the previous answer so another filter's rows never
 * appear under this filter's heading.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { toMarketplaceError, type MarketplaceError } from "./marketplaceClient";

export type MarketplacePhase = "idle" | "loading" | "ready" | "offline";

export interface MarketplaceResource<T> {
  phase: MarketplacePhase;
  data: T | null;
  /** True when `data` comes from an earlier read, not the current one. */
  stale: boolean;
  error: MarketplaceError | null;
  reload(): void;
}

interface State<T> {
  phase: MarketplacePhase;
  data: T | null;
  error: MarketplaceError | null;
}

export function useMarketplaceResource<T>(
  key: string | null,
  loader: ((signal: AbortSignal) => Promise<T>) | null,
): MarketplaceResource<T> {
  const [state, setState] = useState<State<T>>({
    phase: "idle",
    data: null,
    error: null,
  });
  const [revision, setRevision] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const scopeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!key || !loaderRef.current) {
      scopeRef.current = key;
      setState({ phase: "idle", data: null, error: null });
      return;
    }
    const sameScope = scopeRef.current === key;
    scopeRef.current = key;
    setState((current) =>
      sameScope
        ? { ...current, phase: "loading" }
        : { phase: "loading", data: null, error: null },
    );
    const controller = new AbortController();
    let cancelled = false;
    loaderRef.current(controller.signal).then(
      (data) => {
        if (cancelled) return;
        setState({ phase: "ready", data, error: null });
      },
      (error: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        setState((current) => ({
          phase: "offline",
          data: current.data,
          error: toMarketplaceError(error),
        }));
      },
    );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [key, revision]);

  const reload = useCallback(() => setRevision((value) => value + 1), []);

  return {
    phase: state.phase,
    data: state.data,
    stale: state.phase === "offline" && state.data !== null,
    error: state.error,
    reload,
  };
}
