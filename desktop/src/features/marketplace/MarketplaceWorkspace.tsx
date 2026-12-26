/**
 * Marketplace workspace: one top-level navigation entry with six sub-views.
 *
 * The secondary sidebar (horizontal tabs on narrow screens) switches between
 * Overview (workers and open requests), Jobs/Orders, Wallet, Receipts,
 * Disputes and Reputation. Every sub-view is also a deep link (see routes.ts).
 */

import {
  Award,
  ClipboardList,
  FileCheck2,
  Gavel,
  LayoutGrid,
  RefreshCw,
  Store,
  Wallet as WalletIcon,
  WifiOff,
} from "lucide-react";
import { useMemo, type ComponentType } from "react";
import { useTranslation } from "react-i18next";

import type { Project } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { DisputesView } from "./DisputesView";
import { HubView } from "./HubView";
import { JobsView } from "./JobsView";
import { MarketplaceErrorState, MarketplaceLoading } from "./MarketplaceStates";
import { ReputationView } from "./ReputationView";
import { ReceiptsView } from "./ReceiptsView";
import { WalletView } from "./WalletView";
import {
  createMarketplaceClient,
  MarketplaceError,
  type MarketplaceClient,
} from "./marketplaceClient";
import {
  MARKETPLACE_SECTIONS,
  type MarketplaceRoute,
  type MarketplaceSection,
} from "./routes";
import { useMarketplaceResource } from "./useMarketplaceResource";
import styles from "./MarketplaceWorkspace.module.css";

const SECTION_ICONS: Record<MarketplaceSection, ComponentType<{ size?: number; "aria-hidden"?: boolean }>> = {
  hub: LayoutGrid,
  jobs: ClipboardList,
  wallet: WalletIcon,
  receipts: FileCheck2,
  disputes: Gavel,
  reputation: Award,
};

export interface MarketplaceWorkspaceProps {
  runtime: ClientRuntime;
  project: Project | null;
  projects: Project[];
  route: MarketplaceRoute;
  onRouteChange: (route: MarketplaceRoute) => void;
  onSelectProject?: (projectId: string) => void;
  /** Injectable client for tests; production builds one over the runtime. */
  client?: MarketplaceClient;
}

