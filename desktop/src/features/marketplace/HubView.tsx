/**
 * Marketplace hub: workers and open requests.
 *
 * Filters are hard filters sent to the service; an empty result is explained
 * separately from an offline or unindexed directory.
 */

import { RefreshCw, Search, Users } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import {
  MarketplaceEmpty,
  MarketplaceErrorState,
  MarketplaceLoading,
  PermissionNote,
  ScreenMeta,
  StaleBanner,
  StatusBadge,
} from "./MarketplaceStates";
import { formatDate, formatDateTime, formatMoney, humanizeToken } from "./format";
import type { MarketplaceClient } from "./marketplaceClient";
import type { MarketplaceRoute } from "./routes";
import { useMarketplaceResource } from "./useMarketplaceResource";
import styles from "./MarketplaceWorkspace.module.css";

const PARTY_TYPES = ["agent", "human", "robot", "guild", "factory", "organization"] as const;

interface HubFilters {
  partyType: string;
  capability: string;
  jurisdiction: string;
  query: string;
}

const EMPTY_FILTERS: HubFilters = {
  partyType: "",
  capability: "",
  jurisdiction: "",
  query: "",
};

function hasFilters(filters: HubFilters): boolean {
  return Object.values(filters).some((value) => value.trim().length > 0);
}

