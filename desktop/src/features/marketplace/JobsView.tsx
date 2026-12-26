/**
 * Jobs/Orders: list (Buying, Selling, Public requests) and detail with
 * Terms, Milestones, Bids, Activity, Evidence, Payments and Dispute tabs.
 *
 * Actions come from the server's `nextAllowedActions` and `permissions`.
 * Release, verify, dispute, refund, accept-bid and delivery are two-step
 * confirmations that show the terms and fund impact before sending; a pending
 * operation is never repeated automatically.
 */

import {
  ArrowLeft,
  Download,
  FileCheck2,
  Gavel,
  RefreshCw,
  Search,
} from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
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
import { formatDate, formatDateTime, formatMoney, humanizeToken, shortId } from "./format";
import {
  newIdempotencyKey,
  type MarketplaceClient,
  type MarketplaceCommandParams,
  type MarketplaceCommandResult,
  type MarketplaceError,
  type MarketplaceJobDetail,
  type MarketplaceJobSummary,
  type MarketplaceMilestone,
  type MarketplacePermissions,
} from "./marketplaceClient";
import type { MarketplaceRoute } from "./routes";
import { useMarketplaceResource } from "./useMarketplaceResource";
import styles from "./MarketplaceWorkspace.module.css";

type ListTab = "buying" | "selling" | "public";
type DetailTab = "terms" | "milestones" | "bids" | "activity" | "evidence" | "payments" | "dispute";

const JOB_STATES = [
  "draft",
  "published",
  "accepted",
  "funding-pending",
  "funded",
  "active",
  "milestone-submitted",
  "review",
  "release-pending",
  "completed",
  "disputed",
  "cancelled",
  "closed",
] as const;

interface ListFilters {
  state: string;
  capability: string;
  region: string;
  currency: string;
  query: string;
}

const EMPTY_FILTERS: ListFilters = {
  state: "",
  capability: "",
  region: "",
  currency: "",
  query: "",
};

function hasFilters(filters: ListFilters): boolean {
  return Object.values(filters).some((value) => value.trim().length > 0);
}

export function JobsView({
  client,
  route,
  onRouteChange,
}: {
  client: MarketplaceClient;
  route: MarketplaceRoute;
  onRouteChange: (route: MarketplaceRoute) => void;
}) {
  if (route.jobId) {
    return (
      <JobDetailView
        client={client}
        jobId={route.jobId}
        onBack={() => onRouteChange({ section: "jobs" })}
        onOpenDispute={(disputeId) => onRouteChange({ section: "disputes", disputeId })}
      />
    );
  }
  return <JobListView client={client} onRouteChange={onRouteChange} />;
}

