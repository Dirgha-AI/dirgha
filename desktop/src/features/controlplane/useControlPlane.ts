/**
 * State for the control-plane surface: who the connection is, the live event
 * stream, the approval queue and the trace ledger.
 *
 * One subscription feeds both drawers. An approval event carries the whole
 * approval, so it is applied in place and the countdown starts the moment the
 * escalation lands — no polling, and no second request racing the first.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  ApprovalDecision,
  ApprovalRecord,
  ControlPlaneEvent,
  ControlPlaneIdentity,
  EvidenceBundleDetail,
  EvidenceBundleSummary,
  HealthResponse,
  PolicyRecord,
  StackHealth,
  TraceLedger,
  TraceRecord,
  TraceVerification,
} from "./controlPlaneContract";
import { asApproval } from "./controlPlaneContract";
import { ControlPlaneClient, ControlPlaneError, targetKey, targetOf } from "./controlPlaneClient";
import { connectionUsable, type ControlPlaneConnection } from "./controlPlaneConnection";
import { serverOffset } from "./approvalWindow";
import type { StreamState } from "./sseStream";
import { tamperBundle, type TamperedBundle } from "./tracePresentation";

export type ConnectionPhase =
  | "unconfigured"
  | "connecting"
  | "ready"
  | "unreachable"
  | "unauthorized"
  | "error";

export interface ControlPlaneSession {
  phase: ConnectionPhase;
  identity: ControlPlaneIdentity | null;
  health: HealthResponse | null;
  error: ControlPlaneError | null;
  refresh(): void;
}

export function useControlPlaneSession(connection: ControlPlaneConnection): ControlPlaneSession {
  const [phase, setPhase] = useState<ConnectionPhase>(
    connectionUsable(connection) ? "connecting" : "unconfigured",
  );
  const [identity, setIdentity] = useState<ControlPlaneIdentity | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [revision, setRevision] = useState(0);
  const target = useMemo(() => targetOf(connection), [connection]);
  const key = targetKey(target);

  useEffect(() => {
    if (!connectionUsable(connection)) {
      setPhase("unconfigured");
      setIdentity(null);
      setHealth(null);
      setError(null);
      return;
    }
    const client = new ControlPlaneClient(target);
    const controller = new AbortController();
    let cancelled = false;
    setPhase("connecting");
    setError(null);
    void (async () => {
      try {
        const probe = await client.health(controller.signal);
        if (cancelled) return;
        setHealth(probe);
        try {
          const me = await client.identity(controller.signal);
          if (cancelled) return;
          setIdentity(me);
          setPhase("ready");
        } catch (authError) {
          if (cancelled) return;
          setIdentity(null);
          if (authError instanceof ControlPlaneError) {
            setError(authError);
            setPhase(authError.kind === "unauthorized" ? "unauthorized" : "error");
          } else {
            setPhase("error");
          }
        }
      } catch (probeError) {
        if (cancelled) return;
        setIdentity(null);
        setHealth(null);
        const failure =
          probeError instanceof ControlPlaneError
            ? probeError
            : new ControlPlaneError("unknown", String(probeError));
        setError(failure);
        setPhase(failure.kind === "unreachable" ? "unreachable" : "error");
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
    // `key` covers baseUrl, mode and token; `connection` supplies the object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revision]);

  const refresh = useCallback(() => setRevision((current) => current + 1), []);

  return { phase, identity, health, error, refresh };
}

export interface LiveEvents {
  event: ControlPlaneEvent | null;
  stream: StreamState;
}

/**
 * One SSE subscription per workspace. A handler kept in a ref means an event
 * consumer re-rendering never tears the stream down and reconnects.
 */
export function useLiveEvents(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
  onEvent: (event: ControlPlaneEvent) => void,
): LiveEvents {
  const [event, setEvent] = useState<ControlPlaneEvent | null>(null);
  const [stream, setStream] = useState<StreamState>("off");
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    if (!client || !workspaceId || !enabled) {
      setStream("off");
      return;
    }
    const stop = client.subscribeEvents(
      workspaceId,
      (incoming) => {
        setEvent(incoming);
        handler.current(incoming);
      },
      setStream,
    );
    return stop;
  }, [client, workspaceId, enabled]);

  return { event, stream };
}

export interface ApprovalQueueState {
  approvals: ApprovalRecord[];
  /** Server clock minus local clock, from the newest list or decision. */
  offsetMs: number;
  loading: boolean;
  error: ControlPlaneError | null;
  deciding: Record<string, ApprovalDecision | undefined>;
  /** A stated outcome per approval: why a decision failed, or that it expired. */
  notices: Record<string, string | undefined>;
  reload(): void;
  decide(approvalId: string, decision: ApprovalDecision): Promise<void>;
}

function upsert(rows: ApprovalRecord[], next: ApprovalRecord): ApprovalRecord[] {
  const existing = rows.findIndex((row) => row.id === next.id);
  if (existing === -1) return [next, ...rows];
  const copy = [...rows];
  copy[existing] = next;
  return copy;
}

