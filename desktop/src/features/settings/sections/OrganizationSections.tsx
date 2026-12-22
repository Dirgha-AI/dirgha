/**
 * The five Organization settings sections that used to be honest placeholders
 * (DESK-01): Policy, Members, Billing, Activity and Audit log.
 *
 * Each renders a real read from the control plane through the app's existing
 * connection — `GET /api/v1/policies`, `.../members`, `/api/v1/billing/status`,
 * `/api/v1/runs` and `/api/v1/traces`. There is no demo data: an unconfigured
 * app says so, a refusal names the refusal, an empty workspace says the list
 * is empty, and a populated read renders exactly the rows the server returned.
 * All five are read-only here; the screens do not offer a control the backend
 * cannot honour.
 */

import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionProps } from "../settingsSections";
import page from "../../management/ManagementWorkspace.module.css";
import styles from "../../management/ManagementWorkspace.module.css";
import { shortHash } from "../../controlplane/tracePresentation";
import { useControlPlaneSettingsResource } from "./useControlPlaneSettingsResource";

type Translate = ReturnType<typeof useTranslation>["t"];

function SectionBody({
  section,
  state,
  error,
  reload,
  t,
  children,
}: {
  section: string;
  state: string;
  error: string | null;
  reload(): void;
  t: Translate;
  children?: ReactNode;
}) {
  if (state === "loading") {
    return (
      <p className={styles.note} role="status" data-settings-state="loading">
        {t("settings.organization.loading", "Reading from the control plane…")}
      </p>
    );
  }
  if (state === "error") {
    return (
      <div role="alert" data-settings-state="error">
        <p className={styles.note}>{error}</p>
        <button className={page.secondaryButton} type="button" onClick={reload}>
          <RefreshCw size={14} />
          {t("settings.organization.retry", "Try again")}
        </button>
      </div>
    );
  }
  if (state === "unconfigured") {
    return (
      <p className={styles.note} data-settings-state="unconfigured">
        {t(
          "settings.organization.unconfigured",
          "No control plane is configured for this app yet. Connect one in Connection settings to read this section.",
        )}
      </p>
    );
  }
  return (
    <div data-settings-state="ready" data-settings-section={section}>
      {children}
    </div>
  );
}

