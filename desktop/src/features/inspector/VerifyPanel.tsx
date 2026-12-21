import { BadgeCheck, CircleSlash, ScanLine, ShieldQuestion } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { VerdictChip } from "../governance/VerdictBadge";
import type { BundleVerifier } from "./useBundleVerifier";
import { useBundleVerifier } from "./useBundleVerifier";
import { bundleEntryCount, bundleVerdicts, parseBundle } from "./verifyBundle";
import inspector from "./Inspector.module.css";
import styles from "./VerifyPanel.module.css";

/**
 * The side pane's Verify tab: paste a bundle, see whether its chain and
 * signature still hold, and what it recorded. Tamper is a button rather than a
 * claim — the pane mutates a copy and asks the same verifier, so the answer is
 * for the bytes that were actually sent.
 */
export function VerifyPanel({
  active = true,
  verifier,
}: {
  /** Kept mounted while hidden, so a pasted bundle survives a tab change. */
  active?: boolean;
  verifier?: BundleVerifier;
}) {
  const own = useBundleVerifier();
  return <VerifyPanelView verifier={verifier ?? own} active={active} />;
}

export function VerifyPanelView({
  verifier,
  active = true,
}: {
  verifier: BundleVerifier;
  active?: boolean;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);
  const [document, setDocument] = useState<Record<string, unknown> | null>(null);

  const busy = verifier.running;
  const result = verifier.result;
  const verdicts = document ? bundleVerdicts(document) : [];
  const total = document ? bundleEntryCount(document) : 0;

  const edit = (next: string) => {
    setText(next);
    // A parse complaint described the previous paste; once the text changes it
    // is stale, and keeping it would flag valid JSON the user is still typing.
    setParseError(null);
    if (!busy && (result || verifier.error)) {
      verifier.reset();
      setDocument(null);
    }
  };

  const submit = (tampered: boolean) => {
    const parsed = parseBundle(text);
    if (!parsed.ok) {
      setParseError(parsed.error);
      return;
    }
    setParseError(null);
    setDocument(parsed.bundle.document);
    // A key typed by hand wins; otherwise the record's own signer key is used.
    const key = publicKey.trim() || parsed.bundle.publicKeyPem;
    if (!publicKey.trim() && parsed.bundle.publicKeyPem) {
      setPublicKey(parsed.bundle.publicKeyPem);
    }
    if (tampered) void verifier.verifyTampered(parsed.bundle.document, key);
    else void verifier.verify(parsed.bundle.document, key);
  };

  return (
    <div className={styles.host} data-active={active}>
      <div className={inspector.content}>
        <p className={inspector.eyebrow}>
          {t("verify.eyebrow", "Offline-verifiable receipts")}
        </p>
        <h2>{t("verify.title", "Verify a bundle")}</h2>
        <p className={styles.lede}>
          {t(
            "verify.description",
            "Paste a Dirgha Guard trace bundle, or a stored trace record that contains one. Verification recomputes the hash chain and checks the Ed25519 signature against the signer's public key; it never re-signs anything.",
          )}
        </p>

        <label className={styles.field}>
          <span>{t("verify.bundle", "Bundle JSON")}</span>
          <textarea
            aria-label={t("verify.bundle", "Bundle JSON")}
            className={styles.bundleInput}
            value={text}
            onChange={(event) => edit(event.target.value)}
            spellCheck={false}
            rows={9}
            placeholder='{"schemaVersion":"dirgha.lokahi-trace.v1","entries":[…],"signature":"…"}'
          />
        </label>

        <label className={styles.field}>
          <span>{t("verify.publicKey", "Public key (PEM, optional)")}</span>
          <textarea
            aria-label={t("verify.publicKey", "Public key (PEM, optional)")}
            className={styles.keyInput}
            value={publicKey}
            onChange={(event) => setPublicKey(event.target.value)}
            spellCheck={false}
            rows={3}
            placeholder={t(
              "verify.publicKeyPlaceholder",
              "Filled from the record when it carries one",
            )}
          />
        </label>

        <div className={styles.actions}>
          <button
            className={styles.primary}
            type="button"
            disabled={busy || !text.trim() || !verifier.configured}
            onClick={() => submit(false)}
          >
            <BadgeCheck size={14} />
            {busy
              ? t("verify.verifying", "Verifying…")
              : t("verify.verify", "Verify bundle")}
          </button>
          <button
            className={styles.secondary}
            type="button"
            disabled={busy || !text.trim() || !verifier.configured}
            onClick={() => submit(true)}
          >
            <ShieldQuestion size={14} />
            {t("verify.verifyTampered", "Verify a tampered copy")}
          </button>
        </div>

        {!verifier.configured ? (
          <p className={styles.notice} role="status">
            <ScanLine size={14} aria-hidden="true" />
            {t(
              "verify.unconfigured",
              "Verification runs on the control plane, and this machine has no connection configured yet. Set it on the Control plane page, then return here.",
            )}
          </p>
        ) : null}

        {parseError ? (
          <p className={styles.error} role="alert">
            {parseError}
          </p>
        ) : null}

        {verifier.error ? (
          <p className={styles.error} role="alert">
            {verifier.error.message}
          </p>
        ) : null}

        {result ? (
          <div
            className={styles.result}
            data-tone={result.valid ? "allow" : "forbidden"}
            role="status"
          >
            <strong>
              {result.valid ? (
                <BadgeCheck size={15} />
              ) : (
                <CircleSlash size={15} />
              )}
              {result.valid
                ? t("verify.result.valid", "Chain and signature hold")
                : t("verify.result.invalid", "This bundle does not verify")}
            </strong>
            <p>
              {t(
                "verify.result.checked",
                "{{checked}} of {{total}} entries checked.",
                { checked: result.checkedCount, total },
              )}
              {result.reason ? ` ${result.reason}` : ""}
            </p>
            <dl className={styles.flags}>
              <div>
                <dt>{t("verify.result.chain", "Chain")}</dt>
                <dd data-ok={result.chainValid ?? undefined}>
                  {result.chainValid === undefined
                    ? t("verify.result.unknown", "not checked")
                    : result.chainValid
                      ? t("verify.result.chainOk", "chain ok")
                      : typeof result.failedIndex === "number"
                        ? t(
                            "verify.result.chainBrokenAt",
                            "chain broken at entry #{{seq}}",
                            { seq: result.failedIndex + 1 },
                          )
                        : t("verify.result.chainBroken", "chain broken")}
                </dd>
              </div>
              <div>
                <dt>{t("verify.result.signature", "Signature")}</dt>
                <dd data-ok={result.signatureValid ?? undefined}>
                  {result.signatureValid === undefined
                    ? t("verify.result.unknown", "not checked")
                    : result.signatureValid
                      ? t("verify.result.signatureOk", "signature ok")
                      : t("verify.result.signatureBad", "signature not proven")}
                </dd>
              </div>
            </dl>
            {verifier.tampered ? (
              <p className={styles.tamperNote}>
                {t(
                  "verify.tamperedNote",
                  "This answer is for a deliberately mutated copy, not the bundle as signed: entry #{{index}} field “{{field}}” was changed from “{{before}}” to “{{after}}”.",
                  {
                    index: verifier.tampered.entryIndex + 1,
                    field: verifier.tampered.field,
                    before: verifier.tampered.before,
                    after: verifier.tampered.after,
                  },
                )}
              </p>
            ) : null}
          </div>
        ) : null}

        {document ? (
          <section
            className={styles.verdicts}
            aria-label={t(
              "verify.verdicts.label",
              "Verdicts this bundle records",
            )}
          >
            <h3>{t("verify.verdicts.title", "Verdicts this bundle records")}</h3>
            {verdicts.length ? (
              <ul>
                {verdicts.map((verdict) => (
                  <li key={verdict.label}>
                    {verdict.tone ? (
                      <VerdictChip label={verdict.label} tone={verdict.tone} />
                    ) : (
                      <span className={styles.plainVerdict}>
                        {verdict.label}
                      </span>
                    )}
                    <span className={styles.count}>
                      {t("verify.verdicts.count", "{{count}}", {
                        count: verdict.count,
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.notice}>
                {t(
                  "verify.verdicts.none",
                  "This bundle records no policy verdict this pane can name.",
                )}
              </p>
            )}
            <p className={styles.footnote}>
              {t(
                "verify.verdicts.note",
                "These are the decisions stored in the bundle. They say what was decided; the result above says whether the record still holds.",
              )}
            </p>
          </section>
        ) : null}
      </div>
    </div>
  );
}
