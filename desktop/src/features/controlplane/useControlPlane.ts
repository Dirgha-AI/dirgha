/**
 * State for the control-plane surface: who the connection is, the live event
 * stream, the approval queue and the trace ledger.
 *
 * One subscription feeds both drawers. An approval event carries the whole
 * approval, so it is applied in place and the countdown starts the moment the
 * escalation lands ΓÇö no polling, and no second request racing the first.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  ApprovalDecision,
  ApprovalRecord,
  ControlPlaneEvent,
  ControlPlaneIdentity,
  CreateScheduleRequest,
  HealthResponse,
  PolicyRecord,
  ScheduleDto,
  SkillDto,
  TraceLedger,
  TraceRecord,
  TraceVerification,
} from "./controlPlaneContract";
import { asApproval } from "./controlPlaneContract";
import { ControlPlaneClient, ControlPlaneError, targetKey, targetOf } from "./controlPlaneClient";
import { connectionUsable, loadConnection, type ControlPlaneConnection } from "./controlPlaneConnection";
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
            [approvalId]: "The window closed before the decision was recorded. The control plane refused it (410) ΓÇö silence is refusal.",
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

/**
 * Pending means `status === "pending"` ΓÇö the one filter the Approvals tab
 * count already uses. Decided rows (approved/refused) and expired rows never
 * count needs-you work; expiry is its own status on the record, so no clock
 * check belongs in this definition.
 */
export function pendingApprovalCount(approvals: ApprovalRecord[]): number {
  return approvals.filter((approval) => approval.status === "pending").length;
}

/**
 * The sidebar needs-me signal: how many control-plane approvals are waiting
 * on this person, without opening the control-plane page.
 *
 * This is a read-only mirror of the page's wiring ΓÇö the stored connection,
 * the session probe, the wanted-or-first workspace, then the same approval
 * queue kept current by the same live-event stream ΓÇö because the sidebar
 * sits outside that page (the inspector's bundle verifier reads the stored
 * connection the same way). It never writes the connection back; the page
 * still owns saving the resolved workspace.
 *
 * The result is honest about what it does not know: while the connection is
 * unconfigured/connecting, the queue is loading, or the queue fetch errored,
 * it returns `null` and the caller must show no badge at all ΓÇö never a fake
 * zero, and never a stale count dressed up as live.
 *
 * `refreshKey` lets the shell re-read the stored connection after navigating
 * (for example after the connection was edited on the control-plane page and
 * the user came back), so the badge re-probes instead of sticking to the
 * connection it first mounted with.
 */
/**
 * The detailed form of the sidebar needs-me signal: the pending rows
 * themselves plus enough phase/loading/error state for a caller (the Agent
 * inbox) to render honest loading, unavailable, and empty states instead of
 * collapsing every unknown into the badge's `null`. `count` keeps the
 * badge's contract exactly ΓÇö `null` unless the queue is known ΓÇö and `known`
 * is that same condition spelled out for surfaces that must never render an
 * unknown queue as zero. One call owns one session, one client, and one
 * live-event subscription; the shell calls it once at App level and shares
 * the result with the sidebar (count) and the inbox (rows).
 */
export interface ControlPlanePendingApprovalsState {
  phase: ConnectionPhase;
  /** Pending approvals only, soonest expiry first (the Approvals tab order). */
  approvals: ApprovalRecord[];
  /** `null` while loading, errored, or not connected ΓÇö never a fake zero. */
  count: number | null;
  /** True only when `count`/`approvals` reflect a successfully read queue. */
  known: boolean;
  loading: boolean;
  error: ControlPlaneError | null;
}

export function useControlPlanePendingApprovalsDetail(
  refreshKey?: unknown,
): ControlPlanePendingApprovalsState {
  const [connection, setConnection] = useState<ControlPlaneConnection>(() => loadConnection());

  useEffect(() => {
    setConnection(loadConnection());
  }, [refreshKey]);

  const session = useControlPlaneSession(connection);
  const workspaces = session.identity?.workspaces ?? [];
  const workspaceId = useMemo(() => {
    if (workspaces.length === 0) return null;
    const wanted = workspaces.find((workspace) => workspace.id === connection.workspaceId);
    return (wanted ?? workspaces[0]).id;
  }, [workspaces, connection.workspaceId]);

  const key = targetKey(targetOf(connection));
  const client = useMemo(() => {
    if (session.phase !== "ready" || !workspaceId) return null;
    return new ControlPlaneClient(targetOf(connection));
    // `key` covers address, mode and token, as on the control-plane page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, session.phase, workspaceId]);

  const ready = session.phase === "ready" && client !== null;
  const [event, setEvent] = useState<ControlPlaneEvent | null>(null);
  useLiveEvents(client, workspaceId, ready, setEvent);
  const queue = useApprovalQueue(client, workspaceId, ready, event);

  const pending = queue.approvals
    .filter((approval) => approval.status === "pending")
    .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt));
  const known = ready && !queue.loading && !queue.error;
  return {
    phase: session.phase,
    approvals: pending,
    count: known ? pendingApprovalCount(queue.approvals) : null,
    known,
    loading: session.phase === "connecting" || queue.loading,
    error: session.error ?? queue.error,
  };
}