export function useApprovalQueue(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
  event: ControlPlaneEvent | null,
): ApprovalQueueState {
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [offsetMs, setOffsetMs] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [deciding, setDeciding] = useState<Record<string, ApprovalDecision | undefined>>({});
  const [notices, setNotices] = useState<Record<string, string | undefined>>({});
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!client || !workspaceId || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .approvals(workspaceId, controller.signal)
      .then((queue) => {
        if (cancelled) return;
        setApprovals(queue.approvals);
        setOffsetMs(serverOffset(queue.serverTime));
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ControlPlaneError) setError(failure);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, enabled, revision]);

  useEffect(() => {
    if (!event || !event.type.startsWith("approval.")) return;
    const approval = asApproval(event.payload);
    if (!approval) return;
    setApprovals((rows) => upsert(rows, approval));
    setOffsetMs((current) => current || serverOffset(event.createdAt));
  }, [event]);

  const decide = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      if (!client) return;
      setDeciding((rows) => ({ ...rows, [approvalId]: decision }));
      setNotices((rows) => ({ ...rows, [approvalId]: undefined }));
      try {
        const decided = await client.decide(approvalId, decision);
        setApprovals((rows) => upsert(rows, decided));
        setNotices((rows) => ({
          ...rows,
          [approvalId]: `${decision === "approve" ? "Approved" : "Refused"} and signed.`,
        }));
      } catch (failure) {
        const known = failure instanceof ControlPlaneError ? failure : null;
        if (known?.kind === "expired") {
          setApprovals((rows) =>
            rows.map((row) =>
              row.id === approvalId ? { ...row, status: "expired", secondsRemaining: 0 } : row,
            ),
          );
          setNotices((rows) => ({
            ...rows,
            [approvalId]: "The window closed before the decision was recorded. The control plane refused it (410) — silence is refusal.",
          }));
        } else {
          setNotices((rows) => ({
            ...rows,
            [approvalId]: known ? known.message : String(failure),
          }));
        }
      } finally {
        setDeciding((rows) => {
          const copy = { ...rows };
          delete copy[approvalId];
          return copy;
        });
      }
    },
    [client],
  );

  const reload = useCallback(() => setRevision((current) => current + 1), []);

  return { approvals, offsetMs, loading, error, deciding, notices, reload, decide };
}

export interface TraceVerificationState {
  running: boolean;
  result: TraceVerification | null;
  /** Set when this verdict came from a deliberately mutated copy. */
  tampered: TamperedBundle | null;
  error: ControlPlaneError | null;
}

export interface TraceLedgerState {
  ledger: TraceLedger | null;
  loading: boolean;
  error: ControlPlaneError | null;
  selected: TraceRecord | null;
  detailLoading: boolean;
  detailError: ControlPlaneError | null;
  selectedId: string | null;
  verification: TraceVerificationState;
  reload(): void;
  select(traceId: string | null): void;
  verify(document: Record<string, unknown>, publicKeyPem: string): Promise<void>;
  verifyTampered(document: Record<string, unknown>, publicKeyPem: string): Promise<void>;
}

const IDLE_VERIFICATION: TraceVerificationState = {
  running: false,
  result: null,
  tampered: null,
  error: null,
};

export function useTraceLedger(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
  event: ControlPlaneEvent | null,
): TraceLedgerState {
  const [ledger, setLedger] = useState<TraceLedger | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<TraceRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<ControlPlaneError | null>(null);
  const [verification, setVerification] = useState<TraceVerificationState>(IDLE_VERIFICATION);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!client || !workspaceId || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .traces(workspaceId, controller.signal)
      .then((next) => {
        if (cancelled) return;
        setLedger(next);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ControlPlaneError) setError(failure);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, enabled, revision]);

  // A new ledger row is worth fetching: the event payload is a summary, and the
  // drawer shows the whole signed bundle.
  useEffect(() => {
    if (!event) return;
    if (event.type === "trace.ingested" || event.type === "demo.completed") {
      setRevision((current) => current + 1);
    }
  }, [event]);

  const select = useCallback(
    (traceId: string | null) => {
      setSelectedId(traceId);
      setVerification(IDLE_VERIFICATION);
      setSelected((current) => (current?.id === traceId ? current : null));
      setDetailError(null);
      if (!traceId || !client) return;
      const controller = new AbortController();
      setDetailLoading(true);
      void client
        .trace(traceId, controller.signal)
        .then((trace) => setSelected(trace))
        .catch((failure: unknown) => {
          if (failure instanceof ControlPlaneError) setDetailError(failure);
        })
        .finally(() => setDetailLoading(false));
    },
    [client],
  );

  const runVerification = useCallback(
    async (
      document: Record<string, unknown>,
      publicKeyPem: string,
      tampered: TamperedBundle | null,
    ) => {
      if (!client || !workspaceId) return;
      setVerification({ running: true, result: null, tampered, error: null });
      try {
        // The bundle's own signer key: a stored trace verifies offline against
        // the key it was ingested with, not against whatever key the workspace
        // happens to hold now.
        const result = await client.verify(document, { workspaceId, publicKeyPem });
        setVerification({ running: false, result, tampered, error: null });
      } catch (failure) {
        setVerification({
          running: false,
          result: null,
          tampered,
          error: failure instanceof ControlPlaneError ? failure : null,
        });
      }
    },
    [client, workspaceId],
  );

  const verify = useCallback(
    async (document: Record<string, unknown>, publicKeyPem: string) => {
      await runVerification(document, publicKeyPem, null);
    },
    [runVerification],
  );

  const verifyTampered = useCallback(
    async (document: Record<string, unknown>, publicKeyPem: string) => {
      const tampered = tamperBundle(document);
      if (!tampered) {
        // There is nothing to alter, so there is no tampered copy to verify.
        // Say so in the verification slot rather than returning silently and
        // leaving a clicked button looking dead.
        setVerification({
          running: false,
          result: null,
          tampered: null,
          error: new ControlPlaneError(
            "unknown",
            "This record has no trace entry to alter, so there is no tampered copy to verify.",
          ),
        });
        return;
      }
      await runVerification(tampered.document, publicKeyPem, tampered);
    },
    [runVerification],
  );

  const reload = useCallback(() => setRevision((current) => current + 1), []);

  return {
    ledger,
    loading,
    error,
    selected,
    detailLoading,
    detailError,
    selectedId,
    verification,
    reload,
    select,
    verify,
    verifyTampered,
  };
}

