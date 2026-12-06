import {
  BadgeCheck,
  CheckCircle2,
  CircleDashed,
  CircleSlash,
  ReceiptText,
  SlidersHorizontal,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  formatBound,
  receiptRef,
  type StepReceipt,
  type StepVerdict,
  type VerdictTone,
} from "./verdict";
import styles from "./Governance.module.css";

// One icon per tone, so a verdict never rides on colour alone: the word says
// what was decided and the icon says it again for a reader who cannot rely on
// the colour. `CircleDashed` matches the dashed outline an unmeasurable
// verdict is painted with — indeterminate, not an alarm.
const TONE_ICONS: Record<VerdictTone, typeof CheckCircle2> = {
  allow: CheckCircle2,
  clamped: SlidersHorizontal,
  forbidden: CircleSlash,
  unmeasurable: CircleDashed,
};

/**
 * A verdict as a coloured word, for anywhere that has a label and a tone but
 * not a whole step decision (a bundle's tally, for instance). The label is
 * always present text; the icon beside it is the second channel.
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
  const Icon = TONE_ICONS[tone];
  return (
    <span className={styles.verdict} data-tone={tone} title={title}>
      <Icon size={11} strokeWidth={2} aria-hidden="true" />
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
 * The receipt a step left, named for what is actually known about it: its
 * short hash when one was verified or signed, "recorded" when a reference was
 * left without a signature, "no receipt" when the step left none. Signed is
 * not called verified — that answer belongs to the Verify tab. The full value
 * and the signer are in the title and in Details.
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
    receipt.state === "verified"
      ? t(
          "governance.receipt.verified.title",
          "Verified receipt: a signature was carried and recorded as checked.",
        )
      : receipt.state === "signed"
        ? t(
            "governance.receipt.signed.title",
            "Signed receipt. Use the Verify tab to re-check it.",
          )
        : t(
            "governance.receipt.recorded.title",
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

  const label =
    receipt.state === "verified"
      ? t("governance.receipt.verified", "verified")
      : receipt.state === "signed"
        ? t("governance.receipt.signed", "signed")
        : t("governance.receipt.recorded", "recorded");

  return (
    <span className={styles.receipt} data-state={receipt.state} title={title}>
      {receipt.state === "verified" ? (
        <BadgeCheck size={11} aria-hidden="true" />
      ) : (
        <ReceiptText size={11} aria-hidden="true" />
      )}
      {label}
      {ref ? <code>{ref}</code> : null}
    </span>
  );
}
