/**
 * Receipts: filter by job, worker, status and kind; inspect the bundle; verify
 * offline; export. Execution proof and financial settlement are separate
 * receipt kinds, and `legacy-unchecked` never renders as a green check.
 */

import { Download, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import {
  MarketplaceEmpty,
  MarketplaceErrorState,
  MarketplaceLoading,
  ScreenMeta,
  StaleBanner,
  StatusBadge,
} from "./MarketplaceStates";
import { downloadJson } from "./download";
import { formatDateTime, humanizeToken, shortId } from "./format";
import type { MarketplaceClient, MarketplaceReceipt } from "./marketplaceClient";
import {
  verifyReceiptOffline,
  type OfflineVerification,
} from "./receiptVerification";
import { useMarketplaceResource } from "./useMarketplaceResource";
import styles from "./MarketplaceWorkspace.module.css";

const RECEIPT_KINDS = [
  "terms",
  "policy-decision",
  "execution",
  "approval",
  "payment-attempt",
  "rail-settlement",
  "dispute-resolution",
] as const;

const RECEIPT_STATUSES = ["verified", "legacy-unchecked", "failed"] as const;

interface ReceiptFilters {
  jobId: string;
  workerId: string;
  status: string;
  kind: string;
}

const EMPTY_FILTERS: ReceiptFilters = {
  jobId: "",
  workerId: "",
  status: "",
  kind: "",
};

function hasFilters(filters: ReceiptFilters): boolean {
  return Object.values(filters).some((value) => value.trim().length > 0);
}

export function ReceiptsView({ client }: { client: MarketplaceClient }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<ReceiptFilters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<ReceiptFilters>(EMPTY_FILTERS);
  const [verifications, setVerifications] = useState<Record<string, OfflineVerification>>({});
  const key = useMemo(() => `receipts:${JSON.stringify(applied)}`, [applied]);
  const resource = useMarketplaceResource(key, () =>
    client.receipts({
      ...(applied.jobId.trim() ? { jobId: applied.jobId.trim() } : {}),
      ...(applied.workerId.trim() ? { workerId: applied.workerId.trim() } : {}),
      ...(applied.status ? { status: applied.status } : {}),
      ...(applied.kind ? { kind: applied.kind } : {}),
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
  const attention = (data?.receipts ?? []).filter(
    (receipt) =>
      receipt.status === "failed" ||
      (receipt.externalState &&
        !["settled", "confirmed", "released", "completed"].includes(
          receipt.externalState.toLowerCase(),
        )),
  );

  const verify = (receipt: MarketplaceReceipt) => {
    setVerifications((current) => ({
      ...current,
      [receipt.receiptId]: verifyReceiptOffline(receipt),
    }));
  };

  return (
    <section className={styles.view} aria-labelledby="marketplace-receipts-heading">
      <header className={styles.screenHeader}>
        <div>
          <h2 id="marketplace-receipts-heading">{t("marketplace.receipts.title", "Receipts")}</h2>
          <p>
            {t(
              "marketplace.receipts.lede",
              "Signed terms, policy decisions, execution evidence, approvals, payment attempts and final rail state — kept distinct.",
            )}
          </p>
        </div>
        <div className={styles.inlineActions}>
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              if (data) {
                downloadJson("marketplace-receipts.json", {
                  exportedAt: new Date().toISOString(),
                  filters: applied,
                  receipts: data.receipts,
                });
              }
            }}
            disabled={!data || data.receipts.length === 0}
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
        visibility="private"
        freshness={data?.freshness ?? null}
        permissions={data?.permissions ?? null}
      />

      <form className={styles.toolbar} onSubmit={apply} aria-label={t("marketplace.receipts.filters", "Receipt filters")}>
        <label className={styles.field}>
          <span>{t("marketplace.receipts.jobId", "Job id")}</span>
          <input
            className={styles.input}
            value={draft.jobId}
            onChange={(event) => setDraft({ ...draft, jobId: event.target.value })}
            placeholder="job_…"
          />
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.receipts.workerId", "Worker id")}</span>
          <input
            className={styles.input}
            value={draft.workerId}
            onChange={(event) => setDraft({ ...draft, workerId: event.target.value })}
          />
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.receipts.status", "Status")}</span>
          <select
            className={styles.select}
            value={draft.status}
            onChange={(event) => setDraft({ ...draft, status: event.target.value })}
          >
            <option value="">{t("marketplace.receipts.anyStatus", "Any status")}</option>
            {RECEIPT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {humanizeToken(status)}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.receipts.kind", "Kind")}</span>
          <select
            className={styles.select}
            value={draft.kind}
            onChange={(event) => setDraft({ ...draft, kind: event.target.value })}
          >
            <option value="">{t("marketplace.receipts.anyKind", "Any kind")}</option>
            {RECEIPT_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {humanizeToken(kind)}
              </option>
            ))}
          </select>
        </label>
        <div className={styles.toolbarActions}>
          <button type="submit" className={styles.primaryButton}>
            <Search size={14} aria-hidden="true" />
            {t("marketplace.receipts.apply", "Apply filters")}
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
        <MarketplaceLoading label={t("marketplace.receipts.loading", "Loading receipts…")} />
      ) : resource.phase === "offline" && !data && resource.error ? (
        <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
      ) : data ? (
        <>
          {resource.phase === "offline" && resource.error ? (
            <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
          ) : null}
          {attention.length > 0 ? (
            <div className={styles.banner} data-tone="warning" role="status">
              <ShieldCheck size={16} aria-hidden="true" />
              <div>
                <strong>
                  {t("marketplace.receipts.attentionTitle", "{{count}} receipt(s) need attention", {
                    count: attention.length,
                  })}
                </strong>
                <p>
                  {t(
                    "marketplace.receipts.attentionBody",
                    "A failed attempt or a missing external confirmation is shown explicitly; it is not a successful payment.",
                  )}
                </p>
              </div>
            </div>
          ) : null}
          {data.receipts.length === 0 ? (
            <MarketplaceEmpty
              title={
                filtered
                  ? t("marketplace.receipts.noMatchTitle", "No receipts match these filters")
                  : t("marketplace.receipts.emptyTitle", "No receipts for this wallet yet")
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
                  ? t("marketplace.receipts.noMatchBody", "Clear the filters to see every receipt.")
                  : t(
                      "marketplace.receipts.emptyBody",
                      "Receipts appear when a job action occurs. Failed attempts and missing external confirmations are listed too.",
                    )}
              </p>
            </MarketplaceEmpty>
          ) : (
            <div className={styles.stack}>
              {data.receipts.map((receipt) => {
                const verification = verifications[receipt.receiptId];
                return (
                  <article className={styles.card} key={receipt.receiptId} data-testid="receipt-card">
                    <header className={styles.cardHeader}>
                      <div>
                        <h4 className={styles.cardTitle}>
                          {humanizeToken(receipt.kind)} · <span className={styles.mono}>{shortId(receipt.receiptId)}</span>
                        </h4>
                        <p className={styles.cardSubtitle}>
                          {t("marketplace.receipts.jobLine", "Job {{jobId}} · issued {{at}}", {
                            jobId: receipt.jobId,
                            at: formatDateTime(receipt.issuedAt),
                          })}
                        </p>
                      </div>
                      <StatusBadge status={receipt.status} />
                    </header>
                    <p>{receipt.summary}</p>
                    <dl className={styles.kv}>
                      <div>
                        <dt>{t("marketplace.receipts.milestone", "Milestone")}</dt>
                        <dd className={styles.mono}>{receipt.milestoneId ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.receipts.worker", "Worker")}</dt>
                        <dd className={styles.mono}>{receipt.workerId ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.receipts.external", "External rail state")}</dt>
                        <dd>{receipt.externalState ? humanizeToken(receipt.externalState) : "—"}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.receipts.digest", "Digest")}</dt>
                        <dd className={styles.mono}>{receipt.digest ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.receipts.signer", "Signer")}</dt>
                        <dd>
                          {receipt.signer
                            ? `${receipt.signer.keyId} · ${receipt.signer.issuer || t("marketplace.receipts.issuerUnknown", "issuer not stated")}`
                            : t("marketplace.receipts.noSigner", "No signer attached")}
                          {receipt.signer?.expiresAt
                            ? ` · ${t("marketplace.receipts.keyExpires", "key expires {{date}}", {
                                date: formatDateTime(receipt.signer.expiresAt),
                              })}`
                            : ""}
                        </dd>
                      </div>
                    </dl>
                    {verification ? (
                      <div
                        className={styles.banner}
                        data-tone={
                          verification.status === "verified"
                            ? "success"
                            : verification.status === "failed"
                              ? "danger"
                              : "warning"
                        }
                        role="status"
                        data-testid="receipt-verification"
                      >
                        <div>
                          <strong>
                            {t("marketplace.receipts.offlineResult", "Offline check: {{status}}", {
                              status: humanizeToken(verification.status),
                            })}
                          </strong>
                          <p>{verification.note}</p>
                          {verification.errors.length > 0 ? (
                            <ul>
                              {verification.errors.map((error) => (
                                <li key={error}>{error}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                    <div className={styles.inlineActions}>
                      <button
                        type="button"
                        className={styles.button}
                        onClick={() => verify(receipt)}
                      >
                        <ShieldCheck size={14} aria-hidden="true" />
                        {t("marketplace.receipts.verifyOffline", "Verify offline")}
                      </button>
                      <button
                        type="button"
                        className={styles.button}
                        onClick={() =>
                          downloadJson(`receipt-${receipt.receiptId}.json`, {
                            exportedAt: new Date().toISOString(),
                            receipt,
                            verification: verification ?? null,
                          })
                        }
                      >
                        <Download size={14} aria-hidden="true" />
                        {t("marketplace.receipts.exportOne", "Export receipt")}
                      </button>
                    </div>
                    <details className={styles.details}>
                      <summary>{t("marketplace.receipts.inspect", "Inspect bundle")}</summary>
                      <pre className={styles.codeBlock}>
                        {JSON.stringify(receipt.bundle ?? receipt, null, 2)}
                      </pre>
                    </details>
                  </article>
                );
              })}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
