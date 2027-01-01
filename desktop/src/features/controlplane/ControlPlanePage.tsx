import { Activity, PlugZap, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { nextTabIndex } from "../../components/rovingTabs";
import { ControlPlaneClient, targetOf, targetKey } from "./controlPlaneClient";
import {
  EMPTY_CONNECTION,
  connectionUsable,
  forgetConnection,
  loadConnection,
  normalizeBaseUrl,
  saveConnection,
  type ControlPlaneConnection,
} from "./controlPlaneConnection";
import type { ControlPlaneEvent } from "./controlPlaneContract";
import { useApprovalQueue, useControlPlaneSession, useLiveEvents, usePolicyList, useTraceLedger } from "./useControlPlane";
import { ApprovalsPanel } from "./ApprovalsPanel";
import { PoliciesPanel } from "./PoliciesPanel";
import { TracesPanel } from "./TracesPanel";
import { ConnectionPanel } from "./ConnectionPanel";
import { WorkspaceAutomationsPanel } from "../automations/workspace/WorkspaceAutomationsPanel";
import { controlPlaneAutomationsClient } from "../automations/workspace/workspaceAutomationsClient";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./ControlPlane.module.css";

type Tab = "approvals" | "traces" | "policies" | "automations";
const TABS: readonly Tab[] = ["approvals", "traces", "policies", "automations"];

export function ControlPlanePage() {
  const { t } = useTranslation();
  const [connection, setConnection] = useState<ControlPlaneConnection>(() => loadConnection());
  const [tab, setTab] = useState<Tab>("approvals");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = nextTabIndex(event.key, index, TABS.length);
    const nextTab = next === null ? undefined : TABS[next];
    if (next === null || nextTab === undefined) return;
    event.preventDefault();
    setTab(nextTab);
    tabRefs.current[next]?.focus();
  };
  const [setupOpen, setSetupOpen] = useState(() => !connectionUsable(loadConnection()));
  const [event, setEvent] = useState<ControlPlaneEvent | null>(null);

  const session = useControlPlaneSession(connection);
  const workspaces = session.identity?.workspaces ?? [];
  const workspaceId = useMemo(() => {
    if (workspaces.length === 0) return null;
    const wanted = workspaces.find((workspace) => workspace.id === connection.workspaceId);
    return (wanted ?? workspaces[0]).id;
  }, [workspaces, connection.workspaceId]);
  const workspace = workspaces.find((entry) => entry.id === workspaceId) ?? null;

  const key = targetKey(targetOf(connection));
  const client = useMemo(() => {
    if (session.phase !== "ready" || !workspaceId) return null;
    return new ControlPlaneClient(targetOf(connection));
    // `key` covers address, mode and token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, session.phase, workspaceId]);

  const automationsClient = useMemo(
    () => (client ? controlPlaneAutomationsClient(client) : null),
    [client],
  );
  const ready = session.phase === "ready" && client !== null;
  const live = useLiveEvents(client, workspaceId, ready, setEvent);
  const queue = useApprovalQueue(client, workspaceId, ready, live.event);
  const ledger = useTraceLedger(client, workspaceId, ready, live.event);
  const policies = usePolicyList(client, workspaceId, ready, live.event);

  // Remember the workspace the drawer is showing, so reopening the app returns
  // to the same queue instead of the first membership.
  useEffect(() => {
    if (!workspaceId || connection.workspaceId === workspaceId) return;
    const next = { ...connection, workspaceId };
    setConnection(next);
    saveConnection(next);
  }, [workspaceId, connection]);

  const applyConnection = useCallback((next: ControlPlaneConnection) => {
    saveConnection(next);
    setConnection(next);
    setSetupOpen(false);
  }, []);

  const pendingCount = queue.approvals.filter((approval) => approval.status === "pending").length;
  const traceCount = ledger.ledger?.counts.total ?? 0;
  const policyCount = policies.policies.length;

  const status = connectionStatusLabel(session.phase, t);

  return (
    <section className={`${page.page} ${styles.widePage}`} aria-labelledby="cp-title">
      <header className={page.pageHeader}>
        <div>
          <h1 id="cp-title">{t("controlPlane.title", "Control plane")}</h1>
          <p>
            {t(
              "controlPlane.description",
              "Tool-call approvals and offline trace verification, read from the Dirgha control plane this machine runs — not from a browser tab.",
            )}
          </p>
        </div>
        <div className={page.headerActions}>
          <span className={styles.statusChip} data-phase={session.phase}>
            <Activity size={13} />
            {status}
          </span>
          {workspaces.length > 1 ? (
            <label className={styles.workspacePicker}>
              <span className={styles.srOnly}>{t("controlPlane.workspace", "Workspace")}</span>
              <select
                value={workspaceId ?? ""}
                onChange={(event) => {
                  const next = { ...connection, workspaceId: event.target.value };
                  saveConnection(next);
                  setConnection(next);
                }}
              >
                {workspaces.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => setSetupOpen((current) => !current)}
            aria-expanded={setupOpen}
          >
            <PlugZap size={14} />
            {t("controlPlane.connection.button", "Connection")}
          </button>
        </div>
      </header>

      <div className={page.contextBar}>
        <strong className={styles.mono}>
          {connection.authMode === "session"
            ? t("controlPlane.origin", "this origin")
            : normalizeBaseUrl(connection.baseUrl) || t("controlPlane.originUnset", "no address")}
        </strong>
        <span>
          {session.identity
            ? t("controlPlane.signedIn", "signed in as {{email}}", {
                email: session.identity.user.email,
              })
            : t("controlPlane.notSignedIn", "not signed in")}
          {ready
            ? ` · ${live.stream === "live" ? t("controlPlane.streamLive", "live events") : live.stream === "reconnecting" ? t("controlPlane.streamReconnecting", "events reconnecting") : t("controlPlane.streamOff", "events off")}`
            : ""}
          {workspace ? ` · ${workspace.name}` : ""}
        </span>
      </div>

      {setupOpen ? (
        <ConnectionPanel
          connection={connection}
          busy={session.phase === "connecting"}
          onSave={applyConnection}
          onForget={() => {
            forgetConnection();
            setConnection({ ...EMPTY_CONNECTION });
            setSetupOpen(true);
          }}
          onClose={connectionUsable(connection) ? () => setSetupOpen(false) : undefined}
        />
      ) : null}

      {session.phase === "unconfigured" ? (
        <div className={styles.emptyState}>
          <ShieldCheck size={22} strokeWidth={1.6} />
          <h2>{t("controlPlane.unconfiguredTitle", "No control plane connection yet")}</h2>
          <p>
            {t(
              "controlPlane.unconfiguredBody",
              "Start the control plane on this machine (PORT=4100), mint a drg_live_ token, and paste it into the connection panel above.",
            )}
          </p>
          <pre className={styles.command}>
            <code>cd deploy/compose && docker compose up -d --build</code>
          </pre>
          <p className={styles.dim}>
            {t(
              "controlPlane.unconfiguredHint",
              "Then mint a drg_live_ token with POST /api/v1/tokens and paste it into the connection panel above.",
            )}
          </p>
        </div>
      ) : session.phase === "connecting" ? (
        <p className={styles.loading} role="status">
          {t("controlPlane.connecting", "Reaching {{url}}…", {
            url: normalizeBaseUrl(connection.baseUrl) || t("controlPlane.origin", "this origin"),
          })}
        </p>
      ) : session.phase === "unreachable" ? (
        <div className={styles.failure} role="alert">
          <h2>{t("controlPlane.unreachableTitle", "The control plane is not answering")}</h2>
          <p>
            {session.error?.message ??
              t(
                "controlPlane.unreachableBody",
                "Nothing is listening at that address. Start the control plane, then try again.",
              )}
          </p>
          <div className={page.formActions}>
            <button className={page.secondaryButton} type="button" onClick={session.refresh}>
              <RefreshCw size={14} />
              {t("controlPlane.retry", "Try again")}
            </button>
            <button
              className={page.secondaryButton}
              type="button"
              onClick={() => setSetupOpen(true)}
            >
              {t("controlPlane.changeAddress", "Change address")}
            </button>
          </div>
          <p className={styles.dim}>
            {t(
              "controlPlane.offlineNote",
              "Everything else in the workbench keeps working: sessions, files, the terminal, and settings do not depend on this connection.",
            )}
          </p>
        </div>
      ) : session.phase === "unauthorized" ? (
        <div className={styles.failure} role="alert">
          <h2>{t("controlPlane.unauthorizedTitle", "The credential was rejected (401)")}</h2>
          <p>
            {t(
              "controlPlane.unauthorizedBody",
              "The address answered, but this token is not valid for it. Mint a drg_live_ token for this workspace in the console and paste it again.",
            )}
          </p>
          <button className={page.secondaryButton} type="button" onClick={() => setSetupOpen(true)}>
            {t("controlPlane.changeToken", "Change credential")}
          </button>
        </div>
      ) : session.phase === "error" ? (
        <div className={styles.failure} role="alert">
          <h2>{t("controlPlane.errorTitle", "The control plane answered with an error")}</h2>
          <p>{session.error?.message ?? "Unknown failure."}</p>
          <button className={page.secondaryButton} type="button" onClick={session.refresh}>
            <RefreshCw size={14} />
            {t("controlPlane.retry", "Try again")}
          </button>
        </div>
      ) : (
        <>
          <div className={styles.tabs} role="tablist">
            <button
              ref={(node) => {
                tabRefs.current[0] = node;
              }}
              type="button"
              role="tab"
              aria-selected={tab === "approvals"}
              tabIndex={tab === "approvals" ? 0 : -1}
              data-active={tab === "approvals"}
              onClick={() => setTab("approvals")}
              onKeyDown={(event) => onTabKeyDown(event, 0)}
            >
              {t("controlPlane.tab.approvals", "Approvals")}
              <span className={styles.tabCount} data-tone={pendingCount > 0 ? "escalate" : undefined}>
                {pendingCount}
              </span>
            </button>
            <button
              ref={(node) => {
                tabRefs.current[1] = node;
              }}
              type="button"
              role="tab"
              aria-selected={tab === "traces"}
              tabIndex={tab === "traces" ? 0 : -1}
              data-active={tab === "traces"}
              onClick={() => setTab("traces")}
              onKeyDown={(event) => onTabKeyDown(event, 1)}
            >
              {t("controlPlane.tab.traces", "Traces")}
              <span className={styles.tabCount}>{traceCount}</span>
            </button>
            <button
              ref={(node) => {
                tabRefs.current[2] = node;
              }}
              type="button"
              role="tab"
              aria-selected={tab === "policies"}
              tabIndex={tab === "policies" ? 0 : -1}
              data-active={tab === "policies"}
              onClick={() => setTab("policies")}
              onKeyDown={(event) => onTabKeyDown(event, 2)}
            >
              {t("controlPlane.tab.policies", "Policies")}
              <span className={styles.tabCount}>{policyCount}</span>
            </button>
            <button
              ref={(node) => {
                tabRefs.current[3] = node;
              }}
              type="button"
              role="tab"
              aria-selected={tab === "automations"}
              tabIndex={tab === "automations" ? 0 : -1}
              data-active={tab === "automations"}
              onClick={() => setTab("automations")}
              onKeyDown={(event) => onTabKeyDown(event, 3)}
            >
              {t("controlPlane.tab.automations", "Automations")}
            </button>
          </div>

          {tab === "approvals" ? (
            <ApprovalsPanel
              approvals={queue.approvals}
              offsetMs={queue.offsetMs}
              loading={queue.loading}
              error={queue.error}
              deciding={queue.deciding}
              notices={queue.notices}
              stream={live.stream}
              onDecide={(approvalId, decision) => void queue.decide(approvalId, decision)}
              onReload={queue.reload}
            />
          ) : tab === "traces" ? (
            <TracesPanel ledger={ledger} />
          ) : tab === "policies" ? (
            <PoliciesPanel list={policies} />
          ) : (
            <WorkspaceAutomationsPanel
              client={automationsClient}
              workspaceId={workspaceId}
              workspaceName={workspace?.name ?? null}
            />
          )}
        </>
      )}
    </section>
  );
}

function connectionStatusLabel(
  phase: ReturnType<typeof useControlPlaneSession>["phase"],
  t: (key: string, fallback: string) => string,
): string {
  switch (phase) {
    case "ready":
      return t("controlPlane.status.ready", "Connected");
    case "connecting":
      return t("controlPlane.status.connecting", "Connecting…");
    case "unreachable":
      return t("controlPlane.status.unreachable", "Unreachable");
    case "unauthorized":
      return t("controlPlane.status.unauthorized", "Unauthorized");
    case "unconfigured":
      return t("controlPlane.status.unconfigured", "Not configured");
    default:
      return t("controlPlane.status.error", "Error");
  }
}
