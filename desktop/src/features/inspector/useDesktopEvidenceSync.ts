import { useCallback, useEffect, useRef, useState } from "react";

import {
  ControlPlaneClient,
  targetOf,
  type DesktopEvidenceItem,
  type DesktopEvidenceKind,
} from "../controlplane/controlPlaneClient";
import {
  connectionUsable,
  loadConnection,
  type ControlPlaneConnection,
} from "../controlplane/controlPlaneConnection";

export type DesktopSyncPhase = "idle" | "syncing" | "done" | "error";

/**
 * Screenshots larger than this are left out of the sync payload: the
 * control plane caps evidence payloads at 2 MB, so a huge data URL would
 * only earn a 400.
 */
export const DESKTOP_SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Build a `data:` URL for a base64 screenshot, or refuse it when it does not
 * fit the limit. Returns `screenshotOmitted: true` (with no data URL) when
 * the caller had a screenshot but it was too large — the panel then syncs
 * metadata only and says so.
 */
export function resolveScreenshotDataUrl(
  screenshot: string | null,
  mime: string,
): { screenshotDataUrl: string | null; screenshotOmitted: boolean } {
  if (!screenshot) return { screenshotDataUrl: null, screenshotOmitted: false };
  const dataUrl = `data:${mime};base64,${screenshot}`;
  if (dataUrl.length > DESKTOP_SCREENSHOT_MAX_BYTES) {
    return { screenshotDataUrl: null, screenshotOmitted: true };
  }
  return { screenshotDataUrl: dataUrl, screenshotOmitted: false };
}

/**
 * Explicit sync of one checkpoint or browser proof to the control plane.
 * Sync never happens by itself — it only runs when `sync` is called from a
 * user action (the panels' "Sync to control plane" buttons).
 *
 * Workspace resolution reuses the saved connection first
 * (`connection.workspaceId`) and only then asks the server for the identity
 * and falls back to its first workspace, exactly like UsageSection's quota
 * lookup. No workspace or token is ever invented: when the control plane is
 * not connected the hook reports `usable: false` and `sync` fails with an
 * honest error instead of calling the network.
 */
export function useDesktopEvidenceSync(): {
  sync: (
    kind: DesktopEvidenceKind,
    threadId: string,
    payload: Record<string, unknown>,
  ) => Promise<DesktopEvidenceItem | null>;
  phase: DesktopSyncPhase;
  error: string | null;
  reset: () => void;
  usable: boolean;
  connection: ControlPlaneConnection;
} {
  const [connection, setConnection] = useState<ControlPlaneConnection>(() => loadConnection());
  const [phase, setPhase] = useState<DesktopSyncPhase>("idle");
  const [error, setError] = useState<string | null>(null);

  // Guards: a stale or aborted attempt must never overwrite a newer state,
  // and a sync already in flight must never start a second POST.
  const generationRef = useRef(0);
  const inFlightRef = useRef<Promise<DesktopEvidenceItem | null> | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      controllerRef.current?.abort();
    };
  }, []);

  const reset = useCallback(() => {
    generationRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setPhase("idle");
    setError(null);
  }, []);

  const sync = useCallback(
    async (
      kind: DesktopEvidenceKind,
      threadId: string,
      payload: Record<string, unknown>,
    ): Promise<DesktopEvidenceItem | null> => {
      if (inFlightRef.current) return inFlightRef.current;
      const attempt = (async (): Promise<DesktopEvidenceItem | null> => {
        const generation = generationRef.current;
        const controller = new AbortController();
        controllerRef.current = controller;
        const fresh = loadConnection();
        setConnection(fresh);
        const fail = (message: string): null => {
          if (generation !== generationRef.current) return null;
          setPhase("error");
          setError(message);
          return null;
        };
        try {
          if (!threadId.trim()) return fail("No thread is associated with this evidence.");
          if (!connectionUsable(fresh)) {
            return fail(
              "Control plane is not connected. Connect it in Settings to sync evidence.",
            );
          }
          const client = new ControlPlaneClient(targetOf(fresh));
          let workspaceId = fresh.workspaceId?.trim() ?? "";
          if (!workspaceId) {
            const identity = await client.identity(controller.signal);
            workspaceId = identity.workspaces[0]?.id ?? "";
          }
          if (!workspaceId) {
            return fail("No workspace was returned by the control plane.");
          }
          if (generation !== generationRef.current) return null;
          setPhase("syncing");
          setError(null);
          const item = await client.ingestDesktopEvidence(
            { workspaceId, threadId, kind, payload },
            controller.signal,
          );
          if (generation !== generationRef.current || controller.signal.aborted) return null;
          setPhase("done");
          setError(null);
          return item;
        } catch (cause: unknown) {
          if (generation !== generationRef.current || controller.signal.aborted) return null;
          return fail(cause instanceof Error ? cause.message : String(cause));
        } finally {
          if (controllerRef.current === controller) controllerRef.current = null;
        }
      })();
      inFlightRef.current = attempt;
      try {
        return await attempt;
      } finally {
        if (inFlightRef.current === attempt) inFlightRef.current = null;
      }
    },
    [],
  );

  return {
    sync,
    phase,
    error,
    reset,
    usable: connectionUsable(connection),
    connection,
  };
}
