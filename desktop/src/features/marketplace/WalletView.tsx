/**
 * Wallet: Overview, Caps & mandates, Approvals.
 *
 * Balances are shown per currency as available / reserved / pending. A cap is
 * an admission veto within scope, not a global permission to spend. Approvals
 * bind the exact job, milestone, amount, beneficiary and accepted digest; a
 * model signature is never treated as a person's approval.
 */

import { Download, RefreshCw, Wallet as WalletIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  MarketplaceEmpty,
  MarketplaceErrorState,
  MarketplaceLoading,
  PendingOperationBanner,
  PermissionNote,
  ScreenMeta,
  StaleBanner,
  StatusBadge,
  Tabs,
  type TabItem,
} from "./MarketplaceStates";
import { downloadJson } from "./download";
import { formatDate, formatDateTime, formatMoney, humanizeToken } from "./format";
import {
  newIdempotencyKey,
  type MarketplaceApproval,
  type MarketplaceClient,
  type MarketplaceCommandResult,
  type MarketplaceError,
  type MarketplaceWallet,
} from "./marketplaceClient";
import type { MarketplaceRoute, WalletTab } from "./routes";
import { useMarketplaceResource } from "./useMarketplaceResource";
import styles from "./MarketplaceWorkspace.module.css";

export function WalletView({
  client,
  route,
  onRouteChange,
}: {
  client: MarketplaceClient;
  route: MarketplaceRoute;
  onRouteChange: (route: MarketplaceRoute) => void;
}) {
  const { t } = useTranslation();
  const activeTab: WalletTab = route.walletTab ?? "overview";
  const resource = useMarketplaceResource("wallet", () => client.wallet());
  const data = resource.data;
  const [pendingApproval, setPendingApproval] = useState<{
    approval: MarketplaceApproval;
    decision: "approve" | "reject";
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [commandResult, setCommandResult] = useState<MarketplaceCommandResult | null>(null);
  const [commandError, setCommandError] = useState<MarketplaceError | null>(null);

  const tabs: TabItem<WalletTab>[] = useMemo(
    () => [
      { id: "overview", label: t("marketplace.wallet.tab.overview", "Overview") },
      { id: "caps", label: t("marketplace.wallet.tab.caps", "Caps & mandates"), count: data?.caps.length },
      { id: "approvals", label: t("marketplace.wallet.tab.approvals", "Approvals"), count: data?.approvals.length },
    ],
    [data?.approvals.length, data?.caps.length, t],
  );

  const confirmDecision = async () => {
    if (!pendingApproval || submitting) return;
    const { approval, decision } = pendingApproval;
    setSubmitting(true);
    setCommandError(null);
    try {
      const result = await client.command({
        command: decision,
        jobId: approval.jobId,
        approvalId: approval.approvalId,
        expectedRevision: approval.revision,
        idempotencyKey: newIdempotencyKey(),
      });
      setCommandResult(result);
      setPendingApproval(null);
      resource.reload();
    } catch (error) {
      setCommandError(error as MarketplaceError);
    } finally {
      setSubmitting(false);
    }
  };

  const actionsLocked =
    submitting || commandResult?.operationStatus === "pending" || resource.phase === "loading";

  return (
    <section className={styles.view} aria-labelledby="marketplace-wallet-heading">
      <header className={styles.screenHeader}>
        <div>
          <h2 id="marketplace-wallet-heading">{t("marketplace.wallet.title", "Wallet")}</h2>
          <p>
            {t(
              "marketplace.wallet.lede",
              "Available, reserved and pending funds by currency, with the caps and approvals that govern spending.",
            )}
          </p>
        </div>
        <div className={styles.inlineActions}>
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              if (data) {
                downloadJson("marketplace-wallet-summary.json", {
                  exportedAt: new Date().toISOString(),
                  wallet: data,
                });
              }
            }}
            disabled={!data}
          >
            <Download size={14} aria-hidden="true" />
            {t("marketplace.wallet.export", "Export summary")}
          </button>
          <button
            type="button"
            className={styles.button}
            onClick={resource.reload}
            disabled={resource.phase === "loading"}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("marketplace.refresh", "Refresh")}
          </button>
        </div>
      </header>

      <ScreenMeta
        visibility="private"
        freshness={data?.freshness ?? null}
        permissions={data?.permissions ?? null}
        simulation={data?.simulation}
        railLabel={
          data
            ? t("marketplace.wallet.railChip", "Rail: {{state}}", {
                state: humanizeToken(data.railStatus.state),
              })
            : null
        }
      />

      <Tabs
        tabs={tabs}
        active={activeTab}
        onChange={(next) => onRouteChange({ section: "wallet", walletTab: next })}
        label={t("marketplace.wallet.tabsLabel", "Wallet sections")}
      />

      {resource.stale && resource.error ? (
        <StaleBanner error={resource.error} onRetry={resource.reload} />
      ) : null}

      {commandResult ? (
        <PendingOperationBanner result={commandResult} onDismiss={() => setCommandResult(null)} />
      ) : null}
      {commandError ? (
        <MarketplaceErrorState
          error={commandError}
          onRetry={commandError.retryable ? () => void confirmDecision() : undefined}
          retrying={submitting}
        />
      ) : null}

      {pendingApproval ? (
        <div className={styles.confirmPanel} role="region" aria-label={t("marketplace.wallet.confirmLabel", "Confirm approval decision")}>
          <h3>
            {pendingApproval.decision === "approve"
              ? t("marketplace.wallet.approveTitle", "Approve {{job}}", { job: pendingApproval.approval.jobTitle })
              : t("marketplace.wallet.rejectTitle", "Reject {{job}}", { job: pendingApproval.approval.jobTitle })}
          </h3>
          <p>
            {t(
              "marketplace.wallet.approveImpact",
              "{{amount}} to {{beneficiary}} for milestone {{milestone}}. The accepted terms digest is {{digest}}.",
              {
                amount: formatMoney(pendingApproval.approval.amount),
                beneficiary: pendingApproval.approval.beneficiary,
                milestone: pendingApproval.approval.milestoneTitle ?? pendingApproval.approval.milestoneId ?? "—",
                digest: pendingApproval.approval.acceptedTermsDigest || "—",
              },
            )}
          </p>
          <div className={styles.inlineActions}>
            <button
              type="button"
              className={pendingApproval.decision === "approve" ? styles.primaryButton : styles.dangerButton}
              onClick={() => void confirmDecision()}
              disabled={submitting}
            >
              {submitting
                ? t("marketplace.confirm.sending", "Sending…")
                : pendingApproval.decision === "approve"
                  ? t("marketplace.wallet.approve", "Approve")
                  : t("marketplace.wallet.reject", "Reject")}
            </button>
            <button
              type="button"
              className={styles.button}
              onClick={() => setPendingApproval(null)}
              disabled={submitting}
            >
              {t("marketplace.confirm.cancel", "Cancel")}
            </button>
          </div>
        </div>
      ) : null}

      {resource.phase === "loading" && !data ? (
        <MarketplaceLoading label={t("marketplace.wallet.loading", "Loading wallet…")} />
      ) : resource.phase === "offline" && !data && resource.error ? (
        <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
      ) : data ? (
        <>
          {resource.phase === "offline" && resource.error ? (
            <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
          ) : null}
          {activeTab === "overview" ? (
            <WalletOverview
              wallet={data}
              onOpenJob={(jobId) => onRouteChange({ section: "jobs", jobId })}
              onOpenCaps={() => onRouteChange({ section: "wallet", walletTab: "caps" })}
            />
          ) : null}
          {activeTab === "caps" ? <WalletCaps wallet={data} /> : null}
          {activeTab === "approvals" ? (
            <WalletApprovals
              wallet={data}
              locked={actionsLocked}
              onDecide={(approval, decision) => {
                setCommandError(null);
                setPendingApproval({ approval, decision });
              }}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function WalletOverview({
  wallet,
  onOpenJob,
  onOpenCaps,
}: {
  wallet: MarketplaceWallet;
  onOpenJob: (jobId: string) => void;
  onOpenCaps: () => void;
}) {
  const { t } = useTranslation();
  const empty =
    wallet.balances.length === 0 &&
    wallet.activity.length === 0 &&
    wallet.linkedJobs.length === 0;
  if (empty) {
    return (
      <MarketplaceEmpty title={t("marketplace.wallet.emptyTitle", "No wallet activity yet")} icon={<WalletIcon size={20} />}>
        <p>
          {t(
            "marketplace.wallet.emptyBody",
            "Create a wallet or connect an authorized organization wallet. No funds have been reserved.",
          )}
        </p>
        {wallet.simulation ? (
          <p className={styles.muted}>
            {t(
              "marketplace.wallet.simulationNote",
              "This wallet is connected to a simulated rail: balances are test values and no real funds move.",
            )}
          </p>
        ) : null}
      </MarketplaceEmpty>
    );
  }
  return (
    <div className={styles.stack}>
      <div className={styles.cardGrid}>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <div>
              <h4 className={styles.cardTitle}>
                {wallet.owner.displayName || wallet.owner.principalId || wallet.walletId}
              </h4>
              <p className={styles.cardSubtitle}>
                {wallet.organization ?? humanizeToken(wallet.owner.partyType)} ·{" "}
                <span className={styles.mono}>{wallet.walletId}</span>
              </p>
            </div>
            <StatusBadge status={wallet.railStatus.state} />
          </header>
          <p className={styles.muted}>
            {t("marketplace.wallet.rail", "External rail: {{label}} · checked {{at}}", {
              label: wallet.railStatus.label,
              at: formatDateTime(wallet.railStatus.checkedAt),
            })}
          </p>
          {wallet.simulation ? (
            <p className={styles.muted}>
              {t(
                "marketplace.wallet.simulationNote",
                "This wallet is connected to a simulated rail: balances are test values and no real funds move.",
              )}
            </p>
          ) : null}
        </article>
        {wallet.balances.map((balance) => (
          <article className={styles.card} key={balance.currency} data-testid="wallet-balance">
            <header className={styles.cardHeader}>
              <h4 className={styles.cardTitle}>{balance.currency}</h4>
            </header>
            <dl className={styles.kv}>
              <div>
                <dt>{t("marketplace.wallet.available", "Available")}</dt>
                <dd>{formatMoney({ amountMinor: balance.availableMinor, currency: balance.currency })}</dd>
              </div>
              <div>
                <dt>{t("marketplace.wallet.reserved", "Reserved for jobs")}</dt>
                <dd>{formatMoney({ amountMinor: balance.reservedMinor, currency: balance.currency })}</dd>
              </div>
              <div>
                <dt>{t("marketplace.wallet.pending", "Pending settlement")}</dt>
                <dd>{formatMoney({ amountMinor: balance.pendingMinor, currency: balance.currency })}</dd>
              </div>
            </dl>
          </article>
        ))}
      </div>

      <div className={styles.sectionBlock}>
        <div className={styles.sectionHeader}>
          <h3>{t("marketplace.wallet.capHealth", "Policy and cap health")}</h3>
          <button type="button" className={styles.button} onClick={onOpenCaps}>
            {t("marketplace.wallet.viewCaps", "View caps & mandates")}
          </button>
        </div>
        {wallet.caps.length === 0 ? (
          <p className={styles.muted}>
            {t("marketplace.wallet.noCapsShort", "No job mandate is set. Caps apply to future jobs only.")}
          </p>
        ) : (
          <div className={styles.cardGrid}>
            {wallet.caps.map((cap) => (
              <article className={styles.card} key={cap.capId}>
                <header className={styles.cardHeader}>
                  <h4 className={styles.cardTitle}>{humanizeToken(cap.scope)}</h4>
                  <StatusBadge status="configured" label={cap.currency} />
                </header>
                <p>
                  {t("marketplace.wallet.capRemaining", "{{remaining}} remaining of {{limit}}", {
                    remaining: formatMoney({ amountMinor: cap.remainingMinor, currency: cap.currency }),
                    limit: formatMoney({ amountMinor: cap.limitMinor, currency: cap.currency }),
                  })}
                </p>
              </article>
            ))}
          </div>
        )}
      </div>

      <div className={styles.sectionBlock}>
        <div className={styles.sectionHeader}>
          <h3>{t("marketplace.wallet.linkedJobs", "Linked jobs")}</h3>
          <span>{t("marketplace.wallet.linkedCount", "{{count}} orders", { count: wallet.linkedJobs.length })}</span>
        </div>
        {wallet.linkedJobs.length === 0 ? (
          <p className={styles.muted}>{t("marketplace.wallet.noLinkedJobs", "No jobs are linked to this wallet yet.")}</p>
        ) : (
          <div className={styles.cardGrid}>
            {wallet.linkedJobs.map((job) => (
              <article className={styles.card} key={job.jobId}>
                <header className={styles.cardHeader}>
                  <div>
                    <h4 className={styles.cardTitle}>{job.title}</h4>
                    <p className={styles.cardSubtitle}>
                      <span className={styles.mono}>{job.jobId}</span> · {formatMoney(job.amount)}
                    </p>
                  </div>
                  <StatusBadge status={job.jobState} />
                </header>
                <div className={styles.inlineActions}>
                  <button type="button" className={styles.button} onClick={() => onOpenJob(job.jobId)}>
                    {t("marketplace.wallet.inspectJob", "Inspect job")}
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      <div className={styles.sectionBlock}>
        <div className={styles.sectionHeader}>
          <h3>{t("marketplace.wallet.activity", "Recent activity")}</h3>
          <span>{t("marketplace.wallet.activityCount", "{{count}} entries", { count: wallet.activity.length })}</span>
        </div>
        {wallet.activity.length === 0 ? (
          <p className={styles.muted}>{t("marketplace.wallet.noActivity", "No wallet activity yet.")}</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className={styles.srOnly}>{t("marketplace.wallet.activityCaption", "Recent wallet activity")}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("marketplace.wallet.col.at", "At")}</th>
                  <th scope="col">{t("marketplace.wallet.col.kind", "Kind")}</th>
                  <th scope="col">{t("marketplace.wallet.col.amount", "Amount")}</th>
                  <th scope="col">{t("marketplace.wallet.col.job", "Job")}</th>
                  <th scope="col">{t("marketplace.wallet.col.description", "Description")}</th>
                  <th scope="col">{t("marketplace.wallet.col.status", "Status")}</th>
                </tr>
              </thead>
              <tbody>
                {wallet.activity.map((entry) => (
                  <tr key={entry.activityId}>
                    <td>{formatDateTime(entry.at)}</td>
                    <td>{humanizeToken(entry.kind)}</td>
                    <td>{formatMoney(entry.amount)}</td>
                    <td className={styles.mono}>{entry.jobId ?? "—"}</td>
                    <td>{entry.description}</td>
                    <td>
                      <StatusBadge status={entry.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function WalletCaps({ wallet }: { wallet: MarketplaceWallet }) {
  const { t } = useTranslation();
  if (wallet.caps.length === 0) {
    return (
      <MarketplaceEmpty title={t("marketplace.wallet.capsEmptyTitle", "No job mandate yet")}>
        <p>
          {t(
            "marketplace.wallet.capsEmptyBody",
            "Caps you set apply to future jobs; no existing order is changed implicitly.",
          )}
        </p>
      </MarketplaceEmpty>
    );
  }
  return (
    <div className={styles.cardGrid}>
      {wallet.caps.map((cap) => (
        <article className={styles.card} key={cap.capId} data-testid="wallet-cap">
          <header className={styles.cardHeader}>
            <div>
              <h4 className={styles.cardTitle}>{humanizeToken(cap.scope)}</h4>
              <p className={styles.cardSubtitle}>
                <span className={styles.mono}>{cap.capId}</span>
              </p>
            </div>
            <StatusBadge status="configured" label={cap.currency} />
          </header>
          <dl className={styles.kv}>
            <div>
              <dt>{t("marketplace.wallet.capLimit", "Limit")}</dt>
              <dd>{formatMoney({ amountMinor: cap.limitMinor, currency: cap.currency })}</dd>
            </div>
            <div>
              <dt>{t("marketplace.wallet.capRemainingLabel", "Remaining")}</dt>
              <dd>{formatMoney({ amountMinor: cap.remainingMinor, currency: cap.currency })}</dd>
            </div>
            <div>
              <dt>{t("marketplace.wallet.capCategories", "Allowed worker categories")}</dt>
              <dd>{cap.allowedWorkerCategories.length > 0 ? cap.allowedWorkerCategories.join(", ") : "—"}</dd>
            </div>
            <div>
              <dt>{t("marketplace.wallet.capJurisdictions", "Allowed jurisdictions")}</dt>
              <dd>{cap.allowedJurisdictions.length > 0 ? cap.allowedJurisdictions.join(", ") : "—"}</dd>
            </div>
            <div>
              <dt>{t("marketplace.wallet.capValid", "Valid")}</dt>
              <dd>
                {formatDate(cap.validFrom)} – {cap.validUntil ? formatDate(cap.validUntil) : t("marketplace.wallet.noExpiry", "no expiry")}
              </dd>
            </div>
            <div>
              <dt>{t("marketplace.wallet.capApprovals", "Minimum approvals")}</dt>
              <dd>{cap.minimumApprovals}</dd>
            </div>
            <div>
              <dt>{t("marketplace.wallet.capMandate", "Mandate digest")}</dt>
              <dd className={styles.mono}>{cap.mandateDigest || "—"}</dd>
            </div>
            <div>
              <dt>{t("marketplace.wallet.capPolicyRevision", "Policy revision")}</dt>
              <dd className={styles.mono}>{cap.policyRevision || "—"}</dd>
            </div>
          </dl>
        </article>
      ))}
    </div>
  );
}

function WalletApprovals({
  wallet,
  locked,
  onDecide,
}: {
  wallet: MarketplaceWallet;
  locked: boolean;
  onDecide: (approval: MarketplaceApproval, decision: "approve" | "reject") => void;
}) {
  const { t } = useTranslation();
  if (wallet.approvals.length === 0) {
    return (
      <MarketplaceEmpty title={t("marketplace.wallet.approvalsEmptyTitle", "No approvals required")}>
        <p>{t("marketplace.wallet.approvalsEmptyBody", "You have no authorized actions awaiting review.")}</p>
      </MarketplaceEmpty>
    );
  }
  const groups = new Map<string, MarketplaceApproval[]>();
  for (const approval of wallet.approvals) {
    const role = approval.requiredRole || "unspecified";
    groups.set(role, [...(groups.get(role) ?? []), approval]);
  }
  return (
    <div className={styles.stack}>
      {[...groups.entries()].map(([role, approvals]) => (
        <div className={styles.sectionBlock} key={role}>
          <div className={styles.sectionHeader}>
            <h3>{t("marketplace.wallet.approvalGroup", "Requires: {{role}}", { role: humanizeToken(role) })}</h3>
            <span>{t("marketplace.wallet.approvalCount", "{{count}} requests", { count: approvals.length })}</span>
          </div>
          <div className={styles.cardGrid}>
            {approvals.map((approval) => {
              const canDecide =
                wallet.permissions.canApprove && approval.state === "pending" && !locked;
              return (
                <article className={styles.card} key={approval.approvalId} data-testid="approval-card">
                  <header className={styles.cardHeader}>
                    <div>
                      <h4 className={styles.cardTitle}>{approval.jobTitle}</h4>
                      <p className={styles.cardSubtitle}>
                        <span className={styles.mono}>{approval.approvalId}</span> ·{" "}
                        <span className={styles.mono}>{approval.jobId}</span>
                      </p>
                    </div>
                    <StatusBadge status={approval.state} />
                  </header>
                  <dl className={styles.kv}>
                    <div>
                      <dt>{t("marketplace.wallet.approvalAmount", "Amount")}</dt>
                      <dd>{formatMoney(approval.amount)}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.wallet.approvalMilestone", "Milestone")}</dt>
                      <dd>{approval.milestoneTitle ?? approval.milestoneId ?? "—"}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.wallet.approvalRequester", "Requester")}</dt>
                      <dd>{approval.requester}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.wallet.approvalBeneficiary", "Beneficiary")}</dt>
                      <dd>{approval.beneficiary}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.wallet.approvalDigest", "Accepted terms digest")}</dt>
                      <dd className={styles.mono}>{approval.acceptedTermsDigest || "—"}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.wallet.approvalCap", "Remaining cap")}</dt>
                      <dd>
                        {formatMoney({
                          amountMinor: approval.remainingCapMinor,
                          currency: approval.amount.currency,
                        })}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.wallet.approvalExpires", "Expires")}</dt>
                      <dd>{formatDateTime(approval.expiresAt)}</dd>
                    </div>
                  </dl>
                  <ul className={styles.chipList} aria-label={t("marketplace.wallet.signatures", "Signatures")}>
                    {approval.signatures.map((signature, index) => (
                      <li key={`${signature.role}-${signature.principalId}-${index}`} className={styles.signatureRow}>
                        <span>
                          {humanizeToken(signature.role)} · {signature.principalId}
                        </span>
                        <StatusBadge status={signature.state} />
                      </li>
                    ))}
                  </ul>
                  {canDecide ? (
                    <div className={styles.inlineActions}>
                      <button
                        type="button"
                        className={styles.primaryButton}
                        onClick={() => onDecide(approval, "approve")}
                      >
                        {t("marketplace.wallet.approve", "Approve")}
                      </button>
                      <button
                        type="button"
                        className={styles.dangerButton}
                        onClick={() => onDecide(approval, "reject")}
                      >
                        {t("marketplace.wallet.reject", "Reject")}
                      </button>
                    </div>
                  ) : approval.state === "pending" ? (
                    <PermissionNote>
                      {locked
                        ? t("marketplace.wallet.approvalLocked", "An operation is pending; wait for it to settle before deciding.")
                        : t("marketplace.wallet.approvalDenied", "Approving requires the approval permission for your role.")}
                    </PermissionNote>
                  ) : null}
                </article>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