function JobListView({
  client,
  onRouteChange,
}: {
  client: MarketplaceClient;
  onRouteChange: (route: MarketplaceRoute) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<ListTab>("buying");
  const [draft, setDraft] = useState<ListFilters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<ListFilters>(EMPTY_FILTERS);
  const key = useMemo(() => `jobs:${tab}:${JSON.stringify(applied)}`, [tab, applied]);
  const resource = useMarketplaceResource(key, () =>
    client.jobs({
      tab,
      ...(applied.state ? { state: applied.state } : {}),
      ...(applied.capability.trim() ? { capability: applied.capability.trim() } : {}),
      ...(applied.region.trim() ? { region: applied.region.trim() } : {}),
      ...(applied.currency.trim() ? { currency: applied.currency.trim() } : {}),
      ...(applied.query.trim() ? { query: applied.query.trim() } : {}),
    }),
  );

  const apply = (event: FormEvent) => {
    event.preventDefault();
    setApplied({ ...draft });
  };
  const clear = () => {
    setDraft(EMPTY_FILTERS);
    setApplied(EMPTY_FILTERS);
  };
  const data = resource.data;
  const filtered = hasFilters(applied);
  const tabs: TabItem<ListTab>[] = [
    { id: "buying", label: t("marketplace.jobs.tab.buying", "Buying") },
    { id: "selling", label: t("marketplace.jobs.tab.selling", "Selling") },
    { id: "public", label: t("marketplace.jobs.tab.public", "Public requests") },
  ];

  return (
    <section className={styles.view} aria-labelledby="marketplace-jobs-heading">
      <header className={styles.screenHeader}>
        <div>
          <h2 id="marketplace-jobs-heading">{t("marketplace.jobs.title", "Jobs/Orders")}</h2>
          <p>
            {t(
              "marketplace.jobs.lede",
              "Job progress, fund state and execution state are shown separately. A completed artifact does not mean settlement completed.",
            )}
          </p>
        </div>
        <div className={styles.inlineActions}>
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              if (data) {
                downloadJson(`marketplace-jobs-${tab}.json`, {
                  exportedAt: new Date().toISOString(),
                  tab,
                  filters: applied,
                  items: data.items,
                });
              }
            }}
            disabled={!data || data.items.length === 0}
          >
            <Download size={14} aria-hidden="true" />
            {t("marketplace.export", "Export")}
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
        visibility={tab === "public" ? "public" : "private"}
        freshness={data?.freshness ?? null}
        permissions={data?.permissions ?? null}
      />

      <Tabs
        tabs={tabs}
        active={tab}
        onChange={(next) => {
          setTab(next);
          clear();
        }}
        label={t("marketplace.jobs.tabsLabel", "Order lists")}
      />

      <form className={styles.toolbar} onSubmit={apply} aria-label={t("marketplace.jobs.filters", "Order filters")}>
        <label className={styles.field}>
          <span>{t("marketplace.jobs.search", "Search")}</span>
          <input
            className={styles.input}
            value={draft.query}
            onChange={(event) => setDraft({ ...draft, query: event.target.value })}
            placeholder={t("marketplace.jobs.searchPlaceholder", "Title or job id")}
          />
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.jobs.state", "Job state")}</span>
          <select
            className={styles.select}
            value={draft.state}
            onChange={(event) => setDraft({ ...draft, state: event.target.value })}
          >
            <option value="">{t("marketplace.jobs.anyState", "Any state")}</option>
            {JOB_STATES.map((state) => (
              <option key={state} value={state}>
                {humanizeToken(state)}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.jobs.capability", "Capability")}</span>
          <input
            className={styles.input}
            value={draft.capability}
            onChange={(event) => setDraft({ ...draft, capability: event.target.value })}
          />
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.jobs.region", "Region")}</span>
          <input
            className={styles.input}
            value={draft.region}
            onChange={(event) => setDraft({ ...draft, region: event.target.value })}
          />
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.jobs.currency", "Currency")}</span>
          <input
            className={styles.input}
            value={draft.currency}
            onChange={(event) => setDraft({ ...draft, currency: event.target.value })}
            placeholder="usd_cents"
          />
        </label>
        <div className={styles.toolbarActions}>
          <button type="submit" className={styles.primaryButton}>
            <Search size={14} aria-hidden="true" />
            {t("marketplace.jobs.apply", "Apply filters")}
          </button>
          {filtered ? (
            <button type="button" className={styles.button} onClick={clear}>
              {t("marketplace.clearFilters", "Clear filters")}
            </button>
          ) : null}
        </div>
      </form>

      {resource.stale && resource.error ? (
        <StaleBanner error={resource.error} onRetry={resource.reload} />
      ) : null}

      {resource.phase === "loading" && !data ? (
        <MarketplaceLoading label={t("marketplace.jobs.loading", "Loading orders…")} />
      ) : resource.phase === "offline" && !data && resource.error ? (
        <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
      ) : data ? (
        <>
          {resource.phase === "offline" && resource.error ? (
            <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
          ) : null}
          {data.items.length === 0 ? (
            <MarketplaceEmpty
              title={
                filtered
                  ? t("marketplace.jobs.noMatchTitle", "No orders match these filters")
                  : tab === "public"
                    ? t("marketplace.jobs.noPublicTitle", "No public requests right now")
                    : t("marketplace.jobs.emptyTitle", "No orders yet")
              }
              action={
                filtered ? (
                  <button type="button" className={styles.button} onClick={clear}>
                    {t("marketplace.clearFilters", "Clear filters")}
                  </button>
                ) : undefined
              }
            >
              <p>
                {filtered
                  ? t(
                      "marketplace.jobs.noMatchBody",
                      "The service answered with no match. Clear the filters to see every order in this list.",
                    )
                  : tab === "public"
                    ? t(
                        "marketplace.jobs.noPublicBody",
                        "Approved public requests appear here once they are published.",
                      )
                    : t(
                        "marketplace.jobs.emptyBody",
                        "Define a deliverable and a maximum budget to create a draft. Drafts created with dirgha jobs post or in Abundance appear here.",
                      )}
              </p>
            </MarketplaceEmpty>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <caption className={styles.srOnly}>
                  {t("marketplace.jobs.tableCaption", "Orders in this list")}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{t("marketplace.jobs.col.job", "Job")}</th>
                    <th scope="col">{t("marketplace.jobs.col.visibility", "Visibility")}</th>
                    <th scope="col">{t("marketplace.jobs.col.jobState", "Job state")}</th>
                    <th scope="col">{t("marketplace.jobs.col.funds", "Funds")}</th>
                    <th scope="col">{t("marketplace.jobs.col.execution", "Execution")}</th>
                    <th scope="col">{t("marketplace.jobs.col.amount", "Amount")}</th>
                    <th scope="col">{t("marketplace.jobs.col.nextAction", "Next action")}</th>
                    <th scope="col">{t("marketplace.jobs.col.updated", "Updated")}</th>
                    <th scope="col">
                      <span className={styles.srOnly}>{t("marketplace.jobs.col.open", "Open")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((job) => (
                    <JobRow
                      key={job.jobId}
                      job={job}
                      onOpen={() => onRouteChange({ section: "jobs", jobId: job.jobId })}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

function JobRow({ job, onOpen }: { job: MarketplaceJobSummary; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <tr data-testid="job-row">
      <td>
        <strong>{job.title}</strong>
        <div className={styles.muted}>
          <span className={styles.mono}>{job.jobId}</span> · rev {job.revision}
        </div>
      </td>
      <td>
        <StatusBadge status={job.visibility} />
      </td>
      <td>
        <StatusBadge status={job.jobState} />
      </td>
      <td>
        <StatusBadge status={job.fundsState} />
      </td>
      <td>
        <StatusBadge status={job.executionState} />
      </td>
      <td>{formatMoney(job.amount)}</td>
      <td>
        {job.nextAction ? humanizeToken(job.nextAction) : "—"}
        {job.pendingOperation ? (
          <div>
            <StatusBadge status="pending" label={t("marketplace.jobs.pendingBadge", "Operation pending")} />
          </div>
        ) : null}
      </td>
      <td>{formatDateTime(job.updatedAt)}</td>
      <td>
        <button type="button" className={styles.button} onClick={onOpen}>
          {t("marketplace.open", "Open")}
        </button>
      </td>
    </tr>
  );
}

interface PendingAction {
  command: MarketplaceCommandParams["command"];
  label: string;
  milestoneId?: string;
  bidId?: string;
  decision?: MarketplaceCommandParams["decision"];
  amountMinor?: string;
  currency?: string;
  impact: string;
  requiresReason?: boolean;
  requiresEvidence?: boolean;
}

function JobDetailView({
  client,
  jobId,
  onBack,
  onOpenDispute,
}: {
  client: MarketplaceClient;
  jobId: string;
  onBack: () => void;
  onOpenDispute: (disputeId: string) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<DetailTab>("terms");
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [reason, setReason] = useState("");
  const [evidenceText, setEvidenceText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [commandResult, setCommandResult] = useState<MarketplaceCommandResult | null>(null);
  const [commandError, setCommandError] = useState<MarketplaceError | null>(null);
  const resource = useMarketplaceResource(`job:${jobId}`, () => client.job(jobId));
  const detail = resource.data?.job ?? null;
  const permissions = resource.data?.permissions ?? null;
  const freshness = resource.data?.freshness ?? null;

  const beginAction = (action: PendingAction) => {
    setCommandError(null);
    setReason("");
    setEvidenceText("");
    setPendingAction(action);
  };

  const confirmAction = async () => {
    if (!detail || !pendingAction || submitting) return;
    const evidenceRefs = evidenceText
      .split(/[\n,]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (pendingAction.requiresReason && !reason.trim()) return;
    if (pendingAction.requiresEvidence && evidenceRefs.length === 0) return;
    const params: MarketplaceCommandParams = {
      command: pendingAction.command,
      jobId: detail.job.jobId,
      expectedRevision: detail.job.revision,
      idempotencyKey: newIdempotencyKey(),
      ...(pendingAction.milestoneId ? { milestoneId: pendingAction.milestoneId } : {}),
      ...(pendingAction.bidId ? { bidId: pendingAction.bidId } : {}),
      ...(pendingAction.decision ? { decision: pendingAction.decision } : {}),
      ...(pendingAction.amountMinor ? { amountMinor: pendingAction.amountMinor } : {}),
      ...(pendingAction.currency ? { currency: pendingAction.currency } : {}),
      ...(reason.trim() ? { reason: reason.trim() } : {}),
      ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    };
    setSubmitting(true);
    setCommandError(null);
    try {
      const result = await client.command(params);
      setCommandResult(result);
      setPendingAction(null);
      resource.reload();
    } catch (error) {
      setCommandError(error as MarketplaceError);
    } finally {
      setSubmitting(false);
    }
  };

  const tabs: TabItem<DetailTab>[] = detail
    ? [
        { id: "terms", label: t("marketplace.job.tab.terms", "Terms") },
        { id: "milestones", label: t("marketplace.job.tab.milestones", "Milestones"), count: detail.milestones.length },
        { id: "bids", label: t("marketplace.job.tab.bids", "Bids"), count: detail.bids.length },
        { id: "activity", label: t("marketplace.job.tab.activity", "Activity"), count: detail.activity.length },
        { id: "evidence", label: t("marketplace.job.tab.evidence", "Evidence"), count: detail.evidence.length },
        { id: "payments", label: t("marketplace.job.tab.payments", "Payments"), count: detail.payments.length },
        { id: "dispute", label: t("marketplace.job.tab.dispute", "Dispute") },
      ]
    : [];

  const actionsLocked =
    submitting || commandResult?.operationStatus === "pending" || resource.phase === "loading";
  const allowed = (action: string, permission?: boolean) =>
    Boolean(detail?.nextAllowedActions.includes(action)) &&
    (permission === undefined || permission);

  return (
    <section className={styles.view} aria-labelledby="marketplace-job-heading">
      <header className={styles.screenHeader}>
        <div>
          <button type="button" className={styles.button} onClick={onBack}>
            <ArrowLeft size={14} aria-hidden="true" />
            {t("marketplace.job.back", "All orders")}
          </button>
          <h2 id="marketplace-job-heading">
            {detail ? detail.job.title : t("marketplace.job.title", "Order")}
          </h2>
          {detail ? (
            <p className={styles.muted}>
              <span className={styles.mono}>{detail.job.jobId}</span> ·{" "}
              {t("marketplace.job.revision", "revision {{revision}}", { revision: detail.job.revision })}
            </p>
          ) : null}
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

      {resource.stale && resource.error ? (
        <StaleBanner error={resource.error} onRetry={resource.reload} />
      ) : null}

      {resource.phase === "loading" && !detail ? (
        <MarketplaceLoading label={t("marketplace.job.loading", "Loading order…")} />
      ) : resource.phase === "offline" && !detail && resource.error ? (
        <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
      ) : detail ? (
        <>
          <ScreenMeta
            visibility={detail.job.visibility}
            freshness={freshness}
            permissions={permissions}
          />
          <div className={styles.stateStrip}>
            <span>
              {t("marketplace.job.jobState", "Job")}: <StatusBadge status={detail.job.jobState} />
            </span>
            <span>
              {t("marketplace.job.fundsState", "Funds")}: <StatusBadge status={detail.job.fundsState} />
            </span>
            <span>
              {t("marketplace.job.executionState", "Execution")}:{" "}
              <StatusBadge status={detail.job.executionState} />
            </span>
            {detail.job.pendingOperation ? (
              <StatusBadge status="pending" label={t("marketplace.jobs.pendingBadge", "Operation pending")} />
            ) : null}
          </div>

          {commandResult ? (
            <PendingOperationBanner result={commandResult} onDismiss={() => setCommandResult(null)} />
          ) : null}
          {commandError ? (
            <MarketplaceErrorState
              error={commandError}
              onRetry={commandError.retryable ? () => void confirmAction() : undefined}
              retrying={submitting}
            />
          ) : null}

          {pendingAction ? (
            <div className={styles.confirmPanel} role="region" aria-label={t("marketplace.confirm.label", "Confirm action")}>
              <h3>{pendingAction.label}</h3>
              <p>{pendingAction.impact}</p>
              <p className={styles.muted}>
                {t(
                  "marketplace.confirm.terms",
                  "Job {{jobId}} · revision {{revision}} · this sends one idempotent command.",
                  { jobId: detail.job.jobId, revision: detail.job.revision },
                )}
              </p>
              {pendingAction.requiresReason ? (
                <label className={styles.field}>
                  <span>{t("marketplace.confirm.reason", "Reason (required)")}</span>
                  <textarea
                    className={styles.textarea}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    rows={3}
                  />
                </label>
              ) : null}
              {pendingAction.requiresEvidence ? (
                <label className={styles.field}>
                  <span>{t("marketplace.confirm.evidence", "Evidence references (one per line)")}</span>
                  <textarea
                    className={styles.textarea}
                    value={evidenceText}
                    onChange={(event) => setEvidenceText(event.target.value)}
                    rows={3}
                    placeholder="sha256:…"
                  />
                </label>
              ) : null}
              <div className={styles.inlineActions}>
                <button
                  type="button"
                  className={styles.primaryButton}
                  onClick={() => void confirmAction()}
                  disabled={
                    submitting ||
                    (pendingAction.requiresReason && !reason.trim()) ||
                    (pendingAction.requiresEvidence && !evidenceText.trim())
                  }
                >
                  {submitting
                    ? t("marketplace.confirm.sending", "Sending…")
                    : t("marketplace.confirm.confirm", "Confirm")}
                </button>
                <button
                  type="button"
                  className={styles.button}
                  onClick={() => setPendingAction(null)}
                  disabled={submitting}
                >
                  {t("marketplace.confirm.cancel", "Cancel")}
                </button>
              </div>
            </div>
          ) : null}

          <Tabs tabs={tabs} active={tab} onChange={setTab} label={t("marketplace.job.tabsLabel", "Order sections")} />

          <div role="tabpanel" id="marketplace-job-panel" className={styles.tabPanel}>
            {tab === "terms" ? <TermsTab detail={detail} /> : null}
            {tab === "milestones" ? (
              <MilestonesTab
                detail={detail}
                permissions={permissions}
                allowed={allowed}
                locked={actionsLocked}
                onAction={beginAction}
              />
            ) : null}
            {tab === "bids" ? (
              <BidsTab
                detail={detail}
                allowed={allowed}
                locked={actionsLocked}
                onAction={beginAction}
              />
            ) : null}
            {tab === "activity" ? <ActivityTab detail={detail} /> : null}
            {tab === "evidence" ? (
              <EvidenceTab
                detail={detail}
                allowed={allowed}
                locked={actionsLocked}
                onAction={beginAction}
              />
            ) : null}
            {tab === "payments" ? <PaymentsTab detail={detail} /> : null}
            {tab === "dispute" ? (
              <DisputeTab
                detail={detail}
                allowed={allowed}
                locked={actionsLocked}
                onAction={beginAction}
                onOpenDispute={onOpenDispute}
              />
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}

function TermsTab({ detail }: { detail: MarketplaceJobDetail }) {
  const { t } = useTranslation();
  const job = detail.job;
  return (
    <div className={styles.stack}>
      <dl className={styles.kv}>
        <div>
          <dt>{t("marketplace.terms.amount", "Accepted amount")}</dt>
          <dd>{formatMoney(job.amount)}</dd>
        </div>
        <div>
          <dt>{t("marketplace.terms.requester", "Requester")}</dt>
          <dd>
            {job.requester.displayName || job.requester.principalId} ({humanizeToken(job.requester.partyType)})
          </dd>
        </div>
        <div>
          <dt>{t("marketplace.terms.worker", "Worker")}</dt>
          <dd>
            {job.worker
              ? `${job.worker.displayName || job.worker.principalId} (${humanizeToken(job.worker.partyType)})`
              : t("marketplace.terms.noWorker", "Not assigned yet")}
          </dd>
        </div>
        <div>
          <dt>{t("marketplace.terms.deadline", "Delivery deadline")}</dt>
          <dd>{formatDate(job.deadline)}</dd>
        </div>
        <div>
          <dt>{t("marketplace.terms.region", "Region")}</dt>
          <dd>{job.region ?? "—"}</dd>
        </div>
        <div>
          <dt>{t("marketplace.terms.capabilities", "Capabilities")}</dt>
          <dd>{job.capabilities.length > 0 ? job.capabilities.join(", ") : "—"}</dd>
        </div>
        <div>
          <dt>{t("marketplace.terms.termsDigest", "Terms digest")}</dt>
          <dd className={styles.mono}>{detail.termsDigest || "—"}</dd>
        </div>
        <div>
          <dt>{t("marketplace.terms.acceptedDigest", "Accepted terms digest")}</dt>
          <dd className={styles.mono}>{detail.acceptedTermsDigest ?? "—"}</dd>
        </div>
      </dl>
      <details className={styles.details}>
        <summary>{t("marketplace.terms.raw", "Signed terms document")}</summary>
        <pre className={styles.codeBlock}>{JSON.stringify(detail.terms, null, 2)}</pre>
      </details>
    </div>
  );
}

function MilestonesTab({
  detail,
  permissions,
  allowed,
  locked,
  onAction,
}: {
  detail: MarketplaceJobDetail;
  permissions: MarketplacePermissions | null;
  allowed: (action: string, permission?: boolean) => boolean;
  locked: boolean;
  onAction: (action: PendingAction) => void;
}) {
  const { t } = useTranslation();
  if (detail.milestones.length === 0) {
    return (
      <MarketplaceEmpty title={t("marketplace.milestones.emptyTitle", "No milestones are defined for this job")}>
        <p>{t("marketplace.milestones.emptyBody", "Milestones appear once the accepted terms include them.")}</p>
      </MarketplaceEmpty>
    );
  }
  const workerName = detail.job.worker?.displayName || detail.job.worker?.principalId || t("marketplace.milestones.worker", "the worker");
  return (
    <div className={styles.stack}>
      {detail.milestones.map((milestone) => (
        <MilestoneCard
          key={milestone.milestoneId}
          milestone={milestone}
          permissions={permissions}
          allowed={allowed}
          locked={locked}
          workerName={workerName}
          onAction={onAction}
        />
      ))}
    </div>
  );
}

function MilestoneCard({
  milestone,
  permissions,
  allowed,
  locked,
  workerName,
  onAction,
}: {
  milestone: MarketplaceMilestone;
  permissions: MarketplacePermissions | null;
  allowed: (action: string, permission?: boolean) => boolean;
  locked: boolean;
  workerName: string;
  onAction: (action: PendingAction) => void;
}) {
  const { t } = useTranslation();
  const amount = formatMoney(milestone.amount);
  const canVerify = allowed("verify", permissions?.canVerify);
  const canRelease = allowed("release", permissions?.canRelease);
  const canDispute = allowed("dispute", permissions?.canDispute);
  const canRefund = allowed("refund", permissions?.canRelease);
  const canDeliver = allowed("deliver");
  const hasActions = canVerify || canRelease || canDispute || canRefund || canDeliver;
  return (
    <article className={styles.card} data-testid="milestone-card">
      <header className={styles.cardHeader}>
        <div>
          <h4 className={styles.cardTitle}>{milestone.title}</h4>
          <p className={styles.cardSubtitle}>
            <span className={styles.mono}>{milestone.milestoneId}</span> · {amount}
          </p>
        </div>
        <StatusBadge status={milestone.state} />
      </header>
      <dl className={styles.kv}>
        <div>
          <dt>{t("marketplace.milestones.verification", "Verification")}</dt>
          <dd>{humanizeToken(milestone.verificationMethod)}</dd>
        </div>
        <div>
          <dt>{t("marketplace.milestones.deadline", "Deadline")}</dt>
          <dd>{formatDate(milestone.deadline)}</dd>
        </div>
        <div>
          <dt>{t("marketplace.milestones.reviewDeadline", "Review deadline")}</dt>
          <dd>{formatDate(milestone.reviewDeadline)}</dd>
        </div>
        <div>
          <dt>{t("marketplace.milestones.deliveryDigest", "Delivery digest")}</dt>
          <dd className={styles.mono}>{milestone.deliveryDigest ?? "—"}</dd>
        </div>
      </dl>
      <div className={styles.inlineActions}>
        {canVerify ? (
          <>
            <button
              type="button"
              className={styles.primaryButton}
              disabled={locked}
              onClick={() =>
                onAction({
                  command: "verify",
                  label: t("marketplace.milestones.verifyAccepted", "Verify and accept {{title}}", { title: milestone.title }),
                  milestoneId: milestone.milestoneId,
                  decision: "accepted",
                  impact: t(
                    "marketplace.milestones.verifyImpact",
                    "Records an accepted verification for {{amount}}. No funds move until release.",
                    { amount },
                  ),
                })
              }
            >
              <FileCheck2 size={14} aria-hidden="true" />
              {t("marketplace.milestones.verifyAcceptedShort", "Verify accepted")}
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={locked}
              onClick={() =>
                onAction({
                  command: "verify",
                  label: t("marketplace.milestones.requestChanges", "Request changes on {{title}}", { title: milestone.title }),
                  milestoneId: milestone.milestoneId,
                  decision: "changes-requested",
                  requiresReason: true,
                  impact: t(
                    "marketplace.milestones.changesImpact",
                    "Requests a new delivery under the same terms. The reservation stays in place.",
                  ),
                })
              }
            >
              {t("marketplace.milestones.requestChangesShort", "Request changes")}
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={locked}
              onClick={() =>
                onAction({
                  command: "verify",
                  label: t("marketplace.milestones.reject", "Reject delivery for {{title}}", { title: milestone.title }),
                  milestoneId: milestone.milestoneId,
                  decision: "rejected",
                  requiresReason: true,
                  impact: t(
                    "marketplace.milestones.rejectImpact",
                    "Records a rejected verification. Funds stay reserved until release, refund or dispute.",
                  ),
                })
              }
            >
              {t("marketplace.milestones.rejectShort", "Reject delivery")}
            </button>
          </>
        ) : null}
        {canRelease ? (
          <button
            type="button"
            className={styles.primaryButton}
            disabled={locked}
            onClick={() =>
              onAction({
                command: "release",
                label: t("marketplace.milestones.release", "Release {{amount}} for {{title}}", { amount, title: milestone.title }),
                milestoneId: milestone.milestoneId,
                amountMinor: milestone.amount.amountMinor,
                currency: milestone.amount.currency,
                impact: t(
                  "marketplace.milestones.releaseImpact",
                  "Releases {{amount}} from escrow to {{worker}}. Settlement is confirmed only after the rail reports it.",
                  { amount, worker: workerName },
                ),
              })
            }
          >
            {t("marketplace.milestones.releaseShort", "Release payment")}
          </button>
        ) : null}
        {canDispute ? (
          <button
            type="button"
            className={styles.button}
            disabled={locked}
            onClick={() =>
              onAction({
                command: "dispute",
                label: t("marketplace.milestones.dispute", "Open a dispute on {{title}}", { title: milestone.title }),
                milestoneId: milestone.milestoneId,
                requiresReason: true,
                impact: t(
                  "marketplace.milestones.disputeImpact",
                  "Freezes only this milestone's {{amount}}. Unrelated milestones keep moving.",
                  { amount },
                ),
              })
            }
          >
            <Gavel size={14} aria-hidden="true" />
            {t("marketplace.milestones.disputeShort", "Open dispute")}
          </button>
        ) : null}
        {canRefund ? (
          <button
            type="button"
            className={styles.button}
            disabled={locked}
            onClick={() =>
              onAction({
                command: "refund",
                label: t("marketplace.milestones.refund", "Refund {{amount}} for {{title}}", { amount, title: milestone.title }),
                milestoneId: milestone.milestoneId,
                amountMinor: milestone.amount.amountMinor,
                currency: milestone.amount.currency,
                requiresReason: true,
                impact: t(
                  "marketplace.milestones.refundImpact",
                  "Returns {{amount}} to the requester's wallet. A refund needs mutual, cancellation or dispute authorization.",
                  { amount },
                ),
              })
            }
          >
            {t("marketplace.milestones.refundShort", "Refund")}
          </button>
        ) : null}
        {canDeliver ? (
          <button
            type="button"
            className={styles.button}
            disabled={locked}
            onClick={() =>
              onAction({
                command: "deliver",
                label: t("marketplace.milestones.deliver", "Submit delivery for {{title}}", { title: milestone.title }),
                milestoneId: milestone.milestoneId,
                requiresEvidence: true,
                impact: t(
                  "marketplace.milestones.deliverImpact",
                  "Records evidence and an execution receipt. It does not approve completion or move funds.",
                ),
              })
            }
          >
            {t("marketplace.milestones.deliverShort", "Submit delivery")}
          </button>
        ) : null}
      </div>
      {!hasActions ? (
        <PermissionNote>
          {t(
            "marketplace.milestones.noActions",
            "No action is available for your role on this milestone right now.",
          )}
        </PermissionNote>
      ) : locked ? (
        <PermissionNote>
          {t(
            "marketplace.milestones.locked",
            "An operation is pending; wait for it to settle before sending another.",
          )}
        </PermissionNote>
      ) : null}
    </article>
  );
}

function BidsTab({
  detail,
  allowed,
  locked,
  onAction,
}: {
  detail: MarketplaceJobDetail;
  allowed: (action: string, permission?: boolean) => boolean;
  locked: boolean;
  onAction: (action: PendingAction) => void;
}) {
  const { t } = useTranslation();
  if (detail.bids.length === 0) {
    return (
      <MarketplaceEmpty title={t("marketplace.bids.emptyTitle", "No bids yet")}>
        <p>{t("marketplace.bids.emptyBody", "Invite workers or publish an approved listing to receive bids.")}</p>
      </MarketplaceEmpty>
    );
  }
  return (
    <div className={styles.cardGrid}>
      {detail.bids.map((bid) => (
        <article className={styles.card} key={bid.bidId} data-testid="bid-card">
          <header className={styles.cardHeader}>
            <div>
              <h4 className={styles.cardTitle}>{bid.worker.displayName || bid.worker.principalId}</h4>
              <p className={styles.cardSubtitle}>
                {humanizeToken(bid.worker.partyType)} · <span className={styles.mono}>{bid.bidId}</span>
              </p>
            </div>
            <StatusBadge status={bid.status} />
          </header>
          <dl className={styles.kv}>
            <div>
              <dt>{t("marketplace.bids.amount", "Bid amount")}</dt>
              <dd>{formatMoney(bid.amount)}</dd>
            </div>
            <div>
              <dt>{t("marketplace.bids.schedule", "Schedule")}</dt>
              <dd>{bid.schedule ?? "—"}</dd>
            </div>
            <div>
              <dt>{t("marketplace.bids.validity", "Valid until")}</dt>
              <dd>{formatDate(bid.validityUntil)}</dd>
            </div>
            <div>
              <dt>{t("marketplace.bids.termsDigest", "Terms digest")}</dt>
              <dd className={styles.mono}>{bid.termsDigest || "—"}</dd>
            </div>
          </dl>
          {bid.milestoneTerms ? <p>{bid.milestoneTerms}</p> : null}
          {bid.credentials.length > 0 ? (
            <p className={styles.muted}>
              {t("marketplace.bids.credentials", "Credentials: {{list}}", { list: bid.credentials.join(", ") })}
            </p>
          ) : null}
          {allowed("accept-bid") && bid.status === "submitted" ? (
            <div className={styles.inlineActions}>
              <button
                type="button"
                className={styles.primaryButton}
                disabled={locked}
                onClick={() =>
                  onAction({
                    command: "accept-bid",
                    label: t("marketplace.bids.accept", "Accept bid {{bidId}}", { bidId: bid.bidId }),
                    bidId: bid.bidId,
                    impact: t(
                      "marketplace.bids.acceptImpact",
                      "Accepts {{amount}} from {{worker}} as the fixed price. No work starts until the order is funded.",
                      { amount: formatMoney(bid.amount), worker: bid.worker.displayName || bid.worker.principalId },
                    ),
                  })
                }
              >
                {t("marketplace.bids.acceptShort", "Accept bid")}
              </button>
            </div>
          ) : null}
        </article>
      ))}
    </div>
  );
}

function ActivityTab({ detail }: { detail: MarketplaceJobDetail }) {
  const { t } = useTranslation();
  if (detail.activity.length === 0) {
    return (
      <MarketplaceEmpty title={t("marketplace.activity.emptyTitle", "No activity recorded yet")}>
        <p>{t("marketplace.activity.emptyBody", "Every state change and command appears here in order.")}</p>
      </MarketplaceEmpty>
    );
  }
  return (
    <ol className={styles.timeline}>
      {detail.activity.map((event) => (
        <li key={event.eventId}>
          <div className={styles.timelineHeader}>
            <strong>{humanizeToken(event.action)}</strong>
            <span className={styles.muted}>{formatDateTime(event.at)}</span>
          </div>
          <p>{event.summary}</p>
          <p className={styles.muted}>
            {t("marketplace.activity.actor", "Actor: {{actor}}", { actor: event.actor })}
            {event.receiptRef ? ` · ${t("marketplace.activity.receipt", "Receipt: {{ref}}", { ref: event.receiptRef })}` : ""}
          </p>
        </li>
      ))}
    </ol>
  );
}

function EvidenceTab({
  detail,
  allowed,
  locked,
  onAction,
}: {
  detail: MarketplaceJobDetail;
  allowed: (action: string, permission?: boolean) => boolean;
  locked: boolean;
  onAction: (action: PendingAction) => void;
}) {
  const { t } = useTranslation();
  const deliverable = detail.milestones.find((milestone) => milestone.state !== "released");
  return (
    <div className={styles.stack}>
      {detail.evidence.length === 0 ? (
        <MarketplaceEmpty title={t("marketplace.evidence.emptyTitle", "Waiting for the worker or the next milestone")}>
          <p>
            {t(
              "marketplace.evidence.emptyBody",
              "Deliveries appear here with their evidence references and execution receipt.",
            )}
          </p>
        </MarketplaceEmpty>
      ) : (
        <div className={styles.cardGrid}>
          {detail.evidence.map((delivery) => (
            <article className={styles.card} key={delivery.deliveryId} data-testid="delivery-card">
              <header className={styles.cardHeader}>
                <div>
                  <h4 className={styles.cardTitle}>{delivery.milestoneId}</h4>
                  <p className={styles.cardSubtitle}>
                    <span className={styles.mono}>{delivery.deliveryId}</span> · {formatDateTime(delivery.submittedAt)}
                  </p>
                </div>
                <StatusBadge status={delivery.status} />
              </header>
              <dl className={styles.kv}>
                <div>
                  <dt>{t("marketplace.evidence.refs", "Evidence references")}</dt>
                  <dd className={styles.mono}>{delivery.evidenceRefs.join(", ") || "—"}</dd>
                </div>
                <div>
                  <dt>{t("marketplace.evidence.executionReceipt", "Execution receipt")}</dt>
                  <dd className={styles.mono}>{delivery.executionReceiptRef ?? "—"}</dd>
                </div>
                <div>
                  <dt>{t("marketplace.evidence.digest", "Digest")}</dt>
                  <dd className={styles.mono}>{delivery.digest ?? "—"}</dd>
                </div>
                <div>
                  <dt>{t("marketplace.evidence.attestations", "Attestations")}</dt>
                  <dd className={styles.mono}>{delivery.attestationRefs.join(", ") || "—"}</dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      )}
      {allowed("deliver") && deliverable ? (
        <div className={styles.inlineActions}>
          <button
            type="button"
            className={styles.button}
            disabled={locked}
            onClick={() =>
              onAction({
                command: "deliver",
                label: t("marketplace.milestones.deliver", "Submit delivery for {{title}}", { title: deliverable.title }),
                milestoneId: deliverable.milestoneId,
                requiresEvidence: true,
                impact: t(
                  "marketplace.milestones.deliverImpact",
                  "Records evidence and an execution receipt. It does not approve completion or move funds.",
                ),
              })
            }
          >
            {t("marketplace.evidence.submit", "Submit delivery")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function PaymentsTab({ detail }: { detail: MarketplaceJobDetail }) {
  const { t } = useTranslation();
  if (detail.payments.length === 0) {
    return (
      <MarketplaceEmpty title={t("marketplace.payments.emptyTitle", "No payments recorded yet")}>
        <p>
          {t(
            "marketplace.payments.emptyBody",
            "Reservations, releases and refunds appear here with their rail state and receipt.",
          )}
        </p>
      </MarketplaceEmpty>
    );
  }
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <caption className={styles.srOnly}>{t("marketplace.payments.caption", "Payments for this order")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("marketplace.payments.kind", "Kind")}</th>
            <th scope="col">{t("marketplace.payments.milestone", "Milestone")}</th>
            <th scope="col">{t("marketplace.payments.amount", "Amount")}</th>
            <th scope="col">{t("marketplace.payments.status", "Status")}</th>
            <th scope="col">{t("marketplace.payments.rail", "Rail state")}</th>
            <th scope="col">{t("marketplace.payments.receipt", "Receipt")}</th>
            <th scope="col">{t("marketplace.payments.at", "At")}</th>
          </tr>
        </thead>
        <tbody>
          {detail.payments.map((payment) => (
            <tr key={payment.paymentId}>
              <td>{humanizeToken(payment.kind)}</td>
              <td className={styles.mono}>{payment.milestoneId ?? "—"}</td>
              <td>{formatMoney(payment.amount)}</td>
              <td>
                <StatusBadge status={payment.status} />
              </td>
              <td>{humanizeToken(payment.railState)}</td>
              <td className={styles.mono}>{payment.receiptRef ?? "—"}</td>
              <td>{formatDateTime(payment.at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DisputeTab({
  detail,
  allowed,
  locked,
  onAction,
  onOpenDispute,
}: {
  detail: MarketplaceJobDetail;
  allowed: (action: string, permission?: boolean) => boolean;
  locked: boolean;
  onAction: (action: PendingAction) => void;
  onOpenDispute: (disputeId: string) => void;
}) {
  const { t } = useTranslation();
  if (!detail.dispute) {
    const milestone = detail.milestones[0];
    return (
      <div className={styles.stack}>
        <MarketplaceEmpty title={t("marketplace.job.dispute.emptyTitle", "No dispute on this job")}>
          <p>
            {t(
              "marketplace.job.dispute.emptyBody",
              "A dispute freezes only the affected milestone and its funds, not unrelated progress.",
            )}
          </p>
        </MarketplaceEmpty>
        {allowed("dispute", true) && milestone ? (
          <div className={styles.inlineActions}>
            <button
              type="button"
              className={styles.button}
              disabled={locked}
              onClick={() =>
                onAction({
                  command: "dispute",
                  label: t("marketplace.milestones.dispute", "Open a dispute on {{title}}", { title: milestone.title }),
                  milestoneId: milestone.milestoneId,
                  requiresReason: true,
                  impact: t(
                    "marketplace.milestones.disputeImpact",
                    "Freezes only this milestone's {{amount}}. Unrelated milestones keep moving.",
                    { amount: formatMoney(milestone.amount) },
                  ),
                })
              }
            >
              <Gavel size={14} aria-hidden="true" />
              {t("marketplace.milestones.disputeShort", "Open dispute")}
            </button>
          </div>
        ) : null}
      </div>
    );
  }
  const dispute = detail.dispute;
  return (
    <article className={styles.card}>
      <header className={styles.cardHeader}>
        <div>
          <h4 className={styles.cardTitle}>{t("marketplace.job.dispute.heading", "Dispute {{id}}", { id: shortId(dispute.disputeId) })}</h4>
          <p className={styles.cardSubtitle}>
            {t("marketplace.job.dispute.milestone", "Milestone {{milestone}} · {{amount}}", {
              milestone: dispute.milestoneId,
              amount: formatMoney(dispute.amount),
            })}
          </p>
        </div>
        <StatusBadge status={dispute.status} />
      </header>
      <dl className={styles.kv}>
        <div>
          <dt>{t("marketplace.disputes.opened", "Opened")}</dt>
          <dd>{formatDateTime(dispute.openedAt)}</dd>
        </div>
        <div>
          <dt>{t("marketplace.disputes.deadline", "Deadline")}</dt>
          <dd>{formatDate(dispute.deadline)}</dd>
        </div>
        <div>
          <dt>{t("marketplace.disputes.resolver", "Resolver")}</dt>
          <dd>{dispute.resolver ?? t("marketplace.disputes.noResolver", "Not appointed yet")}</dd>
        </div>
      </dl>
      <div className={styles.inlineActions}>
        <button type="button" className={styles.button} onClick={() => onOpenDispute(dispute.disputeId)}>
          {t("marketplace.job.dispute.openCase", "Open dispute case")}
        </button>
      </div>
    </article>
  );
}
