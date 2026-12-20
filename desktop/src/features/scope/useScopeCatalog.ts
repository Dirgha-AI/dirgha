/**
 * One catalog read per connection, exposed as an honest phase.
 *
 * The selector is not a data surface: it needs to know whether a control plane
 * answered, not to keep polling one. The read happens on mount and on explicit
 * `refresh()` (the retry button), and an abort on unmount stops a slow request
 * from setting state on a dead component.
 */

import { useCallback, useEffect, useState } from "react";

import { ScopeError, type ScopeClient } from "./scopeClient";
import type {
  ScopeOrganization,
  ScopePhase,
  ScopeWorkspace,
} from "./scopeContract";

export interface ScopeCatalogState {
  phase: ScopePhase;
  organization: ScopeOrganization | null;
  workspaces: ScopeWorkspace[];
  /** Plain-language reason for a non-ready phase; null when ready. */
  error: string | null;
  refresh(): void;
}

export function useScopeCatalog(client: ScopeClient): ScopeCatalogState {
  const [phase, setPhase] = useState<ScopePhase>("connecting");
  const [organization, setOrganization] = useState<ScopeOrganization | null>(null);
  const [workspaces, setWorkspaces] = useState<ScopeWorkspace[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setPhase("connecting");
    setError(null);
    void (async () => {
      try {
        const snapshot = await client.load(controller.signal);
        if (cancelled) return;
        setOrganization(snapshot.organization);
        setWorkspaces(snapshot.workspaces);
        setPhase("ready");
      } catch (failure) {
        if (cancelled) return;
        setOrganization(null);
        setWorkspaces([]);
        if (failure instanceof ScopeError) {
          setPhase(failure.phase);
          setError(failure.message);
        } else {
          setPhase("error");
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, revision]);

  const refresh = useCallback(() => setRevision((current) => current + 1), []);

  return { phase, organization, workspaces, error, refresh };
}
