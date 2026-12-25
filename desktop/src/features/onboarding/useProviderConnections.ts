import { useCallback, useEffect, useRef, useState } from "react";

import type { ConnectionInfo } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";

/**
 * User-scoped provider connections for first-run readiness.
 *
 * Loads only once `enabled` is true (after the settings read), so startup
 * keeps its existing RPC order. `refreshKey` moves when the config revision
 * changes or the settings dialog opens/closes, reloading the catalog so a
 * provider saved or signed in there completes the checklist.
 */
export function useProviderConnections(
  runtime: ClientRuntime,
  enabled: boolean,
  refreshKey: string | null,
): readonly ConnectionInfo[] | null {
  const [connections, setConnections] = useState<
    readonly ConnectionInfo[] | null
  >(null);
  const requestId = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const load = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const result = await runtime.request("provider/list", {});
      if (mounted.current && id === requestId.current) {
        setConnections(result.connections);
      }
    } catch {
      // Keep the last known readiness; the Settings dialog reports errors.
    }
  }, [runtime]);
  useEffect(() => {
    if (!enabled) return;
    void load();
  }, [enabled, load]);
  const lastKey = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || refreshKey === null) return;
    if (lastKey.current === null) {
      lastKey.current = refreshKey;
      return;
    }
    if (lastKey.current !== refreshKey) {
      lastKey.current = refreshKey;
      void load();
    }
  }, [enabled, load, refreshKey]);
  return connections;
}
