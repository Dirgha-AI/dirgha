/**
 * The marketplace catalog panel.
 *
 * A view over `useMarketplace`: browse catalog entries, open one to review its
 * capabilities, then install it through the extension registry. It renders
 * exactly three honest states besides a catalog: unavailable (with the
 * reason), empty, and failed to read. There is no placeholder entry and no
 * download from this window.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { Download, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { NARROW_LAYOUT } from "../../../app/layout";
import { useMediaQuery } from "../../../app/useMediaQuery";
import page from "../../management/ManagementWorkspace.module.css";
import { BusyButton } from "../../../components/BusyButton";
import { OperationError } from "../../management/OperationError";
import { desktopExtensionRegistry } from "../manager/desktopExtensionRegistry";
import { capabilityLabel } from "../manager/extensionPresentation";
import type { ExtensionRegistryClient } from "../manager/extensionRegistry";
import styles from "./MarketplacePanel.module.css";
import { resolveMarketplace, type MarketplaceClient } from "./marketplaceClient";
import { useMarketplace } from "./useMarketplace";

export interface MarketplacePanelProps {
  /** Tests inject a fake; production resolves the environment. */
  client?: MarketplaceClient;
  /** The registry the install action hands a manifest to. */
  registry?: ExtensionRegistryClient;
}

