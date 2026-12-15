import {
  Download,
  FileJson,
  KeyRound,
  LoaderCircle,
  ShieldCheck,
  ShieldX,
  Upload,
} from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import page from "../management/ManagementWorkspace.module.css";
import styles from "./EvidencePage.module.css";
import {
  evidenceBundleFilename,
  exportEvidenceBundle,
  parseEvidenceBundle,
  verifyEvidenceBundle,
  type EvidenceBundle,
  type EvidenceVerification,
  type EvidenceVerifier,
} from "./evidenceBundle";

function formatVerificationErrors(result: EvidenceVerification): string {
  return result.errors
    .map((error) =>
      typeof error === "string"
        ? error
        : `Receipt #${error.index + 1}: ${error.errors.join("; ")}`,
    )
    .join(" ");
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "Not provided";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** File-only canonical evidence inspection; no ledger connection is implied. */
export function EvidencePage({
  verifier = verifyEvidenceBundle,
}: {
  verifier?: EvidenceVerifier;
}) {
  const { t } = useTranslation();
  const [bundle, setBundle] = useState<EvidenceBundle | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [publicKey, setPublicKey] = useState("");
  const [result, setResult] = useState<EvidenceVerification | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const verificationSequence = useRef(0);

  const invalidateVerification = () => {
    verificationSequence.current += 1;
    setResult(null);
    setError(null);
    setBusy(false);
  };

  const loadFile = async (file: File | null) => {
    const sequence = verificationSequence.current + 1;
    verificationSequence.current = sequence;
    setResult(null);
    setError(null);
    setBusy(false);
    setBundle(null);
    setFileName(null);
    if (!file) {
      setError(t("evidence.empty", "No evidence file selected."));
      return;
    }
    setFileName(file.name);
    try {
      const loaded = parseEvidenceBundle(await file.text());
      if (sequence === verificationSequence.current) setBundle(loaded);
    } catch (cause) {
      if (sequence === verificationSequence.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  };

  const verify = async () => {
    if (!bundle || !publicKey.trim() || busy) return;
    const sequence = verificationSequence.current;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const verification = await verifier(bundle, publicKey.trim());
      if (sequence === verificationSequence.current) setResult(verification);
    } catch (cause) {
      if (sequence === verificationSequence.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (sequence === verificationSequence.current) setBusy(false);
    }
  };

  const exportFile = () => {
    if (!bundle) return;
    try {
      const bytes = exportEvidenceBundle(bundle);
      const url = URL.createObjectURL(
        new Blob([bytes], { type: "application/json" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = evidenceBundleFilename(bundle);
      anchor.click();
      URL.revokeObjectURL(url);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const canClaimVerified =
    result?.ok === true &&
    result.errors.length === 0 &&
    result.verified === bundle?.receipts.length;
  const verificationState = !bundle
    ? "empty"
    : busy
      ? "checking"
      : result
        ? canClaimVerified
          ? "verified"
          : "failed"
        : "unverified";

  return (
    <section className={`${page.page} ${styles.page}`} aria-labelledby="evidence-title">
      <header className={page.pageHeader}>
        <div>
          <p className={page.eyebrow}>{t("evidence.eyebrow", "Offline evidence")}</p>
          <h1 id="evidence-title">{t("evidence.title", "Evidence")}</h1>
          <p>
            {t(
              "evidence.description",
              "Open a canonical evidence bundle, pin the issuer's Ed25519 public key, and verify every receipt locally. Import and export work without a Control Plane or ledger connection.",
            )}
          </p>
        </div>
        <div className={page.headerActions}>
          <button
            className={page.secondaryButton}
            type="button"
            disabled={!bundle || busy}
            onClick={exportFile}
          >
            <Download size={14} />
            {t("evidence.export", "Export canonical JSON")}
          </button>
        </div>
      </header>

      <div className={styles.importRow}>
        <label className={styles.filePicker}>
          <Upload size={15} />
          <span>{t("evidence.choose", "Choose evidence JSON")}</span>
          <input
            type="file"
            accept=".json,application/json"
            aria-label={t("evidence.file", "Evidence bundle JSON file")}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0] ?? null;
              event.currentTarget.value = "";
              void loadFile(file);
            }}
          />
        </label>
        <span className={styles.fileName}>
          {fileName ?? t("evidence.noFile", "No file selected")}
        </span>
      </div>

      <label className={styles.keyField}>
        <span>
          <KeyRound size={14} />
          {t("evidence.key", "Pinned Ed25519 public key (PEM)")}
        </span>
        <textarea
          aria-label={t("evidence.keyInput", "Pinned Ed25519 public key")}
          aria-describedby={error ? "evidence-error" : undefined}
          value={publicKey}
          onChange={(event) => {
            setPublicKey(event.target.value);
            invalidateVerification();
          }}
          spellCheck={false}
          rows={4}
          placeholder={"-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----"}
        />
      </label>

      <div className={styles.actions}>
        <button
          className={page.primaryButton}
          type="button"
          disabled={!bundle || !publicKey.trim() || busy}
          onClick={() => void verify()}
        >
          <ShieldCheck size={14} />
          {busy
            ? t("evidence.verifying", "Verifying…")
            : t("evidence.verify", "Verify offline")}
        </button>
        {!bundle || !publicKey.trim() ? (
          <span>{t("evidence.keyRequired", "A pinned public key is required.")}</span>
        ) : null}
      </div>

      {error ? (
        <p className={styles.error} id="evidence-error" role="alert">
          {error}
        </p>
      ) : null}

      <div
        className={styles.status}
        data-state={verificationState}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-busy={busy}
      >
        {verificationState === "empty" ? (
          <>
            <FileJson size={20} />
            <div>
              <strong>{t("evidence.emptyTitle", "No evidence bundle loaded")}</strong>
              <p>{t("evidence.emptyBody", "Choose a dirgha.evidence-bundle/1 JSON file to inspect it.")}</p>
            </div>
          </>
        ) : verificationState === "checking" ? (
          <>
            <LoaderCircle size={20} aria-hidden="true" />
            <strong>{t("evidence.checking", "Checking receipt schemas, issuers, checkpoints, and signatures…")}</strong>
          </>
        ) : verificationState === "verified" && result ? (
          <>
            <ShieldCheck size={20} />
            <div>
              <strong>{t("evidence.verified", "Verified")}</strong>
              <p>
                {t("evidence.verifiedBody", "{{verified}} of {{total}} receipts passed offline verification.", {
                  verified: result?.verified ?? 0,
                  total: bundle?.receipts.length ?? 0,
                })}
              </p>
            </div>
          </>
        ) : verificationState === "failed" ? (
          <>
            <ShieldX size={20} />
            <div>
              <strong>{t("evidence.failed", "Not verified — verification failed")}</strong>
              <p>{result ? formatVerificationErrors(result) : ""}</p>
            </div>
          </>
        ) : (
          <>
            <KeyRound size={20} />
            <div>
              <strong>{t("evidence.unverified", "Unverified")}</strong>
              <p>
                {t(
                  "evidence.unverifiedBody",
                  "The bundle is displayed as loaded, but no signature analysis has run. Enter the pinned issuer key and choose Verify offline.",
                )}
              </p>
            </div>
          </>
        )}
      </div>

      {bundle ? (
        <>
          <p className={styles.unsignedMetadata}>
            {t(
              "evidence.unsignedMetadata",
              "Bundle metadata and limitations: unsigned — not authenticated by receipt verification.",
            )}
          </p>
          <dl className={styles.metadata}>
            <div>
              <dt>Bundle ID</dt>
              <dd>{displayValue(bundle.bundleId)}</dd>
            </div>
            <div>
              <dt>Created at</dt>
              <dd>{displayValue(bundle.createdAt)}</dd>
            </div>
            <div>
              <dt>Receipts</dt>
              <dd>{bundle.receipts.length}</dd>
            </div>
            <div>
              <dt>Scope</dt>
              <dd>{displayValue(bundle.scope)}</dd>
            </div>
          </dl>

          <section className={styles.section} aria-labelledby="limitations-title">
            <h2 id="limitations-title">{t("evidence.limitations", "Limitations")}</h2>
            {Array.isArray(bundle.limitations) && bundle.limitations.length ? (
              <ul>
                {bundle.limitations.map((limitation, index) => (
                  <li key={index}>{displayValue(limitation)}</li>
                ))}
              </ul>
            ) : (
              <p>{t("evidence.noLimitations", "No limitations recorded.")}</p>
            )}
          </section>

          <section className={styles.section} aria-labelledby="receipts-title">
            <h2 id="receipts-title">{t("evidence.receipts", "Decision receipts")}</h2>
            {bundle.receipts.length ? (
              <div className={styles.receipts}>
                {bundle.receipts.map((receipt, index) => {
                  const record =
                    receipt && typeof receipt === "object"
                      ? (receipt as Record<string, unknown>)
                      : {};
                  return (
                    <article className={styles.receipt} key={`${String(record.receiptId ?? index)}-${index}`}>
                      <header>
                        <strong>{displayValue(record.actionId)}</strong>
                        <span data-decision={String(record.decision ?? "")}>
                          {displayValue(record.decision)}
                        </span>
                      </header>
                      <dl>
                        <div>
                          <dt>Reason code</dt>
                          <dd>{displayValue(record.reasonCode)}</dd>
                        </div>
                        <div>
                          <dt>Issued at</dt>
                          <dd>{displayValue(record.issuedAt)}</dd>
                        </div>
                      </dl>
                    </article>
                  );
                })}
              </div>
            ) : (
              <p>{t("evidence.noReceipts", "This bundle contains no receipts.")}</p>
            )}
          </section>
        </>
      ) : null}
    </section>
  );
}