export function MarketplaceWorkspace({
  runtime,
  project,
  projects,
  route,
  onRouteChange,
  onSelectProject,
  client: injectedClient,
}: MarketplaceWorkspaceProps) {
  const { t } = useTranslation();
  const client = useMemo(
    () => injectedClient ?? createMarketplaceClient(runtime),
    [injectedClient, runtime],
  );
  const status = useMarketplaceResource("marketplace:status", () => client.status());
  const statusData = status.data;

  const activeMeta =
    MARKETPLACE_SECTIONS.find((section) => section.id === route.section) ??
    MARKETPLACE_SECTIONS[0];

  const serviceBlocked =
    statusData !== null &&
    (!statusData.configured || !statusData.reachable);

  return (
    <div className={styles.page} data-testid="marketplace-workspace">
      <header className={styles.header}>
        <div className={styles.headerTitle}>
          <span className={styles.eyebrow}>
            <Store size={14} aria-hidden="true" />
            {t("marketplace.eyebrow", "Marketplace")}
          </span>
          <h1>{t("marketplace.title", "Marketplace")}</h1>
          <p>
            {t(
              "marketplace.lede",
              "Jobs/Orders, Wallet, Receipts, Disputes and Reputation under one entry. Abundance is the order and payment system of record; Dirgha records the evidence.",
            )}
          </p>
        </div>
        <div className={styles.headerControls}>
          <label className={styles.workspaceSelect}>
            <span>{t("marketplace.workspace", "Workspace")}</span>
            {projects.length > 0 && onSelectProject ? (
              <select
                value={project?.id ?? ""}
                onChange={(event) => {
                  if (event.target.value) onSelectProject(event.target.value);
                }}
              >
                {projects.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.displayName}
                  </option>
                ))}
              </select>
            ) : (
              <strong>{project?.displayName ?? t("marketplace.noWorkspace", "No workspace")}</strong>
            )}
          </label>
          <span
            className={styles.connectionChip}
            data-connected={statusData?.reachable === true}
            data-testid="marketplace-connection"
          >
            {statusData?.reachable ? (
              <Store size={14} aria-hidden="true" />
            ) : (
              <WifiOff size={14} aria-hidden="true" />
            )}
            {status.phase === "loading" && !statusData
              ? t("marketplace.connection.checking", "Checking marketplace service…")
              : statusData?.reachable
                ? statusData.simulation
                  ? t("marketplace.connection.simulated", "Connected · simulated rail")
                  : t("marketplace.connection.connected", "Connected to Abundance")
                : statusData?.configured
                  ? t("marketplace.connection.unreachable", "Marketplace service unreachable")
                  : t("marketplace.connection.notConfigured", "Marketplace service not connected")}
          </span>
        </div>
      </header>

      {!statusData && (status.phase === "idle" || status.phase === "loading") ? (
        <MarketplaceLoading label={t("marketplace.status.loading", "Checking the marketplace service…")} />
      ) : !statusData && status.error ? (
        <MarketplaceErrorState error={status.error} onRetry={status.reload} />
      ) : serviceBlocked && statusData ? (
        <ServiceBlocked
          configured={statusData.configured}
          baseUrl={statusData.baseUrl}
          message={statusData.message}
          onRetry={status.reload}
          retrying={status.phase === "loading"}
        />
      ) : (
        <div className={styles.layout}>
          <nav className={styles.subnav} aria-label={t("marketplace.subnav", "Marketplace sections")}>
            <h2 className={styles.subnavHeading}>{t("marketplace.subnavHeading", "Marketplace")}</h2>
            {MARKETPLACE_SECTIONS.map((section) => {
              const Icon = SECTION_ICONS[section.id];
              const active = route.section === section.id;
              return (
                <button
                  key={section.id}
                  type="button"
                  className={styles.subnavButton}
                  data-active={active}
                  data-marketplace-section={section.id}
                  aria-current={active ? "page" : undefined}
                  onClick={() => onRouteChange({ section: section.id })}
                >
                  <Icon size={16} aria-hidden={true} />
                  {t(section.labelKey, section.label)}
                </button>
              );
            })}
          </nav>
          <div className={styles.main}>
            <div className={styles.breadcrumb} aria-label={t("marketplace.breadcrumb", "Marketplace location")}>
              <span>{t("marketplace.title", "Marketplace")}</span>
              <span aria-hidden="true">/</span>
              <strong>{t(activeMeta.labelKey, activeMeta.label)}</strong>
            </div>
            {route.section === "hub" ? (
              <HubView client={client} onRouteChange={onRouteChange} />
            ) : route.section === "jobs" ? (
              <JobsView client={client} route={route} onRouteChange={onRouteChange} />
            ) : route.section === "wallet" ? (
              <WalletView client={client} route={route} onRouteChange={onRouteChange} />
            ) : route.section === "receipts" ? (
              <ReceiptsView client={client} />
            ) : route.section === "disputes" ? (
              <DisputesView client={client} route={route} onRouteChange={onRouteChange} />
            ) : (
              <ReputationView client={client} route={route} onRouteChange={onRouteChange} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ServiceBlocked({
  configured,
  baseUrl,
  message,
  onRetry,
  retrying,
}: {
  configured: boolean;
  baseUrl: string | null;
  message: string | null;
  onRetry: () => void;
  retrying: boolean;
}) {
  const { t } = useTranslation();
  const error = new MarketplaceError(
    configured ? "unreachable" : "not-configured",
    message ??
      (configured
        ? "The marketplace service could not be reached."
        : "The marketplace service is not configured."),
  );
  return (
    <div className={styles.blocked} data-testid="marketplace-blocked">
      <MarketplaceErrorState
        error={error}
        onRetry={error.retryable ? onRetry : undefined}
        retrying={retrying}
      />
      <div className={styles.blockedActions}>
        <button type="button" className={styles.button} onClick={onRetry} disabled={retrying}>
          <RefreshCw size={14} aria-hidden="true" />
          {retrying
            ? t("marketplace.retrying", "Checking…")
            : t("marketplace.checkAgain", "Check connection again")}
        </button>
        {baseUrl ? (
          <span className={styles.muted}>
            {t("marketplace.serviceUrl", "Service: {{url}}", { url: baseUrl })}
          </span>
        ) : null}
      </div>
    </div>
  );
}
