/**
 * Extensions — install, review permissions, enable, update, remove.
 *
 * The page is a view over `useExtensions`. It never loads a manifest's code,
 * never installs without a press, and never enables without showing the
 * capability prompt first. When no registry or native bridge is configured the
 * list is replaced by the reason and the controls are disabled (fail closed).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { FileUp, Package, RefreshCw, Trash2 } from "lucide-react";
import { useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { NARROW_LAYOUT } from "../../../app/layout";
import { useMediaQuery } from "../../../app/useMediaQuery";
import { confirmAction } from "../../../platform/confirmAction";
import { BusyButton } from "../../../components/BusyButton";
import page from "../../management/ManagementWorkspace.module.css";
import { OperationError } from "../../management/OperationError";
import { desktopExtensionRegistry } from "./desktopExtensionRegistry";
import { ExtensionPermissionPrompt } from "./ExtensionPermissionPrompt";
import {
  capabilityLabel,
  extensionStateLabel,
  extensionUpdateLabel,
} from "./extensionPresentation";
import type {
  ExtensionRegistryClient,
  InstalledExtension,
} from "./extensionRegistry";
import styles from "./ExtensionsManagerPage.module.css";
import { useExtensions } from "./useExtensions";

/** The one thing the page needs from the desktop runtime: a package picker. */
export interface ExtensionPackagePicker {
  pickFile(): Promise<string | null>;
}

interface ExtensionsManagerPageProps {
  /** Present on desktop; a browser window cannot pick a local package path. */
  runtime?: ExtensionPackagePicker | null;
  /** Tests inject a fake; production resolves the native bridge once. */
  client?: ExtensionRegistryClient;
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."));
    reader.readAsText(file);
  });
}

