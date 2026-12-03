import { ReceiptText } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  formatBound,
  receiptRef,
  type StepReceipt,
  type StepVerdict,
  type VerdictTone,
} from "./verdict";
import styles from "./Governance.module.css";

/**
 * A verdict as a coloured word, for anywhere that has a label and a tone but
 * not a whole step decision (a bundle's tally, for instance).
 */
export function VerdictChip({
  label,
  tone,
  title,
}: {
  label: string;
  tone: VerdictTone;
  title?: string;
}) {
  return (
    <span className={styles.verdict} data-tone={tone} title={title}>
      {label}
    </span>
  );
}

/**
 * The verdict a step ran under. The title carries what the row has no space
 * for: the engine's own spelling when it differs, the reason, the bound a
 * CLAMPED permission ran under, and who approved it.
 */
export function VerdictBadge({ verdict }: { verdict: StepVerdict }) {
  const { t } = useTranslation();
  const details = [
    verdict.source !== verdict.label
      ? t("governance.source", "Engine verdict: {{verdict}}", {
          verdict: verdict.source,
        })
      : null,
    verdict.reason,
    verdict.bound ? formatBound(verdict.bound) : null,
    verdict.approval
      ? t("governance.approval", "Approval: {{status}}", {
          status: verdict.approval,
        })
      : null,
  ].filter((line): line is string => Boolean(line));

  return (
    <VerdictChip
      label={verdict.label}
      tone={verdict.tone}
      title={details.length ? details.join("\n") : undefined}
    />
  );
}

/**
 * The receipt a step left: its short hash when one was signed, "unsigned" when
 * a reference was recorded without a signature, "no receipt" when the step
 * left none. The full value and the signer are in the title and in Details.
 */
export function ReceiptBadge({ receipt }: { receipt: StepReceipt }) {
  const { t } = useTranslation();
  if (receipt.state === "missing") {
    return (
      <span
        className={styles.receipt}
        data-state="missing"
        title={t(
          "governance.receipt.none.title",
          "This step left no receipt. Its decision cannot be re-checked from the transcript alone.",
        )}
      >
        {t("governance.receipt.none", "no receipt")}
      </span>
    );
  }

  const ref = receiptRef(receipt);
  const title = [
    receipt.state === "signed"
      ? t("governance.receipt.signed.title", "Signed receipt")
      : t(
          "governance.receipt.unsigned.title",
          "Receipt recorded without a signature: it can be read, not re-verified.",
        ),
    receipt.ref,
    receipt.signer
      ? t("governance.receipt.signer", "Signer: {{signer}}", {
          signer: receipt.signer,
        })
      : null,
    receipt.method,
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n");

  return (
    <span className={styles.receipt} data-state={receipt.state} title={title}>
      <ReceiptText size={11} aria-hidden="true" />
      {receipt.state === "signed"
        ? t("governance.receipt.signed", "receipt")
        : t("governance.receipt.unsigned", "unsigned")}
      {ref ? <code>{ref}</code> : null}
    </span>
  );
}