export function HubView({
  client,
  onRouteChange,
}: {
  client: MarketplaceClient;
  onRouteChange: (route: MarketplaceRoute) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<HubFilters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<HubFilters>(EMPTY_FILTERS);
  const key = useMemo(() => `hub:${JSON.stringify(applied)}`, [applied]);
  const resource = useMarketplaceResource(key, () =>
    client.workers({
      ...(applied.partyType ? { partyType: applied.partyType } : {}),
      ...(applied.capability.trim() ? { capability: applied.capability.trim() } : {}),
      ...(applied.jurisdiction.trim() ? { jurisdiction: applied.jurisdiction.trim() } : {}),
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

  return (
    <section className={styles.view} aria-labelledby="marketplace-hub-heading">
      <header className={styles.screenHeader}>
        <div>
          <h2 id="marketplace-hub-heading">
            {t("marketplace.hub.title", "Workers and open requests")}
          </h2>
          <p>
            {t(
              "marketplace.hub.lede",
              "Compare signed capabilities, responsible principals and fixed price bases. Filter on hard requirements; no popularity score is shown.",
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
        visibility="public"
        freshness={data?.freshness ?? null}
        permissions={data?.permissions ?? null}
      />

      <form className={styles.toolbar} onSubmit={apply} aria-label={t("marketplace.hub.filters", "Worker filters")}>
        <label className={styles.field}>
          <span>{t("marketplace.hub.partyType", "Party type")}</span>
          <select
            className={styles.select}
            value={draft.partyType}
            onChange={(event) => setDraft({ ...draft, partyType: event.target.value })}
          >
            <option value="">{t("marketplace.hub.anyParty", "Any party")}</option>
            {PARTY_TYPES.map((type) => (
              <option key={type} value={type}>
                {humanizeToken(type)}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.hub.capability", "Capability")}</span>
          <input
            className={styles.input}
            value={draft.capability}
            onChange={(event) => setDraft({ ...draft, capability: event.target.value })}
            placeholder="image-labeling"
          />
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.hub.jurisdiction", "Jurisdiction")}</span>
          <input
            className={styles.input}
            value={draft.jurisdiction}
            onChange={(event) => setDraft({ ...draft, jurisdiction: event.target.value })}
            placeholder="NL"
          />
        </label>
        <label className={styles.field}>
          <span>{t("marketplace.hub.search", "Search")}</span>
          <input
            className={styles.input}
            value={draft.query}
            onChange={(event) => setDraft({ ...draft, query: event.target.value })}
            placeholder={t("marketplace.hub.searchPlaceholder", "Name or category")}
          />
        </label>
        <div className={styles.toolbarActions}>
          <button type="submit" className={styles.primaryButton}>
            <Search size={14} aria-hidden="true" />
            {t("marketplace.hub.apply", "Apply filters")}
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
        <MarketplaceLoading label={t("marketplace.hub.loading", "Loading workers and open requests…")} />
      ) : resource.phase === "offline" && !data && resource.error ? (
        <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
      ) : data ? (
        <>
          {resource.phase === "offline" && resource.error ? (
            <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
          ) : null}
          <div className={styles.sectionBlock}>
            <div className={styles.sectionHeader}>
              <h3>{t("marketplace.hub.workersHeading", "Workers")}</h3>
              <span>{t("marketplace.hub.workerCount", "{{count}} listed", { count: data.workers.length })}</span>
            </div>
            {data.workers.length === 0 ? (
              <MarketplaceEmpty
                title={
                  filtered
                    ? t("marketplace.hub.noMatchTitle", "No eligible workers match your hard filters")
                    : t("marketplace.hub.noWorkersTitle", "No workers are listed in this directory yet")
                }
                icon={<Users size={20} />}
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
                        "marketplace.hub.noMatchBody",
                        "Review the filters or publish an open request. The directory answered; it simply has no match.",
                      )
                    : t(
                        "marketplace.hub.noWorkersBody",
                        "Worker profiles appear here once they are published to the directory.",
                      )}
                </p>
              </MarketplaceEmpty>
            ) : (
              <div className={styles.cardGrid}>
                {data.workers.map((worker) => (
                  <article className={styles.card} key={worker.workerId} data-testid="worker-card">
                    <header className={styles.cardHeader}>
                      <div>
                        <h4 className={styles.cardTitle}>{worker.displayName || worker.workerId}</h4>
                        <p className={styles.cardSubtitle}>
                          {humanizeToken(worker.principal.partyType)} · {worker.principal.principalId}
                        </p>
                      </div>
                      <StatusBadge status={worker.availability} />
                    </header>
                    {worker.principal.responsiblePrincipal ? (
                      <p className={styles.muted}>
                        {t("marketplace.hub.responsible", "Responsible principal: {{name}}", {
                          name: worker.principal.responsiblePrincipal,
                        })}
                      </p>
                    ) : null}
                    <dl className={styles.kv}>
                      <div>
                        <dt>{t("marketplace.hub.price", "Price")}</dt>
                        <dd>
                          {worker.price
                            ? `${formatMoney(worker.price)} / ${worker.price.basis}`
                            : t("marketplace.hub.priceQuoted", "Quoted per job")}
                        </dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.hub.region", "Region")}</dt>
                        <dd>{worker.region ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.hub.outcomes", "Outcomes")}</dt>
                        <dd>
                          {t("marketplace.hub.outcomeCounts", "{{completed}} completed · {{cancelled}} cancelled · {{disputed}} disputed", {
                            completed: worker.reputation.completed,
                            cancelled: worker.reputation.cancelled,
                            disputed: worker.reputation.disputed,
                          })}
                        </dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.hub.freshness", "Freshness")}</dt>
                        <dd>{worker.freshness ? formatDateTime(worker.freshness) : "—"}</dd>
                      </div>
                    </dl>
                    {worker.capabilities.length > 0 ? (
                      <ul className={styles.chipList} aria-label={t("marketplace.hub.capabilities", "Capabilities")}>
                        {worker.capabilities.map((capability) => (
                          <li key={capability.capabilityId} className={styles.capabilityCard}>
                            <strong>{capability.label || capability.capabilityId}</strong>
                            <span className={styles.muted}>
                              {capability.issuer || t("marketplace.hub.issuerUnknown", "Issuer not stated")}
                              {capability.expiresAt
                                ? ` · ${t("marketplace.hub.expires", "expires {{date}}", {
                                    date: formatDate(capability.expiresAt),
                                  })}`
                                : ""}
                            </span>
                            <StatusBadge status={capability.status} />
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className={styles.muted}>
                        {t("marketplace.hub.noCapabilities", "No signed capabilities are published for this worker.")}
                      </p>
                    )}
                    {worker.categories.length > 0 ? (
                      <p className={styles.muted}>
                        {t("marketplace.hub.categories", "Categories: {{categories}}", {
                          categories: worker.categories.join(", "),
                        })}
                      </p>
                    ) : null}
                    {worker.reputation.publicBadges.length > 0 ? (
                      <p className={styles.muted}>
                        {t("marketplace.hub.badges", "Public badges: {{badges}}", {
                          badges: worker.reputation.publicBadges.join(", "),
                        })}
                      </p>
                    ) : null}
                    {worker.contactRoute ? (
                      <p className={styles.contactRow}>
                        <span>{t("marketplace.hub.contact", "Contact / invite route:")}</span>{" "}
                        {/^(https?:|mailto:)/.test(worker.contactRoute) ? (
                          <a href={worker.contactRoute} target="_blank" rel="noreferrer">
                            {worker.contactRoute}
                          </a>
                        ) : (
                          <span className={styles.mono}>{worker.contactRoute}</span>
                        )}
                      </p>
                    ) : null}
                    {data.permissions.canInvite ? null : (
                      <PermissionNote>
                        {t(
                          "marketplace.hub.inviteDenied",
                          "Inviting workers requires the invite permission for your role.",
                        )}
                      </PermissionNote>
                    )}
                  </article>
                ))}
              </div>
            )}
          </div>

          <div className={styles.sectionBlock}>
            <div className={styles.sectionHeader}>
              <h3>{t("marketplace.hub.openRequestsHeading", "Open requests")}</h3>
              <span>
                {t("marketplace.hub.requestCount", "{{count}} public", {
                  count: data.openRequests.length,
                })}
              </span>
            </div>
            {data.openRequests.length === 0 ? (
              <MarketplaceEmpty title={t("marketplace.hub.noRequestsTitle", "No public open requests right now")}>
                <p>
                  {t(
                    "marketplace.hub.noRequestsBody",
                    "Published requests appear here with their budget, deadline and region.",
                  )}
                </p>
              </MarketplaceEmpty>
            ) : (
              <div className={styles.cardGrid}>
                {data.openRequests.map((request) => (
                  <article className={styles.card} key={request.jobId} data-testid="open-request-card">
                    <header className={styles.cardHeader}>
                      <div>
                        <h4 className={styles.cardTitle}>{request.title}</h4>
                        <p className={styles.cardSubtitle}>{request.jobId}</p>
                      </div>
                      <StatusBadge status={request.visibility} />
                    </header>
                    <p>{request.summary}</p>
                    <dl className={styles.kv}>
                      <div>
                        <dt>{t("marketplace.hub.budget", "Budget")}</dt>
                        <dd>{formatMoney(request.budget)}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.hub.deadline", "Deadline")}</dt>
                        <dd>{formatDate(request.deadline)}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.hub.region", "Region")}</dt>
                        <dd>{request.region ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>{t("marketplace.hub.published", "Published")}</dt>
                        <dd>{formatDate(request.publishedAt)}</dd>
                      </div>
                    </dl>
                    {request.capabilities.length > 0 ? (
                      <p className={styles.muted}>
                        {t("marketplace.hub.capabilitiesList", "Capabilities: {{list}}", {
                          list: request.capabilities.join(", "),
                        })}
                      </p>
                    ) : null}
                    <div className={styles.inlineActions}>
                      <button
                        type="button"
                        className={styles.button}
                        onClick={() => onRouteChange({ section: "jobs", jobId: request.jobId })}
                      >
                        {t("marketplace.hub.viewJob", "View job")}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
