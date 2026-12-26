/**
 * Reputation: capability-specific completion, cancellation and dispute counts
 * with issuer, sample period and evidence references. A private aggregate is
 * distinct from consented public badges, and a new profile is never inferred
 * to be untrustworthy.
 */

import { Award, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  MarketplaceEmpty,
  MarketplaceErrorState,
  MarketplaceLoading,
  ScreenMeta,
  StaleBanner,
  StatusBadge,
} from "./MarketplaceStates";
import { formatDate, formatDateTime, humanizeToken } from "./format";
import type { MarketplaceClient, MarketplaceReputationProfile } from "./marketplaceClient";
import type { MarketplaceRoute } from "./routes";
import { useMarketplaceResource } from "./useMarketplaceResource";
import styles from "./MarketplaceWorkspace.module.css";

export function ReputationView({
  client,
  route,
  onRouteChange,
}: {
  client: MarketplaceClient;
  route: MarketplaceRoute;
  onRouteChange: (route: MarketplaceRoute) => void;
}) {
  const { t } = useTranslation();
  const key = `reputation:${route.principalId ?? ""}`;
  const resource = useMarketplaceResource(key, () =>
    client.reputation(route.principalId ? { principalId: route.principalId } : {}),
  );
  const data = resource.data;
  const profiles = data?.profiles ?? [];
  const selected =
    (route.principalId
      ? profiles.find((profile) => profile.principalId === route.principalId)
      : profiles[0]) ?? null;

  return (
    <section className={styles.view} aria-labelledby="marketplace-reputation-heading">
      <header className={styles.screenHeader}>
        <div>
          <h2 id="marketplace-reputation-heading">{t("marketplace.reputation.title", "Reputation")}</h2>
          <p>
            {t(
              "marketplace.reputation.lede",
              "Contextual outcomes by capability, with issuer, sample period and evidence. There is no universal trust score.",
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
        visibility={selected?.visibility === "public-badges" ? "public" : "private"}
        freshness={data?.freshness ?? null}
        permissions={data?.permissions ?? null}
      />

      {resource.stale && resource.error ? (
        <StaleBanner error={resource.error} onRetry={resource.reload} />
      ) : null}

      {resource.phase === "loading" && !data ? (
        <MarketplaceLoading label={t("marketplace.reputation.loading", "Loading reputation profiles…")} />
      ) : resource.phase === "offline" && !data && resource.error ? (
        <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
      ) : data ? (
        <>
          {resource.phase === "offline" && resource.error ? (
            <MarketplaceErrorState error={resource.error} onRetry={resource.reload} />
          ) : null}
          {profiles.length === 0 ? (
            <MarketplaceEmpty
              title={t("marketplace.reputation.emptyTitle", "No publicly consented outcome history yet")}
              icon={<Award size={20} />}
            >
              <p>
                {t(
                  "marketplace.reputation.emptyBody",
                  "A profile is not inferred to be untrustworthy because it is new.",
                )}
              </p>
            </MarketplaceEmpty>
          ) : (
            <div className={styles.stack}>
              {profiles.length > 1 ? (
                <div className={styles.profilePicker} role="group" aria-label={t("marketplace.reputation.pick", "Profiles")}>
                  {profiles.map((profile) => (
                    <button
                      key={profile.principalId}
                      type="button"
                      className={styles.listButton}
                      data-active={profile.principalId === selected?.principalId}
                      aria-pressed={profile.principalId === selected?.principalId}
                      onClick={() =>
                        onRouteChange({ section: "reputation", principalId: profile.principalId })
                      }
                    >
                      <strong>{profile.displayName || profile.principalId}</strong>
                      <span>{profile.principalId}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {selected ? <ProfileCard profile={selected} /> : null}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

function ProfileCard({ profile }: { profile: MarketplaceReputationProfile }) {
  const { t } = useTranslation();
  const isPublic = profile.visibility === "public-badges";
  return (
    <div className={styles.stack}>
      <article className={styles.card}>
        <header className={styles.cardHeader}>
          <div>
            <h3 className={styles.cardTitle}>{profile.displayName || profile.principalId}</h3>
            <p className={styles.cardSubtitle}>
              {humanizeToken(profile.partyType)} · <span className={styles.mono}>{profile.principalId}</span>
            </p>
          </div>
          <StatusBadge
            status={isPublic ? "public" : "private"}
            label={
              isPublic
                ? t("marketplace.reputation.publicBadges", "Public badges")
                : t("marketplace.reputation.privateAggregate", "Private aggregate")
            }
          />
        </header>
        <p className={styles.muted}>
          {isPublic
            ? t(
                "marketplace.reputation.publicNote",
                "Public badges are consented outcomes published for this profile.",
              )
            : t(
                "marketplace.reputation.privateNote",
                "This aggregate is visible only to you; it is not a public badge.",
              )}
        </p>
        <p className={styles.muted}>
          {t("marketplace.reputation.updated", "Updated {{at}}", {
            at: formatDateTime(profile.updatedAt),
          })}
        </p>
        {profile.publicBadges.length > 0 ? (
          <div className={styles.chipList} aria-label={t("marketplace.reputation.badges", "Public badges")}>
            {profile.publicBadges.map((badge) => (
              <span className={styles.chip} data-tone="public" key={badge}>
                {badge}
              </span>
            ))}
          </div>
        ) : null}
      </article>

      <div className={styles.sectionBlock}>
        <div className={styles.sectionHeader}>
          <h3>{t("marketplace.reputation.capabilities", "Outcomes by capability")}</h3>
          <span>{profile.capabilities.length}</span>
        </div>
        {profile.capabilities.length === 0 ? (
          <MarketplaceEmpty title={t("marketplace.reputation.noCapabilitiesTitle", "No capability outcomes yet")}>
            <p>
              {t(
                "marketplace.reputation.noCapabilitiesBody",
                "Outcomes appear after completed or disputed jobs close.",
              )}
            </p>
          </MarketplaceEmpty>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className={styles.srOnly}>
                {t("marketplace.reputation.caption", "Capability outcomes")}
              </caption>
              <thead>
                <tr>
                  <th scope="col">{t("marketplace.reputation.col.capability", "Capability")}</th>
                  <th scope="col">{t("marketplace.reputation.col.completed", "Completed")}</th>
                  <th scope="col">{t("marketplace.reputation.col.cancelled", "Cancelled")}</th>
                  <th scope="col">{t("marketplace.reputation.col.disputed", "Disputed")}</th>
                  <th scope="col">{t("marketplace.reputation.col.period", "Sample period")}</th>
                  <th scope="col">{t("marketplace.reputation.col.evidence", "Evidence")}</th>
                  <th scope="col">{t("marketplace.reputation.col.issuer", "Issuer")}</th>
                </tr>
              </thead>
              <tbody>
                {profile.capabilities.map((capability) => (
                  <tr key={capability.capabilityId}>
                    <td>
                      <strong>{capability.label || capability.capabilityId}</strong>
                    </td>
                    <td>{capability.completed}</td>
                    <td>{capability.cancelled}</td>
                    <td>{capability.disputed}</td>
                    <td>
                      {capability.samplePeriodStart || capability.samplePeriodEnd
                        ? `${formatDate(capability.samplePeriodStart)} – ${formatDate(capability.samplePeriodEnd)}`
                        : "—"}
                    </td>
                    <td className={styles.mono}>{capability.evidenceRefs.join(", ") || "—"}</td>
                    <td>{capability.issuer || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <article className={styles.card}>
        <header className={styles.cardHeader}>
          <h4 className={styles.cardTitle}>{t("marketplace.reputation.appeal", "Appeal and correction")}</h4>
        </header>
        {profile.appealRoute || profile.correctionRoute ? (
          <dl className={styles.kv}>
            {profile.appealRoute ? (
              <div>
                <dt>{t("marketplace.reputation.appealRoute", "Appeal route")}</dt>
                <dd>
                  {/^(https?:|mailto:)/.test(profile.appealRoute) ? (
                    <a href={profile.appealRoute} target="_blank" rel="noreferrer">
                      {profile.appealRoute}
                    </a>
                  ) : (
                    <span className={styles.mono}>{profile.appealRoute}</span>
                  )}
                </dd>
              </div>
            ) : null}
            {profile.correctionRoute ? (
              <div>
                <dt>{t("marketplace.reputation.correctionRoute", "Correction route")}</dt>
                <dd>
                  {/^(https?:|mailto:)/.test(profile.correctionRoute) ? (
                    <a href={profile.correctionRoute} target="_blank" rel="noreferrer">
                      {profile.correctionRoute}
                    </a>
                  ) : (
                    <span className={styles.mono}>{profile.correctionRoute}</span>
                  )}
                </dd>
              </div>
            ) : null}
          </dl>
        ) : (
          <p className={styles.muted}>
            {t("marketplace.reputation.noAppeal", "No appeal or correction route is published for this profile.")}
          </p>
        )}
      </article>
    </div>
  );
}
