import { BadgeCheck, CircleSlash, Fingerprint, ShieldQuestion, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { TraceEntry, TraceRecord } from "./controlPlaneContract";
import type { ControlPlaneError } from "./controlPlaneClient";
import type { TraceVerificationState } from "./useControlPlane";
import {
  entryArguments,
  entryFacts,
  entryFileChanges,
  entryTool,
  serializeArguments,
  shortHash,
  verdictTone,
} from "./tracePresentation";
import { FileDiffView } from "./FileDiffView";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./ControlPlane.module.css";

interface TraceDrawerProps {
  trace: TraceRecord | null;
  loading: boolean;
  error: ControlPlaneError | null;
  verification: TraceVerificationState;
  onVerify(document: Record<string, unknown>, publicKeyPem: string): void;
  onVerifyTampered(document: Record<string, unknown>, publicKeyPem: string): void;
}

function stamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : value || "—";
}

function HashLink({ prev, own }: { prev: string; own: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.hashRow}>
      <span className={styles.hashLabel}>{t("controlPlane.trace.prevHash", "prev")}</span>
      <code>{open ? prev : shortHash(prev)}</code>
      <span aria-hidden="true">→</span>
      <span className={styles.hashLabel}>{t("controlPlane.trace.hash", "hash")}</span>
      <code>{open ? own : shortHash(own)}</code>
      <button
        type="button"
        className={styles.hashLink}
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
      >
        {open
          ? t("controlPlane.trace.foldHash", "Fold hashes")
          : t("controlPlane.trace.fullHash", "Full hashes")}
      </button>
    </div>
  );
}