export function PolicySection(_props: SettingsSectionProps) {
  const { t } = useTranslation();
  const resource = useControlPlaneSettingsResource((client, workspaceId, signal) =>
    client.policies(workspaceId, signal),
  );
  const policies = resource.data?.policies ?? [];
  return (
    <section className={styles.section} data-settings-backing="control-plane">
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.policy", "Policy")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.policy.description",
          "Policy manifests the control plane holds for this workspace. A signed manifest is the one enforced; a draft is not active yet. This page is read-only.",
        )}
      </p>
      <SectionBody
        section="policy"
        state={resource.state}
        error={resource.error}
        reload={resource.reload}
        t={t}
      >
        {policies.length === 0 ? (
          <p className={styles.note} data-settings-empty="policy">
            {t(
              "settings.policy.empty",
              "No policy manifests are stored for this workspace yet. Drafts and signatures are published outside Settings.",
            )}
          </p>
        ) : (
          <table className={styles.usageTable}>
            <thead>
              <tr>
                <th scope="col">{t("settings.policy.name", "Name")}</th>
                <th scope="col">{t("settings.policy.status", "Status")}</th>
                <th scope="col">{t("settings.policy.manifest", "Manifest")}</th>
                <th scope="col">{t("settings.policy.signedBy", "Signed by")}</th>
                <th scope="col">{t("settings.policy.rules", "Rules")}</th>
                <th scope="col">{t("settings.policy.expires", "Expires")}</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((policy) => (
                <tr key={policy.id} data-settings-policy={policy.id}>
                  <td>{policy.name}</td>
                  <td>{policy.status}</td>
                  <td>{policy.manifestVersion ?? "—"}</td>
                  <td>
                    {policy.signerFingerprint
                      ? shortHash(policy.signerFingerprint)
                      : "—"}
                  </td>
                  <td>{policy.rules.length}</td>
                  <td>{policy.expires ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SectionBody>
    </section>
  );
}

export function MembersSection(_props: SettingsSectionProps) {
  const { t } = useTranslation();
  const resource = useControlPlaneSettingsResource((client, workspaceId, signal) =>
    client.members(workspaceId, signal),
  );
  const members = resource.data ?? [];
  return (
    <section className={styles.section} data-settings-backing="control-plane">
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.members", "Members")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.members.description",
          "Who belongs to this workspace and the role they hold, read from the control plane. Inviting and changing roles are admin actions in the Enterprise workspace, not here.",
        )}
      </p>
      <SectionBody
        section="members"
        state={resource.state}
        error={resource.error}
        reload={resource.reload}
        t={t}
      >
        {members.length === 0 ? (
          <p className={styles.note} data-settings-empty="members">
            {t(
              "settings.members.empty",
              "The control plane returned no members for this workspace.",
            )}
          </p>
        ) : (
          <table className={styles.usageTable}>
            <thead>
              <tr>
                <th scope="col">{t("settings.members.email", "Email")}</th>
                <th scope="col">{t("settings.members.role", "Role")}</th>
                <th scope="col">{t("settings.members.joined", "Joined")}</th>
              </tr>
            </thead>
            <tbody>
              {members.map((member) => (
                <tr key={member.userId} data-settings-member={member.userId}>
                  <td>{member.email || member.userId}</td>
                  <td>{member.role}</td>
                  <td>{member.createdAt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SectionBody>
    </section>
  );
}

export function BillingSection(_props: SettingsSectionProps) {
  const { t } = useTranslation();
  const resource = useControlPlaneSettingsResource((client, workspaceId, signal) =>
    client.billingStatus(workspaceId, signal),
  );
  const billing = resource.data;
  return (
    <section className={styles.section} data-settings-backing="control-plane">
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.billing", "Billing")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.billing.description",
          "Plan, entitlement and order history the control plane holds for this workspace. Checkout and cancellation happen in the Enterprise workspace; this page only reads.",
        )}
      </p>
      <SectionBody
        section="billing"
        state={resource.state}
        error={resource.error}
        reload={resource.reload}
        t={t}
      >
        {billing ? (
          <>
            <table className={styles.usageTable}>
              <tbody>
                <tr>
                  <th scope="row">{t("settings.billing.plan", "Plan")}</th>
                  <td>{billing.plan}</td>
                </tr>
                <tr>
                  <th scope="row">{t("settings.billing.status", "Status")}</th>
                  <td>{billing.status}</td>
                </tr>
                <tr>
                  <th scope="row">{t("settings.billing.provider", "Provider")}</th>
                  <td>{billing.provider || "—"}</td>
                </tr>
                <tr>
                  <th scope="row">{t("settings.billing.expires", "Expires")}</th>
                  <td>{billing.expiresAt ?? "—"}</td>
                </tr>
                <tr>
                  <th scope="row">
                    {t("settings.billing.paidAccess", "Paid access")}
                  </th>
                  <td>{billing.hasPaidAccess ? t("settings.billing.yes", "Yes") : t("settings.billing.no", "No")}</td>
                </tr>
                {billing.entitlement ? (
                  <tr>
                    <th scope="row">
                      {t("settings.billing.providerStatus", "Provider status")}
                    </th>
                    <td>{billing.entitlement.providerStatus || "—"}</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
            {billing.orders.length === 0 ? (
              <p className={styles.note} data-settings-empty="billing-orders">
                {t(
                  "settings.billing.ordersEmpty",
                  "No billing orders are recorded for this workspace.",
                )}
              </p>
            ) : (
              <table className={styles.usageTable}>
                <thead>
                  <tr>
                    <th scope="col">{t("settings.billing.order", "Order")}</th>
                    <th scope="col">{t("settings.billing.amount", "Amount")}</th>
                    <th scope="col">{t("settings.billing.orderStatus", "Status")}</th>
                    <th scope="col">{t("settings.billing.created", "Created")}</th>
                  </tr>
                </thead>
                <tbody>
                  {billing.orders.map((order) => (
                    <tr key={order.id} data-settings-order={order.id}>
                      <td>{order.kind || order.id}</td>
                      <td>
                        {(order.amountMinor / 100).toFixed(2)} {order.currency}
                      </td>
                      <td>{order.status}</td>
                      <td>{order.createdAt}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        ) : null}
      </SectionBody>
    </section>
  );
}

export function ActivitySection(_props: SettingsSectionProps) {
  const { t } = useTranslation();
  const resource = useControlPlaneSettingsResource((client, workspaceId, signal) =>
    client.runs(workspaceId, signal),
  );
  const runs = resource.data?.runs ?? [];
  const counts = resource.data?.counts ?? null;
  return (
    <section className={styles.section} data-settings-backing="control-plane">
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.activity", "Activity")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.activity.description",
          "Recent run records the control plane holds for this workspace, with their recorded outcome and actor. This page is read-only.",
        )}
      </p>
      <SectionBody
        section="activity"
        state={resource.state}
        error={resource.error}
        reload={resource.reload}
        t={t}
      >
        {counts ? (
          <p className={styles.note} data-settings-activity-counts="">
            {t(
              "settings.activity.counts",
              "{{total}} runs · {{passing}} passing · {{failing}} failing",
              { total: counts.total, passing: counts.passing, failing: counts.failing },
            )}
          </p>
        ) : null}
        {runs.length === 0 ? (
          <p className={styles.note} data-settings-empty="activity">
            {t(
              "settings.activity.empty",
              "No runs are recorded for this workspace yet. A run arrives when a session submits verdicts to the control plane.",
            )}
          </p>
        ) : (
          <table className={styles.usageTable}>
            <thead>
              <tr>
                <th scope="col">{t("settings.activity.title", "Run")}</th>
                <th scope="col">{t("settings.activity.outcome", "Outcome")}</th>
                <th scope="col">{t("settings.activity.verdicts", "Verdicts")}</th>
                <th scope="col">{t("settings.activity.actor", "Actor")}</th>
                <th scope="col">{t("settings.activity.created", "Created")}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id} data-settings-run={run.id}>
                  <td>{run.title}</td>
                  <td>{run.outcome}</td>
                  <td>
                    {t(
                      "settings.activity.verdictCounts",
                      "{{pass}} pass · {{fail}} fail · {{skip}} skip · {{blocked}} blocked",
                      run.counts as unknown as Record<string, number>,
                    )}
                  </td>
                  <td>{run.createdBy || "—"}</td>
                  <td>{run.createdAt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SectionBody>
    </section>
  );
}

export function AuditLogSection(_props: SettingsSectionProps) {
  const { t } = useTranslation();
  const resource = useControlPlaneSettingsResource((client, workspaceId, signal) =>
    client.traces(workspaceId, signal),
  );
  const ledger = resource.data;
  const traces = ledger?.traces ?? [];
  return (
    <section className={styles.section} data-settings-backing="control-plane">
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.auditLog", "Audit log")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.auditLog.description",
          "Signed trace bundles the control plane stores for this workspace, each with the validity recorded at ingest. Open a trace in the Enterprise workspace to re-verify it and export it; this page only reads.",
        )}
      </p>
      <SectionBody
        section="audit-log"
        state={resource.state}
        error={resource.error}
        reload={resource.reload}
        t={t}
      >
        {ledger ? (
          <p className={styles.note} data-settings-audit-counts="">
            {t(
              "settings.auditLog.counts",
              "{{total}} traces · {{valid}} valid · {{invalid}} invalid",
              {
                total: ledger.counts.total,
                valid: ledger.counts.valid,
                invalid: ledger.counts.invalid,
              },
            )}
          </p>
        ) : null}
        {traces.length === 0 ? (
          <p className={styles.note} data-settings-empty="audit-log">
            {t(
              "settings.auditLog.empty",
              "No audit traces are stored for this workspace yet.",
            )}
          </p>
        ) : (
          <table className={styles.usageTable}>
            <thead>
              <tr>
                <th scope="col">{t("settings.auditLog.created", "Created")}</th>
                <th scope="col">{t("settings.auditLog.source", "Source")}</th>
                <th scope="col">{t("settings.auditLog.entries", "Entries")}</th>
                <th scope="col">{t("settings.auditLog.chain", "Chain")}</th>
                <th scope="col">{t("settings.auditLog.signer", "Signer")}</th>
              </tr>
            </thead>
            <tbody>
              {traces.map((trace) => (
                <tr key={trace.id} data-settings-trace={trace.id}>
                  <td>{trace.createdAt}</td>
                  <td>{trace.source}</td>
                  <td>{trace.entryCount}</td>
                  <td>
                    {trace.valid
                      ? t("settings.auditLog.valid", "valid")
                      : t("settings.auditLog.invalid", "invalid")}
                  </td>
                  <td>
                    {trace.signerFingerprint
                      ? shortHash(trace.signerFingerprint)
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SectionBody>
    </section>
  );
}
