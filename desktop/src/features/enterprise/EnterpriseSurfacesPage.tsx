/**
 * Enterprise surfaces: Identity, Policy, Members, Billing, Activity, Audit log.
 *
 * Every panel renders from the injectable `EnterpriseClient` interface and
 * from nothing else. When a read fails the panel says so, offers Retry, and
 * keeps the last good answer visibly marked stale; when the control plane is
 * not configured or unreachable on the first read, no table is rendered at
 * all. Rows are never synthesized in this file.
 */

import {
  Activity as ActivityIcon,
  BadgeDollarSign,
  Building2,
  FileSearch,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Users,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";

import {
  connectionUsable,
  loadConnection,
  normalizeBaseUrl,
  type ControlPlaneConnection,
} from "../controlplane/controlPlaneConnection";
import {
  EnterpriseError,
  HttpEnterpriseClient,
  type ActivityRow,
  type AuditRow,
  type BillingSnapshot,
  type EnterpriseClient,
  type IdentitySnapshot,
  type MembersSnapshot,
  type PolicySnapshot,
} from "./enterpriseClient";
import {
  buildExport,
  saveExportFile,
  type ExportFile,
  type ExportFormat,
} from "./enterpriseExport";
import {
  useEnterpriseResource,
  type EnterpriseLoader,
  type EnterpriseResource,
} from "./useEnterpriseResource";
import { BusyButton } from "../../components/BusyButton";
import { OperationError } from "../management/OperationError";
import styles from "./EnterpriseSurfaces.module.css";

export type EnterpriseTab = "identity" | "policy" | "members" | "billing" | "activity" | "audit";

interface TabDefinition {
  id: EnterpriseTab;
  labelKey: string;
  label: string;
  icon: typeof ShieldCheck;
}

const TABS: readonly TabDefinition[] = [
  { id: "identity", labelKey: "enterprise.tab.identity", label: "Identity", icon: ShieldCheck },
  { id: "policy", labelKey: "enterprise.tab.policy", label: "Policy", icon: ScrollText },
  { id: "members", labelKey: "enterprise.tab.members", label: "Members", icon: Users },
  { id: "billing", labelKey: "enterprise.tab.billing", label: "Billing", icon: BadgeDollarSign },
  { id: "activity", labelKey: "enterprise.tab.activity", label: "Activity", icon: ActivityIcon },
  { id: "audit", labelKey: "enterprise.tab.audit", label: "Audit log", icon: FileSearch },
];

const IDENTITY_SCOPE = "identity";

const loadIdentity: EnterpriseLoader<IdentitySnapshot> = (client, _scope, signal) =>
  client.identity(signal);
const loadPolicies: EnterpriseLoader<PolicySnapshot> = (client, scope, signal) =>
  client.policies(scope, signal);
const loadMembers: EnterpriseLoader<MembersSnapshot> = (client, scope, signal) =>
  client.members(scope, signal);
const loadBilling: EnterpriseLoader<BillingSnapshot> = (client, scope, signal) =>
  client.billing(scope, signal);
const loadActivity: EnterpriseLoader<{ events: ActivityRow[] }> = (client, scope, signal) =>
  client.activity(scope, signal);
const loadAudit: EnterpriseLoader<{ entries: AuditRow[]; valid: number; invalid: number }> = (
  client,
  scope,
  signal,
) => client.auditLog(scope, signal);

export type EnterpriseLayout = "compact" | "medium" | "wide";

function layoutFor(width: number): EnterpriseLayout {
  if (width < 600) return "compact";
  if (width < 1100) return "medium";
  return "wide";
}

/**
 * The layout tier, from the window width. CSS does the wrapping; this tier
 * only decides which secondary table columns are part of the DOM at all.
 */
function useViewportLayout(): EnterpriseLayout {
  const [width, setWidth] = useState(() =>
    typeof window === "undefined" ? 1440 : window.innerWidth,
  );
  useEffect(() => {
    const onResize = (): void => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return layoutFor(width);
}

interface ViewSource {
  client: EnterpriseClient | null;
  workspaceId: string | null;
  workspaceName: string;
  identity: EnterpriseResource<IdentitySnapshot>;
  layout: EnterpriseLayout;
  /** Re-read the saved control-plane connection after the user fixes it. */
  reconnect(): void;
}

export interface EnterpriseSurfacesPageProps {
  /** Injectable client. Omit to build one from the saved control-plane connection. */
  client?: EnterpriseClient | null;
  /** Workspace to read. Omit to use the saved choice or the account's first workspace. */
  workspaceId?: string;
  /** File writer, so tests can inspect the export instead of downloading it. */
  saveFile?: (file: ExportFile) => void;
  initialTab?: EnterpriseTab;
}

export function EnterpriseSurfacesPage({
  client: clientProp,
  workspaceId: workspaceProp,
  saveFile = saveExportFile,
  initialTab = "identity",
}: EnterpriseSurfacesPageProps = {}) {
  const { t } = useTranslation();
  const [connection, setConnection] = useState<ControlPlaneConnection>(() => loadConnection());
  const [tab, setTab] = useState<EnterpriseTab>(initialTab);
  const layout = useViewportLayout();
  const tabRefs = useRef<Partial<Record<EnterpriseTab, HTMLButtonElement | null>>>({});

  const client = useMemo<EnterpriseClient | null>(() => {
    if (clientProp !== undefined) return clientProp;
    if (!connectionUsable(connection)) return null;
    return new HttpEnterpriseClient({
      baseUrl: normalizeBaseUrl(connection.baseUrl),
      authMode: connection.authMode,
      token: connection.token,
    });
  }, [clientProp, connection]);

  const identity = useEnterpriseResource(client, IDENTITY_SCOPE, loadIdentity);
  const workspaces = identity.data?.workspaces ?? [];
  const workspaceId =
    workspaceProp ?? connection.workspaceId ?? workspaces[0]?.id ?? null;
  const workspaceName = workspaces.find((entry) => entry.id === workspaceId)?.name ?? "";

  const reconnect = useCallback(() => {
    if (clientProp !== undefined) return;
    setConnection({ ...loadConnection() });
  }, [clientProp]);

  const source: ViewSource = { client, workspaceId, workspaceName, identity, layout, reconnect };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next: number | null = null;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    const id = TABS[next].id;
    setTab(id);
    tabRefs.current[id]?.focus();
  };

  return (
    <section className={styles.page} data-layout={layout} aria-labelledby="enterprise-title">
      <header className={styles.pageHeader}>
        <div>
          <h1 id="enterprise-title">{t("enterprise.title", "Enterprise")}</h1>
          <p>
            {t(
              "enterprise.description",
              "Identity, policy, members, billing, activity and audit for one workspace, read from the control plane this desktop is connected to.",
            )}
          </p>
        </div>
        <div className={styles.connectionChip} data-connected={client !== null}>
          <Building2 size={14} />
          <span>
            {client === null
              ? t("enterprise.notConnected", "No control-plane connection")
              : workspaceName || workspaceId || t("enterprise.connected", "Control plane connected")}
          </span>
        </div>
      </header>

      <div className={styles.tabs} role="tablist" aria-label={t("enterprise.tabs", "Enterprise surfaces")}>
        {TABS.map((entry, index) => {
          const Icon = entry.icon;
          const active = tab === entry.id;
          return (
            <button
              key={entry.id}
              ref={(node) => {
                tabRefs.current[entry.id] = node;
              }}
              type="button"
              role="tab"
              id={`enterprise-tab-${entry.id}`}
              aria-selected={active}
              aria-controls={`enterprise-panel-${entry.id}`}
              tabIndex={active ? 0 : -1}
              data-active={active}
              onClick={() => setTab(entry.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              <Icon size={14} />
              {t(entry.labelKey, entry.label)}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`enterprise-panel-${tab}`}
        aria-labelledby={`enterprise-tab-${tab}`}
        className={styles.panel}
      >
        {tab === "identity" ? (
          <IdentityView source={source} />
        ) : tab === "policy" ? (
          <PolicyView source={source} />
        ) : tab === "members" ? (
          <MembersView source={source} />
        ) : tab === "billing" ? (
          <BillingView source={source} />
        ) : tab === "activity" ? (
          <ActivityView source={source} saveFile={saveFile} />
        ) : (
          <AuditView source={source} saveFile={saveFile} />
        )}
      </div>

      {client === null && clientProp === undefined ? (
        <p className={styles.dim}>
          {t(
            "enterprise.connectHint",
            "Open the Control plane page, enter the address and token, then come back: every panel here reads through that same connection.",
          )}
        </p>
      ) : (
        <p className={styles.dim}>
          {t(
            "enterprise.sourceNote",
            "Every row is an API answer; nothing on this page is generated locally. When a read fails, the panel keeps the last answer marked stale and offers Retry.",
          )}
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Shared states
// ---------------------------------------------------------------------------

function LoadingLine({ children }: { children: ReactNode }) {
  return (
    <p className={styles.loading} role="status">
      {children}
    </p>
  );
}

function EmptyLine({ children }: { children: ReactNode }) {
  return <p className={styles.empty}>{children}</p>;
}

function OfflineNotice({
  title,
  detail,
  onRetry,
  permissionDenied = false,
  retrying = false,
}: {
  title: string;
  detail: string;
  onRetry?: () => void;
  permissionDenied?: boolean;
  retrying?: boolean;
}) {
  return (
    <div data-testid="enterprise-offline">
      <OperationError
        error={detail}
        title={title}
        permissionDenied={permissionDenied}
        onRetry={onRetry}
        retrying={retrying}
      />
    </div>
  );
}

function StaleBanner({ error, onRetry }: { error: EnterpriseError | null; onRetry: () => void }) {
  const { t } = useTranslation();
  if (error?.kind === "forbidden" || error?.kind === "unauthorized") {
    return (
      <OperationError
        error={error}
        permissionDenied
        permissionExplanation={t(
          "enterprise.stalePermissionBody",
          "Ask a workspace administrator to grant the required permission. Your last successful response is retained below; it may not include newer changes.",
        )}
      />
    );
  }
  return (
    <div className={styles.stale} role="status" data-testid="enterprise-stale">
      <p>
        <strong>{t("enterprise.staleTitle", "Showing the last successful read.")}</strong>{" "}
        {error?.message ??
          t("enterprise.staleBody", "The control plane did not answer just now, so these rows may be out of date.")}
      </p>
      <button className={styles.secondaryButton} type="button" onClick={onRetry}>
        <RefreshCw size={14} />
        {t("enterprise.retry", "Retry")}
      </button>
    </div>
  );
}

interface ViewShellProps<T> {
  title: string;
  resource: EnterpriseResource<T>;
  source: ViewSource;
  /** False for Identity, which needs the connection but not a workspace. */
  requiresWorkspace?: boolean;
  children: (data: T) => ReactNode;
}

function ViewShell<T>({
  title,
  resource,
  source,
  requiresWorkspace = true,
  children,
}: ViewShellProps<T>) {
  const { t } = useTranslation();

  if (source.client === null) {
    return (
      <OfflineNotice
        title={t("enterprise.offline.noConnectionTitle", "{{view}} is offline: no control-plane connection", {
          view: title,
        })}
        detail={t(
          "enterprise.offline.noConnectionBody",
          "This desktop has no usable control-plane address and token, so there is nothing to read. No rows are shown rather than sample ones.",
        )}
        onRetry={source.reconnect}
        permissionDenied={source.identity.error?.kind === "forbidden"}
        retrying={source.identity.phase === "loading"}
      />
    );
  }

  if (resource.phase === "offline" && resource.data === null) {
    return (
      <OfflineNotice
        title={t("enterprise.offline.title", "{{view}} could not be read", { view: title })}
        detail={
          resource.error?.message ??
          t("enterprise.offline.body", "The control plane did not answer. Nothing is shown rather than guessing.")
        }
        onRetry={resource.reload}
        permissionDenied={resource.error?.kind === "forbidden" || resource.error?.kind === "unauthorized"}
      />
    );
  }

  if (requiresWorkspace && source.workspaceId === null) {
    if (source.identity.phase === "offline") {
      return (
        <OfflineNotice
          title={t("enterprise.offline.workspaceTitle", "{{view}} has no workspace to read", { view: title })}
          detail={
            source.identity.error?.message ??
            t(
              "enterprise.offline.workspaceBody",
              "Workspace membership could not be read from the control plane, so this view cannot start.",
            )
          }
          onRetry={source.identity.reload}
          permissionDenied={source.identity.error?.kind === "forbidden" || source.identity.error?.kind === "unauthorized"}
        />
      );
    }
    if (source.identity.phase === "ready") {
      return (
        <EmptyLine>
          {t(
            "enterprise.offline.noWorkspace",
            "This account belongs to no workspace, so {{view}} has nothing to show.",
            { view: title },
          )}
        </EmptyLine>
      );
    }
    return (
      <LoadingLine>
        {t("enterprise.offline.readingWorkspace", "Reading your workspace membership…")}
      </LoadingLine>
    );
  }

  if (resource.data === null) {
    if (resource.phase === "loading" || resource.phase === "unconfigured") {
      return (
        <LoadingLine>
          {t("enterprise.loading", "Reading {{view}} from the control plane…", { view: title })}
        </LoadingLine>
      );
    }
    return (
      <OfflineNotice
        title={t("enterprise.offline.title", "{{view}} could not be read", { view: title })}
        detail={resource.error?.message ?? t("enterprise.offline.body", "The control plane did not answer.")}
        onRetry={resource.reload}
        permissionDenied={resource.error?.kind === "forbidden" || resource.error?.kind === "unauthorized"}
      />
    );
  }

  return (
    <>
      {resource.data !== null ? (
        <div className={styles.viewActions}>
          <BusyButton
            className={styles.secondaryButton}
            busy={resource.phase === "loading"}
            busyLabel={t("enterprise.refreshing", "Refreshing…")}
            onAsync={resource.reload}
          >
            <RefreshCw size={13} />
            {t("enterprise.refresh", "Refresh")}
          </BusyButton>
        </div>
      ) : null}
      {resource.stale ? <StaleBanner error={resource.error} onRetry={resource.reload} /> : null}
      {children(resource.data)}
    </>
  );
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

function Table({ caption, head, children }: { caption: string; head: ReactNode; children: ReactNode }) {
  return (
    <table className={styles.table}>
      <caption className={styles.srOnly}>{caption}</caption>
      <thead>{head}</thead>
      <tbody>{children}</tbody>
    </table>
  );
}

function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <code className={styles.mono} title={title}>
      {children}
    </code>
  );
}

function shortHash(value: string): string {
  return value.length > 14 ? `${value.slice(0, 10)}…${value.slice(-4)}` : value;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

function providerLabel(
  key: keyof IdentitySnapshot["providers"],
  offered: boolean,
  translate: (key: string, fallback: string) => string,
): string {
  const name = key === "password"
    ? translate("enterprise.identity.passwordProvider", "Password")
    : key === "oidc" ? "SSO (OIDC)" : key === "github" ? "GitHub" : "Google";
  const availability = offered
    ? translate("enterprise.identity.providerOffered", "offered")
    : translate("enterprise.identity.providerNotOffered", "not offered");
  return `${name}: ${availability}`;
}

function IdentityView({ source }: { source: ViewSource }) {
  const { t } = useTranslation();
  const resource = useEnterpriseResource(source.client, IDENTITY_SCOPE, loadIdentity);

  return (
    <ViewShell
      title={t("enterprise.tab.identity", "Identity")}
      resource={resource}
      source={source}
      requiresWorkspace={false}
    >
      {(data) => (
        <div className={styles.stack}>
          <section className={styles.card} aria-labelledby="identity-account">
            <h2 id="identity-account">{t("enterprise.identity.account", "Account")}</h2>
            <dl className={styles.facts}>
              <dt>{t("enterprise.identity.email", "Email")}</dt>
              <dd>{data.user.email}</dd>
              <dt>{t("enterprise.identity.name", "Name")}</dt>
              <dd>{data.user.name ?? t("enterprise.identity.noName", "not set")}</dd>
              <dt>{t("enterprise.identity.mfa", "Multi-factor")}</dt>
              <dd>
                {data.mfa.enabled
                  ? t("enterprise.identity.mfaOn", "Enabled · {{count}} recovery codes left", {
                      count: data.mfa.recoveryCodesRemaining,
                    })
                  : t("enterprise.identity.mfaOff", "Not enabled")}
              </dd>
              <dt>{t("enterprise.identity.sso", "Sign-in providers")}</dt>
              <dd>
                <ul className={styles.inlineList}>
                  {(Object.keys(data.providers) as Array<keyof IdentitySnapshot["providers"]>).map(
                    (key) => (
                      <li key={key}>{providerLabel(key, data.providers[key], t)}</li>
                    ),
                  )}
                </ul>
              </dd>
            </dl>
          </section>

          <section className={styles.card} aria-labelledby="identity-workspaces">
            <h2 id="identity-workspaces">{t("enterprise.identity.workspaces", "Workspaces")}</h2>
            {data.workspaces.length === 0 ? (
              <EmptyLine>{t("enterprise.identity.noWorkspaces", "This account belongs to no workspace.")}</EmptyLine>
            ) : (
              <Table
                caption={t("enterprise.identity.workspacesCaption", "Workspaces this account can see")}
                head={
                  <tr>
                    <th scope="col">{t("enterprise.identity.workspace", "Workspace")}</th>
                    <th scope="col">{t("enterprise.identity.role", "Role")}</th>
                    {source.layout !== "compact" ? (
                      <th scope="col">{t("enterprise.identity.workspaceId", "Workspace id")}</th>
                    ) : null}
                  </tr>
                }
              >
                {data.workspaces.map((workspace) => (
                  <tr key={workspace.id}>
                    <td>{workspace.name}</td>
                    <td>{workspace.role ?? t("enterprise.identity.roleUnknown", "not reported")}</td>
                    {source.layout !== "compact" ? (
                      <td>
                        <Mono>{workspace.id}</Mono>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </Table>
            )}
          </section>
        </div>
      )}
    </ViewShell>
  );
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

function PolicyView({ source }: { source: ViewSource }) {
  const { t } = useTranslation();
  const resource = useEnterpriseResource(source.client, source.workspaceId, loadPolicies);

  return (
    <ViewShell title={t("enterprise.tab.policy", "Policy")} resource={resource} source={source}>
      {(data) => {
        const active = data.policies.filter((policy) => policy.status === "signed").length;
        const drafts = data.policies.length - active;
        const rules = data.policies.reduce((total, policy) => total + policy.ruleCount, 0);
        return (
          <div className={styles.stack}>
            <p className={styles.summary} role="status">
              {t("enterprise.policy.summary", "{{active}} signed · {{drafts}} draft · {{rules}} tool rules", {
                active,
                drafts,
                rules,
              })}
            </p>
            {data.policies.length === 0 ? (
              <EmptyLine>
                {t(
                  "enterprise.policy.empty",
                  "This workspace has no policy manifests yet. Signed manifests are what the gate enforces.",
                )}
              </EmptyLine>
            ) : (
              <Table
                caption={t("enterprise.policy.caption", "Policy manifests in this workspace")}
                head={
                  <tr>
                    <th scope="col">{t("enterprise.policy.name", "Policy")}</th>
                    <th scope="col">{t("enterprise.policy.status", "Status")}</th>
                    <th scope="col">{t("enterprise.policy.rules", "Tool rules")}</th>
                    {source.layout !== "compact" ? (
                      <>
                        <th scope="col">{t("enterprise.policy.frameworks", "Frameworks")}</th>
                        <th scope="col">{t("enterprise.policy.signed", "Signed")}</th>
                      </>
                    ) : null}
                  </tr>
                }
              >
                {data.policies.map((policy) => (
                  <tr key={policy.id}>
                    <td>{policy.name}</td>
                    <td>
                      {policy.status === "signed"
                        ? t("enterprise.policy.signedState", "Signed · enforced")
                        : t("enterprise.policy.draftState", "Draft · not enforced")}
                    </td>
                    <td>{policy.ruleCount}</td>
                    {source.layout !== "compact" ? (
                      <>
                        <td>{policy.frameworks.length ? policy.frameworks.join(", ") : "—"}</td>
                        <td>{policy.signedAt ?? "—"}</td>
                      </>
                    ) : null}
                  </tr>
                ))}
              </Table>
            )}
          </div>
        );
      }}
    </ViewShell>
  );
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

function MembersView({ source }: { source: ViewSource }) {
  const { t } = useTranslation();
  const resource = useEnterpriseResource(source.client, source.workspaceId, loadMembers);

  return (
    <ViewShell title={t("enterprise.tab.members", "Members")} resource={resource} source={source}>
      {(data) => (
        <div className={styles.stack}>
          {data.seats ? (
            <p className={styles.summary} role="status">
              {data.seats.limit === null
                ? t("enterprise.members.seatsOpen", "{{used}} seats in use", { used: data.seats.used })
                : t("enterprise.members.seats", "{{used}} of {{limit}} seats in use", {
                    used: data.seats.used,
                    limit: data.seats.limit,
                  })}
            </p>
          ) : null}

          {data.members.length === 0 ? (
            <EmptyLine>{t("enterprise.members.empty", "This workspace has no members.")}</EmptyLine>
          ) : (
            <Table
              caption={t("enterprise.members.caption", "Members of this workspace")}
              head={
                <tr>
                  <th scope="col">{t("enterprise.members.email", "Email")}</th>
                  <th scope="col">{t("enterprise.members.role", "Role")}</th>
                  <th scope="col">{t("enterprise.members.state", "State")}</th>
                  {source.layout !== "compact" ? (
                    <th scope="col">{t("enterprise.members.joined", "Member since")}</th>
                  ) : null}
                </tr>
              }
            >
              {data.members.map((member) => (
                <tr key={member.userId}>
                  <td>{member.email}</td>
                  <td>{member.role}</td>
                  <td>{t("enterprise.members.active", "Active")}</td>
                  {source.layout !== "compact" ? <td>{member.joinedAt}</td> : null}
                </tr>
              ))}
            </Table>
          )}

          <section className={styles.card} aria-labelledby="members-invites">
            <h2 id="members-invites">{t("enterprise.members.invites", "Pending invitations")}</h2>
            {data.invites === null ? (
              <p className={styles.dim}>
                {t(
                  "enterprise.members.invitesForbidden",
                  "Pending invitations need an admin role to read; nothing is shown for them here.",
                )}
              </p>
            ) : data.invites.length === 0 ? (
              <EmptyLine>{t("enterprise.members.noInvites", "No pending invitations.")}</EmptyLine>
            ) : (
              <Table
                caption={t("enterprise.members.invitesCaption", "Pending invitations to this workspace")}
                head={
                  <tr>
                    <th scope="col">{t("enterprise.members.email", "Email")}</th>
                    <th scope="col">{t("enterprise.members.role", "Role")}</th>
                    <th scope="col">{t("enterprise.members.state", "State")}</th>
                    {source.layout !== "compact" ? (
                      <th scope="col">{t("enterprise.members.expires", "Expires")}</th>
                    ) : null}
                  </tr>
                }
              >
                {data.invites.map((invite) => (
                  <tr key={invite.id}>
                    <td>{invite.email}</td>
                    <td>{invite.role}</td>
                    <td>{t("enterprise.members.pending", "Pending")}</td>
                    {source.layout !== "compact" ? <td>{invite.expiresAt}</td> : null}
                  </tr>
                ))}
              </Table>
            )}
          </section>
        </div>
      )}
    </ViewShell>
  );
}

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

function money(amountMinor: number, currency: string): string {
  const amount = (amountMinor / 100).toFixed(2);
  return `${currency.toUpperCase()} ${amount}`;
}

function BillingView({ source }: { source: ViewSource }) {
  const { t } = useTranslation();
  const resource = useEnterpriseResource(source.client, source.workspaceId, loadBilling);

  return (
    <ViewShell title={t("enterprise.tab.billing", "Billing")} resource={resource} source={source}>
      {(data) => (
        <div className={styles.stack}>
          <section className={styles.card} aria-labelledby="billing-plan">
            <h2 id="billing-plan">{t("enterprise.billing.plan", "Plan")}</h2>
            <dl className={styles.facts}>
              <dt>{t("enterprise.billing.planName", "Plan")}</dt>
              <dd>{data.plan}</dd>
              <dt>{t("enterprise.billing.status", "Status")}</dt>
              <dd>{data.status}</dd>
              <dt>{t("enterprise.billing.paid", "Paid access")}</dt>
              <dd>{data.hasPaidAccess ? t("enterprise.billing.paidYes", "Yes") : t("enterprise.billing.paidNo", "No")}</dd>
              <dt>{t("enterprise.billing.provider", "Provider")}</dt>
              <dd>{data.provider ?? t("enterprise.billing.noProvider", "none configured")}</dd>
              <dt>{t("enterprise.billing.expires", "Expires")}</dt>
              <dd>{data.expiresAt ?? t("enterprise.billing.noExpiry", "no expiry recorded")}</dd>
            </dl>
          </section>

          <section className={styles.card} aria-labelledby="billing-usage">
            <h2 id="billing-usage">{t("enterprise.billing.usage", "Usage")}</h2>
            <p className={styles.summary} role="status">
              {t("enterprise.billing.usageLine", "{{used}} of {{limit}} used · {{remaining}} remaining", {
                used: data.usage.used,
                limit: data.usage.limit,
                remaining: data.usage.remaining,
              })}
            </p>
          </section>

          <section className={styles.card} aria-labelledby="billing-invoices">
            <h2 id="billing-invoices">{t("enterprise.billing.invoices", "Invoices")}</h2>
            {data.invoices.length === 0 ? (
              <EmptyLine>{t("enterprise.billing.noInvoices", "No billing orders recorded.")}</EmptyLine>
            ) : (
              <Table
                caption={t("enterprise.billing.invoicesCaption", "Billing orders for this workspace")}
                head={
                  <tr>
                    <th scope="col">{t("enterprise.billing.invoice", "Invoice")}</th>
                    <th scope="col">{t("enterprise.billing.amount", "Amount")}</th>
                    <th scope="col">{t("enterprise.billing.status", "Status")}</th>
                    {source.layout !== "compact" ? (
                      <>
                        <th scope="col">{t("enterprise.billing.provider", "Provider")}</th>
                        <th scope="col">{t("enterprise.billing.created", "Created")}</th>
                      </>
                    ) : null}
                  </tr>
                }
              >
                {data.invoices.map((invoice) => (
                  <tr key={invoice.id}>
                    <td>
                      <Mono>{invoice.id}</Mono>
                    </td>
                    <td>{money(invoice.amountMinor, invoice.currency)}</td>
                    <td>
                      {invoice.status} · {invoice.kind}
                    </td>
                    {source.layout !== "compact" ? (
                      <>
                        <td>{invoice.provider}</td>
                        <td>{invoice.createdAt}</td>
                      </>
                    ) : null}
                  </tr>
                ))}
              </Table>
            )}
          </section>
        </div>
      )}
    </ViewShell>
  );
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

function activityRows(events: ActivityRow[]): Array<Record<string, unknown>> {
  return events.map((event) => ({ ...event }));
}

function ActivityView({ source, saveFile }: { source: ViewSource; saveFile: (file: ExportFile) => void }) {
  const { t } = useTranslation();
  const resource = useEnterpriseResource(source.client, source.workspaceId, loadActivity);
  const exportRows = useCallback(
    (format: ExportFormat, rows: Array<Record<string, unknown>>) => {
      saveFile(
        buildExport("activity", format, rows, {
          workspaceName: source.workspaceName || "workspace",
          generatedAt: new Date(),
        }),
      );
    },
    [saveFile, source.workspaceName],
  );

  return (
    <ViewShell title={t("enterprise.tab.activity", "Activity")} resource={resource} source={source}>
      {(data) => (
        <div className={styles.stack}>
          <div className={styles.toolbar}>
            <span className={styles.summary} role="status">
              {t("enterprise.activity.count", "{{count}} recent runs", { count: data.events.length })}
            </span>
            <ExportButtons
              disabled={data.events.length === 0}
              onExport={(format: ExportFormat) => exportRows(format, activityRows(data.events))}
            />
          </div>
          {data.events.length === 0 ? (
            <EmptyLine>{t("enterprise.activity.empty", "No runs have been recorded in this workspace.")}</EmptyLine>
          ) : (
            <Table
              caption={t("enterprise.activity.caption", "Recent runs in this workspace")}
              head={
                <tr>
                  <th scope="col">{t("enterprise.activity.when", "When")}</th>
                  <th scope="col">{t("enterprise.activity.title", "Run")}</th>
                  <th scope="col">{t("enterprise.activity.outcome", "Outcome")}</th>
                  {source.layout !== "compact" ? (
                    <>
                      <th scope="col">{t("enterprise.activity.actor", "Actor")}</th>
                      <th scope="col">{t("enterprise.activity.trace", "Trace")}</th>
                    </>
                  ) : null}
                </tr>
              }
            >
              {data.events.map((event) => (
                <tr key={event.id}>
                  <td>{event.createdAt}</td>
                  <td>{event.title}</td>
                  <td>{event.outcome ?? t("enterprise.activity.noOutcome", "not recorded")}</td>
                  {source.layout !== "compact" ? (
                    <>
                      <td>{event.createdBy}</td>
                      <td>{event.traceId ? <Mono>{shortHash(event.traceId)}</Mono> : "—"}</td>
                    </>
                  ) : null}
                </tr>
              ))}
            </Table>
          )}
        </div>
      )}
    </ViewShell>
  );
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

function auditRows(entries: AuditRow[]): Array<Record<string, unknown>> {
  return entries.map((entry) => ({ ...entry }));
}

function matchesAudit(entry: AuditRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [entry.id, entry.source, entry.traceId, entry.chainHead, entry.verificationReason ?? ""]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

function AuditView({ source, saveFile }: { source: ViewSource; saveFile: (file: ExportFile) => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const resource = useEnterpriseResource(source.client, source.workspaceId, loadAudit);
  const exportRows = useCallback(
    (format: ExportFormat, rows: Array<Record<string, unknown>>) => {
      saveFile(
        buildExport("audit-log", format, rows, {
          workspaceName: source.workspaceName || "workspace",
          generatedAt: new Date(),
        }),
      );
    },
    [saveFile, source.workspaceName],
  );

  return (
    <ViewShell title={t("enterprise.tab.audit", "Audit log")} resource={resource} source={source}>
      {(data) => {
        const visible = data.entries.filter((entry) => matchesAudit(entry, query));
        return (
          <div className={styles.stack}>
            <div className={styles.toolbar}>
              <label className={styles.search}>
                <span>{t("enterprise.audit.search", "Search the audit log")}</span>
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t("enterprise.audit.searchPlaceholder", "id, source, trace or chain head")}
                />
              </label>
              <span className={styles.summary} role="status">
                {t("enterprise.audit.counts", "{{valid}} valid · {{invalid}} invalid · {{shown}} shown", {
                  valid: data.valid,
                  invalid: data.invalid,
                  shown: visible.length,
                })}
              </span>
              <ExportButtons
                disabled={visible.length === 0}
                onExport={(format) => exportRows(format, auditRows(visible))}
              />
            </div>
            {data.entries.length === 0 ? (
              <EmptyLine>{t("enterprise.audit.empty", "No audit traces have been recorded in this workspace.")}</EmptyLine>
            ) : visible.length === 0 ? (
              <EmptyLine>
                {t("enterprise.audit.noMatches", "No audit entries match “{{query}}”.", { query })}
              </EmptyLine>
            ) : (
              <Table
                caption={t("enterprise.audit.caption", "Audit traces in this workspace")}
                head={
                  <tr>
                    <th scope="col">{t("enterprise.audit.when", "When")}</th>
                    <th scope="col">{t("enterprise.audit.source", "Source")}</th>
                    <th scope="col">{t("enterprise.audit.entries", "Entries")}</th>
                    <th scope="col">{t("enterprise.audit.verdict", "Verdict")}</th>
                    {source.layout !== "compact" ? (
                      <>
                        <th scope="col">{t("enterprise.audit.reason", "Reason")}</th>
                        <th scope="col">{t("enterprise.audit.chain", "Chain head")}</th>
                      </>
                    ) : null}
                  </tr>
                }
              >
                {visible.map((entry) => (
                  <tr key={entry.id}>
                    <td>{entry.createdAt}</td>
                    <td>{entry.source}</td>
                    <td>{entry.entryCount}</td>
                    <td>
                      {entry.valid
                        ? t("enterprise.audit.valid", "valid")
                        : t("enterprise.audit.invalid", "invalid")}
                    </td>
                    {source.layout !== "compact" ? (
                      <>
                        <td>{entry.verificationReason ?? "—"}</td>
                        <td>
                          <Mono title={entry.chainHead}>{shortHash(entry.chainHead)}</Mono>
                        </td>
                      </>
                    ) : null}
                  </tr>
                ))}
              </Table>
            )}
          </div>
        );
      }}
    </ViewShell>
  );
}

function ExportButtons({
  disabled,
  onExport,
}: {
  disabled: boolean;
  onExport: (format: ExportFormat) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.exportButtons}>
      <button
        className={styles.secondaryButton}
        type="button"
        disabled={disabled}
        onClick={() => onExport("json")}
      >
        {t("enterprise.exportJson", "Export JSON")}
      </button>
      <button
        className={styles.secondaryButton}
        type="button"
        disabled={disabled}
        onClick={() => onExport("csv")}
      >
        {t("enterprise.exportCsv", "Export CSV")}
      </button>
    </div>
  );
}