export function ExtensionsManagerPage({
  runtime = null,
  client,
}: ExtensionsManagerPageProps) {
  const { t } = useTranslation();
  const registry = useMemo(() => client ?? desktopExtensionRegistry(), [client]);
  const extensions = useExtensions(registry);
  const narrow = useMediaQuery(NARROW_LAYOUT);
  const installPending = useRef(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [manifestText, setManifestText] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [pendingEnable, setPendingEnable] = useState<InstalledExtension | null>(null);

  const unavailable = extensions.unavailableReason !== null;
  const busy = extensions.loading;

  const loadManifestFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      setManifestText(await readFileText(file));
      setFileError(null);
    } catch (error: unknown) {
      setFileError(error instanceof Error ? error.message : String(error));
    }
  };

  const submitInstall = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // The form, not BusyButton's onAsync, owns this operation. Block a
    // repeated submit before React renders the hook's loading state.
    if (installPending.current || unavailable || busy || manifestText.trim() === "") return;
    installPending.current = true;
    try {
      if (await extensions.installFromManifest(manifestText)) {
        setManifestText("");
        setFileError(null);
        setInstallOpen(false);
      }
    } finally {
      installPending.current = false;
    }
  };

  const installPackage = async () => {
    if (!runtime) return;
    let path: string | null;
    try {
      path = await runtime.pickFile();
    } catch (error: unknown) {
      setFileError(error instanceof Error ? error.message : String(error));
      return;
    }
    if (path) {
      setFileError(null);
      await extensions.installFromPackage(path);
    }
  };

  const toggle = (extension: InstalledExtension) => {
    if (extension.enabled) {
      return extensions.setEnabled(extension, false);
    }
    setPendingEnable(extension);
  };

  const confirmEnable = async () => {
    const pending = pendingEnable;
    if (!pending) return;
    if (await extensions.setEnabled(pending, true)) setPendingEnable(null);
  };

  const update = async (extension: InstalledExtension): Promise<void> => {
    const version = extension.updateAvailable?.version;
    if (!version) return;
    const confirmed = await confirmAction(
      t(
        "extensions.updateConfirm",
        "Update “{{name}}” from {{from}} to {{to}}? The host replaces its files.",
        { name: extension.name, from: extension.version, to: version },
      ),
      { confirmLabel: t("extensions.update", "Update") },
    );
    // The button's lock must include both confirmation and the mutation.
    if (confirmed) await extensions.update(extension);
  };

  const remove = async (extension: InstalledExtension): Promise<void> => {
    const confirmed = await confirmAction(
      t(
        "extensions.removeConfirm",
        "Remove “{{name}}” {{version}}? Its files are deleted and it stops running.",
        { name: extension.name, version: extension.version },
      ),
      { destructive: true, confirmLabel: t("extensions.remove", "Remove") },
    );
    if (confirmed) await extensions.remove(extension);
  };

  return (
    <section
      className={page.page}
      data-narrow={narrow}
      aria-labelledby="extensions-title"
      aria-busy={busy}
    >
      <header className={page.pageHeader}>
        <div>
          <h1 id="extensions-title">{t("extensions.title", "Extensions")}</h1>
          <p>
            {t(
              "extensions.description",
              "Install local extensions, review the capabilities they request, then enable, update or remove them. Extension code runs in the Dirgha host, never in this window.",
            )}
          </p>
        </div>
        <div className={page.formActions}>
          <BusyButton
            className={page.secondaryButton}
            busy={busy}
            busyLabel={t("extensions.reloading", "Reloading…")}
            disabled={unavailable}
            onAsync={extensions.refresh}
          >
            <RefreshCw size={14} />
            {t("extensions.reload", "Reload")}
          </BusyButton>
          <BusyButton
            className={page.primaryButton}
            busy={busy}
            disabled={unavailable}
            onAsync={() => setInstallOpen(true)}
          >
            <FileUp size={14} />
            {t("extensions.install", "Install from manifest")}
          </BusyButton>
        </div>
      </header>

      {unavailable ? (
        <p className={page.warningBlock} role="status">
          {t("extensions.unavailable", "Extensions are unavailable here.")}{" "}
          {extensions.unavailableReason}
        </p>
      ) : null}
      {extensions.error || extensions.operation ? (
        <OperationError
          error={extensions.operation ?? extensions.error}
          title={extensions.operation
            ? t("extensions.errors.operationTitle", "The extension change could not be completed")
            : t("extensions.errors.loadTitle", "Extensions could not be loaded")}
          explanation={extensions.operation
            ? t("extensions.errors.operationExplanation", "Check the extension host and try again. The requested change was not confirmed.")
            : t("extensions.errors.loadExplanation", "Check the extension host connection and try again. Your installed snapshot is retained when it is available.")}
          onRetry={extensions.operation
            ? (extensions.canRetryOperation ? extensions.retryOperation : undefined)
            : extensions.refresh}
          retrying={busy}
          focus={!pendingEnable}
        />
      ) : null}

      {installOpen ? (
        <form
          className={page.formCard}
          aria-label={t("extensions.installForm", "Install extension")}
          onSubmit={(event) => void submitInstall(event)}
        >
          <header>
            <h2>{t("extensions.installTitle", "Install from a local manifest")}</h2>
          </header>
          <p>
            {t(
              "extensions.installHelp",
              "Choose a dirgha.extension/1 JSON file or paste it. The extension is installed disabled: you review its capabilities and enable it yourself.",
            )}
          </p>
          <label className={styles.fileField}>
            {t("extensions.manifestFile", "Manifest file")}
            <input
              type="file"
              accept=".json,application/json"
              disabled={busy || unavailable}
              onChange={(event) => void loadManifestFile(event.target.files?.[0])}
            />
          </label>
          {fileError ? <p className={page.errorBanner}>{fileError}</p> : null}
          <label className={styles.manifestField}>
            {t("extensions.manifestJson", "Manifest JSON")}
            <textarea
              value={manifestText}
              rows={8}
              spellCheck={false}
              disabled={busy || unavailable}
              placeholder={'{"schema": "dirgha.extension/1", "id": "…"}'}
              onChange={(event) => setManifestText(event.target.value)}
            />
          </label>
          <footer className={page.formActions}>
            {runtime ? (
              <BusyButton
                className={page.secondaryButton}
                busy={busy}
                onAsync={installPackage}
              >
                <Package size={14} />
                {t("extensions.installPackage", "Install package…")}
              </BusyButton>
            ) : null}
            <button
              className={page.secondaryButton}
              type="button"
              onClick={() => {
                setInstallOpen(false);
                setFileError(null);
              }}
            >
              {t("extensions.cancel", "Cancel")}
            </button>
            <BusyButton
              className={page.primaryButton}
              type="submit"
              busy={busy}
              disabled={unavailable || manifestText.trim() === ""}
              // The form still owns submission and only closes on a real result.
            >
              {t("extensions.installAction", "Install")}
            </BusyButton>
          </footer>
        </form>
      ) : null}

      {busy && extensions.extensions.length === 0 && !extensions.error && !extensions.operation ? (
        <p className={page.emptyState} role="status">
          <RefreshCw size={16} className={page.spinner} aria-hidden={true} />
          {t("extensions.loading", "Reading installed extensions…")}
        </p>
      ) : extensions.extensions.length > 0 ? (
        <ul className={styles.list}>
          {extensions.extensions.map((extension) => {
            const updateLabel = extensionUpdateLabel(extension, t);
            return (
              <li
                key={extension.id}
                className={styles.row}
                data-narrow={narrow}
                data-enabled={extension.enabled}
                data-failed={Boolean(extension.error)}
              >
                <div className={styles.rowMain}>
                  <div className={styles.rowTitle}>
                    <strong>{extension.name}</strong>
                    <span className={styles.version}>v{extension.version}</span>
                    {updateLabel ? (
                      <span className={styles.updateBadge}>{updateLabel}</span>
                    ) : null}
                    <span className={page.badge} data-status={extension.enabled ? "enabled" : "disabled"}>
                      {extensionStateLabel(extension, t)}
                    </span>
                  </div>
                  {extension.description ? <p>{extension.description}</p> : null}
                  {extension.capabilities.length > 0 ? (
                    <ul className={styles.capabilities}>
                      {extension.capabilities.map((capability) => (
                        <li key={capability}>{capabilityLabel(capability, t)}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className={styles.noCapabilities}>
                      {t("extensions.noCapabilities", "Requests no capabilities.")}
                    </p>
                  )}
                  {extension.error ? (
                    <p className={page.errorBanner}>{extension.error}</p>
                  ) : null}
                </div>
                <div className={styles.rowActions}>
                  <BusyButton
                    type="button"
                    role="switch"
                    aria-checked={extension.enabled}
                    aria-label={
                      extension.enabled
                        ? t("extensions.disable", "Disable {{name}}", { name: extension.name })
                        : t("extensions.enable", "Enable {{name}}", { name: extension.name })
                    }
                    className={styles.toggle}
                    data-on={extension.enabled}
                    busy={busy}
                    disabled={unavailable || Boolean(extension.error)}
                    onAsync={() => toggle(extension)}
                  >
                    <span className={styles.toggleTrack} aria-hidden="true" />
                    <span className={styles.toggleText}>
                      {extension.enabled
                        ? t("extensions.on", "On")
                        : t("extensions.off", "Off")}
                    </span>
                  </BusyButton>
                  <BusyButton
                    className={page.secondaryButton}
                    busy={busy}
                    disabled={unavailable || !extension.updateAvailable}
                    onAsync={() => update(extension)}
                  >
                    {t("extensions.update", "Update")}
                  </BusyButton>
                  <BusyButton
                    className={styles.dangerButton}
                    busy={busy}
                    disabled={unavailable}
                    onAsync={() => remove(extension)}
                  >
                    <Trash2 size={14} />
                    {t("extensions.remove", "Remove")}
                  </BusyButton>
                </div>
              </li>
            );
          })}
        </ul>
      ) : extensions.error ? null : (
        <div className={page.cardList}>
          <p className={page.emptyCopy}>
            {unavailable
              ? t(
                  "extensions.emptyUnavailable",
                  "No extensions can be listed because no extension host is connected.",
                )
              : t(
                  "extensions.empty",
                  "No extensions installed. Install a local manifest to review what it requests before enabling it.",
                )}
          </p>
        </div>
      )}

      {pendingEnable ? (
        <ExtensionPermissionPrompt
          extension={pendingEnable}
          busy={busy}
          onCancel={() => setPendingEnable(null)}
          onConfirm={confirmEnable}
        />
      ) : null}
    </section>
  );
}
