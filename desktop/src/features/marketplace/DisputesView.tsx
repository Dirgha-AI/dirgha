/**
 * Disputes: scoped cases with parties, appointed neutral resolver, affected
 * milestone and amount, claims and counterclaims, private evidence grants,
 * proposed allocation, approvals and resolution operation status.
 */

import { ArrowLeft, Gavel, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  MarketplaceEmpty,
  MarketplaceErrorState,
  MarketplaceLoading,
  ScreenMeta,
  StaleBanner,
  StatusBadge,
} from "./MarketplaceStates";
import { formatDate, formatDateTime, formatMoney, humanizeToken, shortId, sumMinor } from "./format";
import type { MarketplaceClient, MarketplaceDisputeCase } from "./marketplaceClient";
import type { MarketplaceRoute } from "./routes";
import { useMarketplaceResource } from "./useMarketplaceResource";
import styles from "./MarketplaceWorkspace.module.css";

export function DisputesView({
  client,
  route,
  onRouteChange,
}: {
  client: MarketplaceClient;
  route: MarketplaceRoute;
  onRouteChange: (route: MarketplaceRoute) => void;
}) {
  const { t } = useTranslation();
  const resource = useMarketplaceResource("disputes", () => client.disputes());
  const data = resource.data;
  const selected = route.disputeId
    ? data?.disputes.find((entry) => entry.disputeId === route.disputeId) ?? null
    : null;

  return (
    <section className={styles.view} aria-labelledby="marketplace-disputes-heading">
      <header className={styles.screenHeader}>
        <div>
          <h2 id="marketplace-disputes-heading">{t("marketplace.disputes.title", "Disputes")}</h2>
          <p>
            {t(
              "marketplace.disputes.lede",
              "A dispute freezes only the affected milestone and its funds. Evidence access is restricted, never a public thread.",
            )}
          </p>
        </div>
        <button
          type="button"
          className={styles.button}
          onClick={resource.reload}
          disabled={resource.phase === "loading"}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {t("marketplace.refresh", "Refresh")}
        </button>
      </header>

      <ScreenMeta
        visibility="private"
        freshness={data?.freshness ?? null}
        permissions={data?.permissions ?? null}
      />

      {resource.stale && resource.error ? (
        <StaleBanner error={resource.error} onRetry={resource.reload} />
      ) : null}

      {resource.phase === "loading" && !data ? (
        <MarketplaceLoading label={t("marketplace.disputes.loading", "Loading disputes…")} />
      ) : resource.phase === "offline" && !data && resource.error ? (
        <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
      ) : data ? (
        <>
          {resource.phase === "offline" && resource.error ? (
            <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
          ) : null}
          {route.disputeId ? (
            selected ? (
              <DisputeDetail
                dispute={selected}
                onBack={() => onRouteChange({ section: "disputes" })}
                onOpenJob={(jobId) => onRouteChange({ section: "jobs", jobId })}
              />
            ) : (
              <MarketplaceEmpty
                title={t("marketplace.disputes.notFoundTitle", "Dispute not found in this list")}
                action={
                  <button
                    type="button"
                    className={styles.button}
                    onClick={() => onRouteChange({ section: "disputes" })}
                  >
                    {t("marketplace.disputes.back", "All disputes")}
                  </button>
                }
              >
                <p>
                  {t(
                    "marketplace.disputes.notFoundBody",
                    "The case may belong to another workspace or no longer be visible to your role.",
                  )}
                </p>
              </MarketplaceEmpty>
            )
          ) : data.disputes.length === 0 ? (
            <MarketplaceEmpty title={t("marketplace.disputes.emptyTitle", "No disputes")} icon={<Gavel size={20} />}>
              <p>{t("marketplace.disputes.emptyBody", "Your completed work has no open cases.")}</p>
              <p className={styles.muted}>
                {t(
                  "marketplace.disputes.emptyCaveat",
                  "No case on this node does not prove there were no problems elsewhere.",
                )}
              </p>
            </MarketplaceEmpty>
          ) : (
            <div className={styles.cardGrid}>
              {data.disputes.map((dispute) => (
                <article className={styles.card} key={dispute.disputeId} data-testid="dispute-card">
                  <header className={styles.cardHeader}>
                    <div>
                      <h4 className={styles.cardTitle}>{dispute.jobTitle}</h4>
                      <p className={styles.cardSubtitle}>
                        <span className={styles.mono}>{shortId(dispute.disputeId)}</span> ·{" "}
                        {dispute.milestoneTitle}
                      </p>
                    </div>
                    <StatusBadge status={dispute.status} />
                  </header>
                  <dl className={styles.kv}>
                    <div>
                      <dt>{t("marketplace.disputes.amount", "Amount at issue")}</dt>
                      <dd>{formatMoney(dispute.amount)}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.disputes.opened", "Opened")}</dt>
                      <dd>{formatDateTime(dispute.openedAt)}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.disputes.responseDeadline", "Response deadline")}</dt>
                      <dd>{formatDate(dispute.responseDeadline)}</dd>
                    </div>
                    <div>
                      <dt>{t("marketplace.disputes.resolver", "Resolver")}</dt>
                      <dd>
                        {dispute.resolver
                          ? `${dispute.resolver.displayName} (${humanizeToken(dispute.resolver.kind)})`
                          : t("marketplace.disputes.noResolver", "Not appointed yet")}
                      </dd>
                    </div>
                  </dl>
                  <div className={styles.inlineActions}>
                    <button
                      type="button"
                      className={styles.button}
                      onClick={() => onRouteChange({ section: "disputes", disputeId: dispute.disputeId })}
                    >
                      {t("marketplace.disputes.openCase", "Open case")}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

function DisputeDetail({
  dispute,
  onBack,
  onOpenJob,
}: {
  dispute: MarketplaceDisputeCase;
  onBack: () => void;
  onOpenJob: (jobId: string) => void;
}) {
  const { t } = useTranslation();
  const allocated = sumMinor(dispute.proposedAllocation.map((entry) => entry.amount.amountMinor));
  const allocationMatches = allocated === dispute.amount.amountMinor;
  return (
    <div className={styles.stack}>
      <div className={styles.screenHeader}>
        <div>
          <button type="button" className={styles.button} onClick={onBack}>
            <ArrowLeft size={14} aria-hidden="true" />
            {t("marketplace.disputes.back", "All disputes")}
          </button>
          <h3>
            {dispute.jobTitle} · {dispute.milestoneTitle}
          </h3>
          <p className={styles.muted}>
            <span className={styles.mono}>{dispute.disputeId}</span> ·{" "}
            {t("marketplace.disputes.jobLine", "Job {{jobId}} · milestone {{milestoneId}}", {
              jobId: dispute.jobId,
              milestoneId: dispute.milestoneId,
            })}
          </p>
        </div>
        <div className={styles.inlineActions}>
          <StatusBadge status={dispute.status} />
          <button type="button" className={styles.button} onClick={() => onOpenJob(dispute.jobId)}>
            {t("marketplace.disputes.viewJob", "View job")}
          </button>
        </div>
      </div>

      <div className={styles.cardGrid}>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.caseFacts", "Case facts")}</h4>
          </header>
          <dl className={styles.kv}>
            <div>
              <dt>{t("marketplace.disputes.amount", "Amount at issue")}</dt>
              <dd>{formatMoney(dispute.amount)}</dd>
            </div>
            <div>
              <dt>{t("marketplace.disputes.opened", "Opened")}</dt>
              <dd>{formatDateTime(dispute.openedAt)}</dd>
            </div>
            <div>
              <dt>{t("marketplace.disputes.responseDeadline", "Response deadline")}</dt>
              <dd>{formatDate(dispute.responseDeadline)}</dd>
            </div>
            <div>
              <dt>{t("marketplace.disputes.resolutionDeadline", "Resolution deadline")}</dt>
              <dd>{formatDate(dispute.resolutionDeadline)}</dd>
            </div>
            <div>
              <dt>{t("marketplace.disputes.resolver", "Appointed resolver")}</dt>
              <dd>
                {dispute.resolver
                  ? `${dispute.resolver.displayName} (${humanizeToken(dispute.resolver.kind)}) · ${dispute.resolver.principalId}`
                  : t("marketplace.disputes.noResolver", "Not appointed yet")}
              </dd>
            </div>
          </dl>
        </article>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.parties", "Parties")}</h4>
          </header>
          {dispute.parties.length === 0 ? (
            <p className={styles.muted}>{t("marketplace.disputes.noParties", "No parties are listed.")}</p>
          ) : (
            <ul className={styles.plainList}>
              {dispute.parties.map((party) => (
                <li key={party.principalId}>
                  <strong>{party.displayName || party.principalId}</strong>{" "}
                  <span className={styles.muted}>
                    ({humanizeToken(party.partyType)}) · {party.principalId}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </article>
      </div>

      <div className={styles.cardGrid}>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.claims", "Claims")}</h4>
            <span>{dispute.claims.length}</span>
          </header>
          {dispute.claims.length === 0 ? (
            <p className={styles.muted}>{t("marketplace.disputes.noClaims", "No claims submitted yet.")}</p>
          ) : (
            <ul className={styles.plainList}>
              {dispute.claims.map((claim) => (
                <li key={claim.claimId}>
                  <p>{claim.summary}</p>
                  <span className={styles.muted}>
                    {claim.by} · {formatDateTime(claim.submittedAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </article>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.counterclaims", "Counterclaims")}</h4>
            <span>{dispute.counterclaims.length}</span>
          </header>
          {dispute.counterclaims.length === 0 ? (
            <p className={styles.muted}>{t("marketplace.disputes.noCounterclaims", "No counterclaims submitted yet.")}</p>
          ) : (
            <ul className={styles.plainList}>
              {dispute.counterclaims.map((claim) => (
                <li key={claim.claimId}>
                  <p>{claim.summary}</p>
                  <span className={styles.muted}>
                    {claim.by} · {formatDateTime(claim.submittedAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </article>
      </div>

      <div className={styles.cardGrid}>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.evidenceGrants", "Private evidence grants")}</h4>
          </header>
          {dispute.evidenceGrants.length === 0 ? (
            <p className={styles.muted}>{t("marketplace.disputes.noGrants", "No evidence grants recorded.")}</p>
          ) : (
            <ul className={styles.plainList}>
              {dispute.evidenceGrants.map((grant) => (
                <li key={grant.grantId}>
                  <strong>{grant.to}</strong> · {grant.scope}
                  <div className={styles.muted}>
                    {t("marketplace.disputes.granted", "Granted {{at}}", { at: formatDateTime(grant.grantedAt) })}
                    {grant.expiresAt
                      ? ` · ${t("marketplace.disputes.grantExpires", "expires {{at}}", {
                          at: formatDateTime(grant.expiresAt),
                        })}`
                      : ""}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </article>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.proposedAllocation", "Proposed allocation")}</h4>
          </header>
          {dispute.proposedAllocation.length === 0 ? (
            <p className={styles.muted}>{t("marketplace.disputes.noAllocation", "No allocation proposed yet.")}</p>
          ) : (
            <>
              <ul className={styles.plainList}>
                {dispute.proposedAllocation.map((entry, index) => (
                  <li key={`${entry.beneficiary}-${index}`}>
                    <strong>{entry.beneficiary}</strong> · {formatMoney(entry.amount)}
                  </li>
                ))}
              </ul>
              <p className={allocationMatches ? styles.muted : styles.warningText} role={allocationMatches ? undefined : "alert"}>
                {allocationMatches
                  ? t("marketplace.disputes.allocationMatches", "Allocation sums to the amount at issue ({{amount}}).", {
                      amount: formatMoney(dispute.amount),
                    })
                  : t(
                      "marketplace.disputes.allocationMismatch",
                      "Allocation ({{allocated}}) does not sum to the amount at issue ({{amount}}).",
                      {
                        allocated: formatMoney({
                          amountMinor: allocated,
                          currency: dispute.amount.currency,
                        }),
                        amount: formatMoney(dispute.amount),
                      },
                    )}
              </p>
            </>
          )}
        </article>
      </div>

      <div className={styles.cardGrid}>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.approvals", "Resolution approvals")}</h4>
          </header>
          {dispute.approvals.length === 0 ? (
            <p className={styles.muted}>{t("marketplace.disputes.noApprovals", "No approvals requested yet.")}</p>
          ) : (
            <ul className={styles.plainList}>
              {dispute.approvals.map((approval, index) => (
                <li key={`${approval.role}-${approval.principalId}-${index}`} className={styles.signatureRow}>
                  <span>
                    {humanizeToken(approval.role)} · {approval.principalId}
                  </span>
                  <StatusBadge status={approval.state} />
                </li>
              ))}
            </ul>
          )}
        </article>
        <article className={styles.card}>
          <header className={styles.cardHeader}>
            <h4 className={styles.cardTitle}>{t("marketplace.disputes.resolutionOperation", "Resolution operation")}</h4>
          </header>
          {dispute.resolutionOperation ? (
            <dl className={styles.kv}>
              <div>
                <dt>{t("marketplace.disputes.operationId", "Operation")}</dt>
                <dd className={styles.mono}>{dispute.resolutionOperation.operationId}</dd>
              </div>
              <div>
                <dt>{t("marketplace.disputes.operationStatus", "Status")}</dt>
                <dd>
                  <StatusBadge status={dispute.resolutionOperation.status} />
                </dd>
              </div>
              <div>
                <dt>{t("marketplace.disputes.externalState", "External state")}</dt>
                <dd>
                  {dispute.resolutionOperation.externalState
                    ? humanizeToken(dispute.resolutionOperation.externalState)
                    : "—"}
                </dd>
              </div>
            </dl>
          ) : (
            <p className={styles.muted}>
              {t("marketplace.disputes.noOperation", "No resolution or refund operation has been submitted.")}
            </p>
          )}
        </article>
      </div>

      <div className={styles.sectionBlock}>
        <div className={styles.sectionHeader}>
          <h3>{t("marketplace.disputes.activity", "Activity")}</h3>
          <span>{dispute.activity.length}</span>
        </div>
        {dispute.activity.length === 0 ? (
          <p className={styles.muted}>{t("marketplace.disputes.noActivity", "No activity recorded yet.")}</p>
        ) : (
          <ol className={styles.timeline}>
            {dispute.activity.map((event) => (
              <li key={event.eventId}>
                <div className={styles.timelineHeader}>
                  <strong>{humanizeToken(event.action)}</strong>
                  <span className={styles.muted}>{formatDateTime(event.at)}</span>
                </div>
                <p>{event.summary}</p>
                <p className={styles.muted}>{event.actor}</p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