function EntryCard({ entry, index }: { entry: TraceEntry; index: number }) {
  const { t } = useTranslation();
  const tone = verdictTone(entry.verdict);
  const tool = entryTool(entry);
  const args = serializeArguments(entryArguments(entry));
  const facts = entryFacts(entry);
  const changes = entryFileChanges(entry);
  return (
    <li className={styles.chainItem} data-tone={tone}>
      <span className={styles.chainMarker} aria-hidden="true">
        {index + 1}
      </span>
      <div className={styles.entryCard}>
        <header className={styles.entryHead}>
          <span className={styles.badge} data-tone={tone}>
            {entry.verdict}
          </span>
          <span className={styles.kind}>{entry.kind.replace(/_/g, " ")}</span>
          <span className={styles.dim}>
            {t("controlPlane.trace.seq", "entry {{seq}}", { seq: entry.seq })}
          </span>
          <span className={styles.dim}>{stamp(entry.ts)}</span>
        </header>
        <h3 className={styles.entrySubject}>{entry.subject}</h3>
        <p className={styles.entryReason}>{entry.reason}</p>

        {tool || args ? (
          <div className={styles.toolBlock}>
            <div className={styles.toolHead}>
              <span>{t("controlPlane.trace.tool", "Tool")}</span>
              <code>{tool ?? t("controlPlane.trace.toolUnknown", "not recorded")}</code>
            </div>
            {args ? <pre className={styles.args}>{args}</pre> : null}
          </div>
        ) : null}

        {facts.length > 0 ? (
          <dl className={styles.entryFacts}>
            {facts.map((fact) => (
              <div key={fact.label}>
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {changes.map((change) => (
          <FileDiffView
            key={change.path}
            path={change.path}
            before={change.before}
            after={change.after}
          />
        ))}

        <HashLink prev={entry.prevHash} own={entry.hash} />
      </div>
    </li>
  );
}

export function TraceDrawer({
  trace,
  loading,
  error,
  verification,
  onVerify,
  onVerifyTampered,
}: TraceDrawerProps) {
  const { t } = useTranslation();

  if (loading) {
    return (
      <p className={styles.loading} role="status">
        {t("controlPlane.trace.loading", "Reading the signed bundle…")}
      </p>
    );
  }
  if (error) {
    return (
      <div className={styles.failure} role="alert">
        <h2>{t("controlPlane.trace.readFailed", "That bundle could not be read")}</h2>
        <p>{error.message}</p>
      </div>
    );
  }
  if (!trace) {
    return (
      <p className={styles.dim}>
        {t("controlPlane.trace.selectOne", "Select a trace to walk its chain.")}
      </p>
    );
  }

  const result = verification.result;
  const bad = result && !result.valid;

  return (
    <article className={styles.drawer} aria-labelledby="cp-trace-title">
      <header className={styles.drawerHeader}>
        <div>
          <p className={page.eyebrow}>
            {t("controlPlane.trace.eyebrow", "Dirgha Guard trace · offline-verifiable")}
          </p>
          <h2 id="cp-trace-title">
            <code>{trace.traceId || trace.id}</code>
            <span className={styles.badge} data-tone={trace.valid ? "approved" : "expired"}>
              {trace.valid
                ? t("controlPlane.trace.valid", "Valid")
                : t("controlPlane.trace.invalid", "Invalid")}
            </span>
          </h2>
          <p className={styles.dim}>
            {trace.source} · {t("controlPlane.trace.entryCount", "{{count}} entries", { count: trace.entryCount })}{" "}
            · {stamp(trace.createdAt)}
          </p>
        </div>
        <div className={styles.verifyActions}>
          <button
            className={page.primaryButton}
            type="button"
            disabled={verification.running}
            onClick={() => onVerify(trace.document, trace.publicKeyPem)}
          >
            <BadgeCheck size={14} />
            {verification.running
              ? t("controlPlane.trace.verifying", "Verifying…")
              : t("controlPlane.trace.verify", "Verify bundle")}
          </button>
          <button
            className={page.secondaryButton}
            type="button"
            disabled={verification.running}
            onClick={() => onVerifyTampered(trace.document, trace.publicKeyPem)}
          >
            <ShieldQuestion size={14} />
            {t("controlPlane.trace.verifyTampered", "Verify a tampered copy")}
          </button>
        </div>
      </header>

      <dl className={styles.facts}>
        <div>
          <dt>{t("controlPlane.trace.chainHead", "Chain head")}</dt>
          <dd title={trace.chainHead}>
            <code>{shortHash(trace.chainHead, 16, 8)}</code>
          </dd>
        </div>
        <div>
          <dt>{t("controlPlane.trace.signer", "Signer")}</dt>
          <dd title={trace.signerFingerprint ?? ""}>
            <Fingerprint size={12} aria-hidden="true" />{" "}
            <code>{trace.signerFingerprint ? shortHash(trace.signerFingerprint, 16, 6) : "—"}</code>
          </dd>
        </div>
        <div>
          <dt>{t("controlPlane.trace.storedReason", "Stored verdict")}</dt>
          <dd>{trace.verificationReason ?? t("controlPlane.trace.noReason", "valid at ingest")}</dd>
        </div>
      </dl>

      {verification.error ? (
        <p className={styles.notice} role="status">
          {verification.error.message}
        </p>
      ) : null}

      {result ? (
        <div className={styles.verdictCard} data-tone={result.valid ? "allow" : "refuse"} role="status">
          <strong>
            {result.valid ? <BadgeCheck size={15} /> : <CircleSlash size={15} />}
            {result.valid
              ? t("controlPlane.trace.resultValid", "Valid")
              : t("controlPlane.trace.resultInvalid", "Invalid")}
          </strong>
          <p>
            {t("controlPlane.trace.resultChecked", "{{checked}} of {{total}} entries checked.", {
              checked: result.checkedCount,
              total: trace.entryCount,
            })}
            {result.reason ? ` ${result.reason}` : ""}
            {typeof result.failedIndex === "number"
              ? ` ${t("controlPlane.trace.resultFailedIndex", "First failing entry: #{{index}}.", {
                  index: result.failedIndex,
                })}`
              : ""}
          </p>
          {verification.tampered ? (
            <p className={styles.dim}>
              {t(
                "controlPlane.trace.tamperedNote",
                "This verdict is for a deliberately mutated copy: entry #{{index}} {{field}} was changed from “{{before}}” to “{{after}}” after signing.",
                {
                  index: verification.tampered.entryIndex,
                  field: verification.tampered.field,
                  before: verification.tampered.before,
                  after: verification.tampered.after,
                },
              )}
            </p>
          ) : null}
          <span className={styles.flags}>
            {result.chainValid === undefined ? null : (
              <span data-ok={result.chainValid}>
                {result.chainValid ? "chain ok" : "chain broken"}
              </span>
            )}
            {result.signatureValid === undefined ? null : (
              <span data-ok={result.signatureValid}>
                {result.signatureValid ? "signature ok" : "signature not proven"}
              </span>
            )}
          </span>
        </div>
      ) : null}

      {bad ? (
        <p className={styles.statement} data-tone="expired">
          <TriangleAlert size={14} />
          {t(
            "controlPlane.trace.badStatement",
            "A bundle that fails here is not downgraded to a warning: the ledger keeps it as evidence that the chain or the signature did not hold.",
          )}
        </p>
      ) : null}

      <ol className={styles.chain}>
        {trace.entries.map((entry, index) => (
          <EntryCard key={`${entry.seq}-${entry.hash}`} entry={entry} index={index} />
        ))}
      </ol>
    </article>
  );
}
