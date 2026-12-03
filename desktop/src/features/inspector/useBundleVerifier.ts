/**
 * Verifying a pasted bundle against the control plane.
 *
 * The server signs nothing here: `/api/v1/traces/verify` recomputes the hash
 * chain and checks the Ed25519 signature over the canonical document, so the
 * answer is the real verdict for the bytes that were sent — including a
 * deliberately mutated copy, which is how the tamper case is shown. The client,
 * its error kinds and the tamper helper are the ones the trace drawer already
 * uses; only the state lives here, because the side pane is not inside the
 * control-plane page.
 */

import { useCallback, useMemo, useState } from "react";

import type { TraceVerification } from "../controlplane/controlPlaneContract";
import {
  ControlPlaneClient,
  ControlPlaneError,
  targetOf,
} from "../controlplane/controlPlaneClient";
import {
  connectionUsable,
  loadConnection,
  type ControlPlaneConnection,
} from "../controlplane/controlPlaneConnection";
import {
  tamperBundle,
  type TamperedBundle,
} from "../controlplane/tracePresentation";

export interface BundleVerifierState {
  /** False when no control-plane connection is configured, so verify cannot run. */
  configured: boolean;
  running: boolean;
  result: TraceVerification | null;
  /** Set when the verdict came from a deliberately mutated copy. */
  tampered: TamperedBundle | null;
  error: ControlPlaneError | null;
}

export interface BundleVerifier extends BundleVerifierState {
  verify(document: Record<string, unknown>, publicKeyPem: string): Promise<void>;
  verifyTampered(
    document: Record<string, unknown>,
    publicKeyPem: string,
  ): Promise<void>;
  /** Drop the last answer, for when the pasted text changes under it. */
  reset(): void;
}

type VerificationState = Omit<BundleVerifierState, "configured">;

const IDLE: VerificationState = {
  running: false,
  result: null,
  tampered: null,
  error: null,
};

export interface UseBundleVerifierOptions {
  /** Injected in tests; `undefined` reads the stored connection. */
  client?: ControlPlaneClient | null;
  /** The workspace the bundle belongs to; defaults to the stored choice. */
  workspaceId?: string | null;
}

export function useBundleVerifier(
  options: UseBundleVerifierOptions = {},
): BundleVerifier {
  const { client: injected, workspaceId: injectedWorkspace } = options;
  // Read storage once. `null` means "we were handed a client" or "there is no
  // stored connection", and the client below says which.
  const [connection] = useState<ControlPlaneConnection | null>(() =>
    injected === undefined ? loadConnection() : null,
  );
  const client = useMemo(() => {
    if (injected !== undefined) return injected;
    return connection && connectionUsable(connection)
      ? new ControlPlaneClient(targetOf(connection))
      : null;
  }, [injected, connection]);
  const workspaceId =
    injectedWorkspace !== undefined
      ? injectedWorkspace
      : (connection?.workspaceId ?? null);
  const [state, setState] = useState<VerificationState>(IDLE);

  const run = useCallback(
    async (
      document: Record<string, unknown>,
      publicKeyPem: string,
      tampered: TamperedBundle | null,
    ) => {
      if (!client) return;
      setState({ running: true, result: null, tampered, error: null });
      try {
        // The bundle's own signer key when the paste carried one; otherwise
        // the workspace's policy key, chosen by the server.
        const result = await client.verify(document, {
          ...(workspaceId ? { workspaceId } : {}),
          ...(publicKeyPem.trim() ? { publicKeyPem: publicKeyPem.trim() } : {}),
        });
        setState({ running: false, result, tampered, error: null });
      } catch (failure) {
        setState({
          running: false,
          result: null,
          tampered,
          error:
            failure instanceof ControlPlaneError
              ? failure
              : new ControlPlaneError("unknown", String(failure)),
        });
      }
    },
    [client, workspaceId],
  );

  const verify = useCallback(
    (document: Record<string, unknown>, publicKeyPem: string) =>
      run(document, publicKeyPem, null),
    [run],
  );

  const verifyTampered = useCallback(
    async (document: Record<string, unknown>, publicKeyPem: string) => {
      const tampered = tamperBundle(document);
      if (!tampered) {
        // There is nothing to alter, so there is no tampered copy to verify.
        // Say that in the pane's error slot rather than returning silently and
        // leaving a clicked button looking dead.
        setState({
          running: false,
          result: null,
          tampered: null,
          error: new ControlPlaneError(
            "unknown",
            "This record has no trace entry to alter, so there is no tampered copy to verify. Paste a bundle that has at least one entry.",
          ),
        });
        return;
      }
      await run(tampered.document, publicKeyPem, tampered);
    },
    [run],
  );

  const reset = useCallback(() => setState(IDLE), []);

  return {
    ...state,
    configured: client !== null,
    verify,
    verifyTampered,
    reset,
  };
}