export function useControlPlanePendingApprovals(refreshKey?: unknown): number | null {
  return useControlPlanePendingApprovalsDetail(refreshKey).count;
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

export interface SchedulesState {
  schedules: ScheduleDto[];
  /**
   * True only after a list request succeeded. While false the list is
   * unknown ΓÇö loading, errored, or never requested because there is no
   * usable client ΓÇö and must not be rendered as an empty schedule list.
   */
  loaded: boolean;
  loading: boolean;
  error: ControlPlaneError | null;
  busyId: string | null;
  actionError: ControlPlaneError | null;
  creating: boolean;
  formError: ControlPlaneError | null;
  reload(): void;
  create(input: CreateScheduleRequest): Promise<boolean>;
  toggle(schedule: ScheduleDto): Promise<void>;
  remove(schedule: ScheduleDto): Promise<void>;
}

/**
 * The workspace's stored schedules, mirroring `useTraceLedger`'s list
 * lifecycle (loading/error/reload) plus the create/toggle/delete mutations
 * web's Automations section performs. `loaded` stays false until a fetch
 * succeeds, so a disconnected window can show an honest not-connected
 * panel instead of a fabricated empty list.
 */
export function useSchedules(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
): SchedulesState {
  const [schedules, setSchedules] = useState<ScheduleDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ControlPlaneError | null>(null);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<ControlPlaneError | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!client || !workspaceId || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .listSchedules(workspaceId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setSchedules(result.schedules);
        setLoaded(true);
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

  const create = useCallback(
    async (input: CreateScheduleRequest): Promise<boolean> => {
      if (!client || !workspaceId || creating) return false;
      setCreating(true);
      setFormError(null);
      try {
        const created = await client.createSchedule(workspaceId, input);
        setSchedules((rows) => [created.schedule, ...rows]);
        setLoaded(true);
        return true;
      } catch (failure) {
        setFormError(
          failure instanceof ControlPlaneError
            ? failure
            : new ControlPlaneError("unknown", String(failure)),
        );
        return false;
      } finally {
        setCreating(false);
      }
    },
    [client, workspaceId, creating],
  );

  const toggle = useCallback(
    async (schedule: ScheduleDto): Promise<void> => {
      if (!client || !workspaceId || busyId) return;
      setBusyId(schedule.id);
      setActionError(null);
      try {
        const updated = await client.updateSchedule(workspaceId, schedule.id, {
          enabled: !schedule.enabled,
        });
        setSchedules((rows) => rows.map((row) => (row.id === schedule.id ? updated.schedule : row)));
      } catch (failure) {
        setActionError(
          failure instanceof ControlPlaneError
            ? failure
            : new ControlPlaneError("unknown", String(failure)),
        );
      } finally {
        setBusyId(null);
      }
    },
    [client, workspaceId, busyId],
  );

  const remove = useCallback(
    async (schedule: ScheduleDto): Promise<void> => {
      if (!client || !workspaceId || busyId) return;
      setBusyId(schedule.id);
      setActionError(null);
      try {
        await client.deleteSchedule(workspaceId, schedule.id);
        setSchedules((rows) => rows.filter((row) => row.id !== schedule.id));
      } catch (failure) {
        setActionError(
          failure instanceof ControlPlaneError
            ? failure
            : new ControlPlaneError("unknown", String(failure)),
        );
      } finally {
        setBusyId(null);
      }
    },
    [client, workspaceId, busyId],
  );

  const reload = useCallback(() => setRevision((current) => current + 1), []);

  return {
    schedules,
    loaded,
    loading,
    error,
    busyId,
    actionError,
    creating,
    formError,
    reload,
    create,
    toggle,
    remove,
  };
}

export interface SkillsState {
  skills: SkillDto[];
  /**
   * True only after a list request succeeded. While false the list is
   * unknown ΓÇö loading, errored, or never requested because there is no
   * usable client ΓÇö and must not be rendered as an empty skill list.
   */
  loaded: boolean;
  loading: boolean;
  error: ControlPlaneError | null;
  /** Ids of skills with a scan in flight; scans for different skills may overlap. */
  scanningIds: ReadonlySet<string>;
  actionError: ControlPlaneError | null;
  reload(): void;
  scan(skill: SkillDto): Promise<void>;
}

/**
 * The workspace's control-plane skills, mirroring `useSchedules`' list
 * lifecycle (loading/error/reload, `loaded` stays false until a fetch
 * succeeds) plus the one mutation this surface offers: asking the server to
 * scan a skill. A scan updates its row in place from the returned DTO; a
 * failure (including the server's 503 when no scanner is configured)
 * surfaces in `actionError` with the server's message verbatim.
 */
export function useSkills(
  client: ControlPlaneClient | null,
  workspaceId: string | null,
  enabled: boolean,
): SkillsState {
  const [skills, setSkills] = useState<SkillDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ControlPlaneError | null>(null);
  const [scanningIds, setScanningIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<ControlPlaneError | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!client || !workspaceId || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    void client
      .listSkills(workspaceId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setSkills(result.skills);
        setLoaded(true);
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

  const scan = useCallback(
    async (skill: SkillDto): Promise<void> => {
      if (!client || !workspaceId || scanningIds.has(skill.id)) return;
      setScanningIds((current) => new Set(current).add(skill.id));
      setActionError(null);
      try {
        const updated = await client.scanSkill(workspaceId, skill.id);
        setSkills((rows) => rows.map((row) => (row.id === skill.id ? updated.skill : row)));
        setLoaded(true);
      } catch (failure) {
        setActionError(
          failure instanceof ControlPlaneError
            ? failure
            : new ControlPlaneError("unknown", String(failure)),
        );
      } finally {
        setScanningIds((current) => {
          const next = new Set(current);
          next.delete(skill.id);
          return next;
        });
      }
    },
    [client, workspaceId, scanningIds],
  );

  const reload = useCallback(() => setRevision((current) => current + 1), []);

  return {
    skills,
    loaded,
    loading,
    error,
    scanningIds,
    actionError,
    reload,
    scan,
  };
}

// --- Policies (integ side of merge; coexists with schedules/skills above) ---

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