export interface PolicyListState {
  policies: PolicyRecord[];
  loading: boolean;
  error: ControlPlaneError | null;
  reload(): void;
}

/**
 * The workspace's policy manifests. Signed policies are the active rules;
 * drafts are listed as drafts and never presented as enforced. A policy event
 * reloads the list the same way a trace event reloads the ledger.
 */
export function usePolicyList(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
  event: ControlPlaneEvent | null,
): PolicyListState {
  const [policies, setPolicies] = useState<PolicyRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!client || !workspaceId || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .policies(workspaceId, controller.signal)
      .then((next) => {
        if (cancelled) return;
        setPolicies(next.policies);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ControlPlaneError) setError(failure);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, enabled, revision]);

  useEffect(() => {
    if (!event) return;
    if (event.type.startsWith("policy.")) {
      setRevision((current) => current + 1);
    }
  }, [event]);

  const reload = useCallback(() => setRevision((current) => current + 1), []);

  return { policies, loading, error, reload };
}

export interface EvidenceBundlesState {
  bundles: EvidenceBundleSummary[];
  loading: boolean;
  error: ControlPlaneError | null;
  reload(): void;
}

/**
 * Stored canonical evidence bundles for the workspace — the audit-export
 * surface. An `evidence.ingested` event reloads the list. Until the first
 * load lands the list is empty with `loading` set; a failed load surfaces the
 * named error, never a fabricated bundle.
 */
export function useEvidenceBundles(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
  event: ControlPlaneEvent | null,
): EvidenceBundlesState {
  const [bundles, setBundles] = useState<EvidenceBundleSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!client || !workspaceId || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .evidenceBundles(workspaceId, controller.signal)
      .then((next) => {
        if (cancelled) return;
        setBundles(next.bundles);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ControlPlaneError) setError(failure);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, enabled, revision]);

  useEffect(() => {
    if (!event) return;
    if (event.type === "evidence.ingested") {
      setRevision((current) => current + 1);
    }
  }, [event]);

  const reload = useCallback(() => setRevision((current) => current + 1), []);

  return { bundles, loading, error, reload };
}

export interface EvidenceBundleState {
  bundle: EvidenceBundleDetail | null;
  loading: boolean;
  error: ControlPlaneError | null;
}

/** One stored bundle's canonical document, fetched on selection. */
export function useEvidenceBundle(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  bundleId: string | null,
  enabled: boolean,
): EvidenceBundleState {
  const [bundle, setBundle] = useState<EvidenceBundleDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);

  useEffect(() => {
    if (!client || !workspaceId || !bundleId || !enabled) {
      setBundle(null);
      setError(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .evidenceBundle(bundleId, workspaceId, controller.signal)
      .then((next) => {
        if (cancelled) return;
        setBundle(next);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ControlPlaneError) setError(failure);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, bundleId, enabled]);

  return { bundle, loading, error };
}

export interface StackHealthState {
  health: StackHealth | null;
  loading: boolean;
  error: ControlPlaneError | null;
  reload(): void;
}

/**
 * The stack-health projection: module/policy/artifact state projected from
 * the stack lockfile the control plane was pointed at. `health.stack` is null
 * with the reason named in `health.unknowns` when no lock is readable — the
 * UI must render that as an explicit unknown, not as a healthy stack.
 */
export function useStackHealth(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
): StackHealthState {
  const [health, setHealth] = useState<StackHealth | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!client || !workspaceId || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .stackHealth(workspaceId, controller.signal)
      .then((next) => {
        if (cancelled) return;
        setHealth(next);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ControlPlaneError) setError(failure);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, enabled, revision]);

  const reload = useCallback(() => setRevision((current) => current + 1), []);

  return { health, loading, error, reload };
}
