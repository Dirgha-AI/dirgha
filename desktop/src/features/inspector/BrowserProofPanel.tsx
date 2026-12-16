import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  BrowserProofDetail,
  BrowserProofSummary,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { InspectorEmpty } from "./InspectorEmpty";
import {
  resolveScreenshotDataUrl,
  useDesktopEvidenceSync,
} from "./useDesktopEvidenceSync";
import styles from "./Inspector.module.css";

/**
 * Latest headless-browser proofs inside the Artifacts tab.
 *
 * The list comes from `browser/proof/list`; selecting one reads
 * `browser/proof/read`, which returns metadata plus base64 screenshot data
 * for files up to 2 MB. When the screenshot is unavailable the panel says
 * so honestly (missing / too large / not recorded) instead of guessing.
 */
function formatTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function imageMime(path: string): string {
  return path.toLowerCase().endsWith(".jpg") ||
    path.toLowerCase().endsWith(".jpeg")
    ? "image/jpeg"
    : "image/png";
}

function isExternalUrl(value: string): boolean {
  return value.startsWith("https://") || value.startsWith("http://");
}

export function BrowserProofPanel({ runtime }: { runtime: ClientRuntime }) {
  const { t } = useTranslation();
  const [proofs, setProofs] = useState<BrowserProofSummary[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<BrowserProofDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const evidenceSync = useDesktopEvidenceSync();
  const [screenshotOmitted, setScreenshotOmitted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    runtime
      .request("browser/proof/list", { limit: 20 })
      .then((response) => {
        if (cancelled) return;
        setProofs(response.proofs);
        setLoading(false);
        if (response.proofs.length > 0) {
          setSelectedId(response.proofs[0].id);
        }
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    setDetail(null);
    runtime
      .request("browser/proof/read", { id: selectedId })
      .then((response) => {
        if (cancelled) return;
        setDetail(response);
        setDetailLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setDetailError(cause instanceof Error ? cause.message : String(cause));
        setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, selectedId]);

  const resetEvidenceSync = evidenceSync.reset;
  useEffect(() => {
    resetEvidenceSync();
    setScreenshotOmitted(false);
  }, [selectedId, resetEvidenceSync]);

  const syncSelected = () => {
    if (!detail) return;
    const { screenshotDataUrl, screenshotOmitted: omitted } =
      resolveScreenshotDataUrl(detail.screenshot, imageMime(detail.proof.path));
    setScreenshotOmitted(omitted);
    const payload: Record<string, unknown> = {
      proof: detail.proof,
      reason: detail.reason ?? null,
    };
    if (screenshotDataUrl) {
      payload.screenshotDataUrl = screenshotDataUrl;
    }
    if (omitted) {
      payload.screenshotOmitted = true;
    }
    void evidenceSync.sync("browser-proof", detail.proof.sessionId, payload);
  };

  const reasonText = (reason: string | null): string => {
    switch (reason) {
      case "missing":
        return t("inspector.browserProof.missing", "Screenshot file is missing.");
      case "too_large":
        return t(
          "inspector.browserProof.tooLarge",
          "Screenshot file exceeds 2 MB.",
        );
      case "outside_screenshots":
        return t(
          "inspector.browserProof.outside",
          "Screenshot is outside the screenshots folder.",
        );
      case "no_screenshot":
      default:
        return t(
          "inspector.browserProof.noScreenshot",
          "No screenshot was recorded for this proof.",
        );
    }
  };

  return (
    <section
      aria-label={t("inspector.browserProof.title", "Browser proof")}
    >
      <p className={styles.eyebrow}>
        {t("inspector.browserProof.eyebrow", "Browser proof")}
      </p>
      <h3>{t("inspector.browserProof.title", "Browser proof")}</h3>
      {loading ? (
        <p className={styles.artifactNotice} role="status">
          {t("inspector.browserProof.loading", "Loading browser proof…")}
        </p>
      ) : null}
      {error ? (
        <p className={styles.panelError} role="alert">
          {error}
        </p>
      ) : null}
      {!loading && !error && proofs !== null && proofs.length === 0 ? (
        <InspectorEmpty
          label={t(
            "inspector.browserProof.empty",
            "No browser proof has been recorded yet.",
          )}
          compact
        />
      ) : null}
      {!loading && proofs !== null && proofs.length > 0 ? (
        <>
          <div className={styles.artifactList}>
            {proofs.map((proof) => (
              <button
                type="button"
                key={proof.id}
                data-active={selectedId === proof.id}
                onClick={() => setSelectedId(proof.id)}
              >
                <span>{proof.action}</span>
                <strong>
                  {proof.title || proof.url || proof.path || proof.id}
                </strong>
                <small>{formatTime(proof.createdAt)}</small>
              </button>
            ))}
          </div>
          {detailLoading ? (
            <p className={styles.artifactNotice} role="status">
              {t("inspector.browserProof.loading", "Loading browser proof…")}
            </p>
          ) : null}
          {detailError ? (
            <p className={styles.panelError} role="alert">
              {detailError}
            </p>
          ) : null}
          {!detailLoading && !detailError && detail ? (
            <div className={styles.artifactPreview}>
              <div className={styles.artifactPreviewActions}>
                <button
                  type="button"
                  disabled={
                    !evidenceSync.usable || evidenceSync.phase === "syncing"
                  }
                  title={
                    evidenceSync.usable
                      ? undefined
                      : t(
                          "inspector.browserProof.syncUnavailable",
                          "Connect a control plane in Settings to sync evidence.",
                        )
                  }
                  onClick={syncSelected}
                >
                  {evidenceSync.phase === "syncing"
                    ? t("inspector.browserProof.syncing", "Syncing…")
                    : t("inspector.browserProof.sync", "Sync to control plane")}
                </button>
              </div>
              {evidenceSync.phase === "syncing" ? (
                <p className={styles.artifactNotice} role="status">
                  {t("inspector.browserProof.syncing", "Syncing…")}
                </p>
              ) : null}
              {evidenceSync.phase === "done" ? (
                <p className={styles.artifactNotice} role="status">
                  {t("inspector.browserProof.synced", "Synced to control plane.")}{" "}
                  {screenshotOmitted
                    ? t(
                        "inspector.browserProof.screenshotOmitted",
                        "Screenshot was too large and was omitted; metadata only was synced.",
                      )
                    : null}
                </p>
              ) : null}
              {evidenceSync.phase === "error" && evidenceSync.error ? (
                <p className={styles.panelError} role="alert">
                  {evidenceSync.error}
                </p>
              ) : null}
              {detail.screenshot ? (
                <img
                  className={styles.artifactRender}
                  src={`data:${imageMime(detail.proof.path)};base64,${detail.screenshot}`}
                  alt={t(
                    "inspector.browserProof.screenshotAlt",
                    "Browser screenshot",
                  )}
                />
              ) : (
                <p className={styles.artifactNotice}>
                  {t(
                    "inspector.browserProof.screenshotUnavailable",
                    "Screenshot unavailable.",
                  )}{" "}
                  {reasonText(detail.reason)}
                </p>
              )}
              <dl className={styles.metadata}>
                <div>
                  <dt>{t("inspector.browserProof.action", "Action")}</dt>
                  <dd>{detail.proof.action}</dd>
                </div>
                <div>
                  <dt>{t("inspector.browserProof.url", "URL")}</dt>
                  <dd>
                    {isExternalUrl(detail.proof.url) ? (
                      <a
                        href={detail.proof.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {detail.proof.url}
                      </a>
                    ) : (
                      (detail.proof.url || "—")
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{t("inspector.browserProof.fieldTitle", "Title")}</dt>
                  <dd>{detail.proof.title || "—"}</dd>
                </div>
                <div>
                  <dt>{t("inspector.browserProof.session", "Session")}</dt>
                  <dd>{detail.proof.sessionId}</dd>
                </div>
                <div>
                  <dt>{t("inspector.browserProof.time", "Time")}</dt>
                  <dd>
                    <time dateTime={detail.proof.createdAt}>
                      {formatTime(detail.proof.createdAt)}
                    </time>
                  </dd>
                </div>
                {detail.proof.path ? (
                  <div>
                    <dt>{t("inspector.browserProof.file", "Screenshot file")}</dt>
                    <dd>{detail.proof.path}</dd>
                  </div>
                ) : null}
              </dl>
              {detail.proof.contentPreview ? (
                <pre>{detail.proof.contentPreview}</pre>
              ) : null}
              {isExternalUrl(detail.proof.url) ? (
                <p className={styles.artifactNotice}>
                  <a
                    href={detail.proof.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("inspector.browserProof.openLink", "Open page")}
                  </a>
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