export function MarketplacePanel({ client, registry }: MarketplacePanelProps) {
  const { t } = useTranslation();
  const marketplace = useMemo(() => client ?? resolveMarketplace(), [client]);
  const extensionRegistry = useMemo(
    () => registry ?? desktopExtensionRegistry(),
    [registry],
  );
  const catalog = useMarketplace(marketplace, extensionRegistry);
  const narrow = useMediaQuery(NARROW_LAYOUT);

  const unavailable = catalog.unavailableReason !== null;
  const busy = catalog.loading || catalog.installing;
  const selected =
    catalog.entries.find((entry) => entry.id === catalog.selectedId) ?? null;

  return (
    <section
      className={styles.panel}
      data-narrow={narrow}
      aria-labelledby="marketplace-title"
      aria-busy={busy || catalog.detailLoading}
    >
      <header className={page.pageHeader}>
        <div>
          <h2 id="marketplace-title">
            {t("marketplace.title", "Extension marketplace")}
          </h2>
          <p>
            {t(
              "marketplace.description",
              "Browse extensions published to this window's catalog, review the capabilities each one requests, and install it disabled so you can enable it yourself.",
            )}
          </p>
        </div>
        <div className={page.formActions}>
          <BusyButton
            className={page.secondaryButton}
            busy={catalog.loading}
            busyLabel={t("marketplace.reloading", "Reloading catalog…")}
            disabled={unavailable}
            onAsync={catalog.refresh}
          >
            <RefreshCw size={14} />
            {t("marketplace.reload", "Reload catalog")}
          </BusyButton>
        </div>
      </header>

      {unavailable ? (
        <p className={page.warningBlock} role="status">
          {t("marketplace.unavailable", "The marketplace is unavailable here.")}{" "}
          {catalog.unavailableReason}
        </p>
      ) : null}
      {catalog.error ? (
        <OperationError
          error={catalog.error}
          title={t("marketplace.errors.loadTitle", "The extension catalog could not be loaded")}
          explanation={t("marketplace.errors.loadExplanation", "Check the catalog connection and try again. Existing catalog entries are retained when available.")}
          onRetry={catalog.refresh}
          retrying={catalog.loading}
        />
      ) : null}

      {catalog.loading && catalog.entries.length === 0 && !catalog.error ? (
        <p className={page.emptyState} role="status">
          <RefreshCw size={16} className={page.spinner} aria-hidden={true} />
          {t("marketplace.loading", "Reading the marketplace catalog…")}
        </p>
      ) : catalog.entries.length > 0 ? (
        <div className={styles.layout} data-narrow={narrow}>
          <ul
            className={styles.list}
            aria-label={t("marketplace.catalog", "Catalog")}
          >
            {catalog.entries.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className={styles.entry}
                  data-selected={entry.id === catalog.selectedId}
                  aria-pressed={entry.id === catalog.selectedId}
                  onClick={() => void catalog.select(entry.id)}
                >
                  <span className={styles.entryTitle}>
                    <strong>{entry.name}</strong>
                    <span className={styles.version}>v{entry.version}</span>
                  </span>
                  <span className={styles.publisher}>{entry.publisher}</span>
                  {entry.description ? (
                    <span className={styles.entryDescription}>{entry.description}</span>
                  ) : null}
                  {entry.capabilities.length > 0 ? (
                    <span className={styles.entryCapabilities}>
                      {entry.capabilities
                        .map((capability) => capabilityLabel(capability, t))
                        .join(" · ")}
                    </span>
                  ) : (
                    <span className={styles.entryCapabilities}>
                      {t("marketplace.noCapabilities", "Requests no capabilities.")}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>

          <div className={styles.detail} aria-busy={catalog.detailLoading || catalog.installing}>
            {catalog.detailError ? (
              <OperationError
                error={catalog.detailError}
                title={t("marketplace.errors.detailTitle", "Extension details could not be loaded")}
                explanation={t("marketplace.errors.detailExplanation", "Check the catalog connection and reopen this entry to try again.")}
                onRetry={() => { if (catalog.selectedId) void catalog.select(catalog.selectedId); }}
                retrying={catalog.detailLoading}
              />
            ) : catalog.detailLoading ? (
              <p className={page.emptyCopy} role="status">
                <RefreshCw size={16} className={page.spinner} aria-hidden={true} />
                {t("marketplace.detailLoading", "Reading {{name}}…", {
                  name: selected?.name ?? catalog.selectedId ?? "",
                })}
              </p>
            ) : catalog.detail ? (
              <article
                className={styles.detailCard}
                aria-labelledby="marketplace-detail-title"
              >
                <header className={styles.detailHeader}>
                  <h3 id="marketplace-detail-title">{catalog.detail.name}</h3>
                  <p className={styles.publisher}>
                    {t("marketplace.by", "by {{publisher}} · v{{version}}", {
                      publisher: catalog.detail.publisher,
                      version: catalog.detail.version,
                    })}
                  </p>
                </header>
                {catalog.detail.description ? (
                  <p className={styles.detailDescription}>
                    {catalog.detail.description}
                  </p>
                ) : null}
                <h4 className={styles.detailHeading}>
                  {t("marketplace.capabilities", "Requested capabilities")}
                </h4>
                {catalog.detail.capabilities.length > 0 ? (
                  <ul className={styles.capabilities}>
                    {catalog.detail.capabilities.map((capability) => (
                      <li key={capability}>{capabilityLabel(capability, t)}</li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.muted}>
                    {t("marketplace.noCapabilities", "Requests no capabilities.")}
                  </p>
                )}
                <p className={styles.installNote}>
                  {t(
                    "marketplace.installNote",
                    "Installing adds this extension disabled; it runs only after you review its permissions and enable it from Extensions.",
                  )}
                </p>
                <div className={page.formActions}>
                  <BusyButton
                    className={page.primaryButton}
                    busy={catalog.installing}
                    busyLabel={t("marketplace.installing", "Installing…")}
                    disabled={unavailable}
                    onAsync={catalog.install}
                  >
                    <Download size={14} />
                    {t("marketplace.install", "Install")}
                  </BusyButton>
                </div>
                {catalog.installMessage?.tone === "error" ? (
                  <OperationError
                    error={catalog.installMessage.text}
                    title={t("marketplace.errors.installTitle", "The extension could not be installed")}
                    explanation={t("marketplace.errors.installExplanation", "Check the extension host and try again. No installation was confirmed.")}
                    onRetry={catalog.install}
                    retrying={catalog.installing}
                  />
                ) : catalog.installMessage ? (
                  <p className={page.warningBlock} role="status">
                    {catalog.installMessage.text}
                  </p>
                ) : null}
              </article>
            ) : (
              <p className={page.emptyCopy}>
                {t(
                  "marketplace.select",
                  "Select an extension to review what it requests before installing it.",
                )}
              </p>
            )}
          </div>
        </div>
      ) : catalog.error ? null : (
        <div className={page.cardList}>
          <p className={page.emptyCopy}>
            {unavailable
              ? t(
                  "marketplace.emptyUnavailable",
                  "No catalog can be listed because no marketplace source is connected.",
                )
              : t(
                  "marketplace.empty",
                  "The marketplace catalog is empty; nothing is published to this window yet.",
                )}
          </p>
        </div>
      )}
    </section>
  );
}
