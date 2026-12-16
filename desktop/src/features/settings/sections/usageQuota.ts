/**
 * Presentation helpers for the live control-plane quota in Usage settings.
 * Pure and server-truth-only: a field the quota response did not provide
 * formats as "—", never as a plausible-looking zero.
 */

import type { ChatQuota } from "../../controlplane/controlPlaneClient";

export function formatQuotaCount(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString("en-US") : "—";
}

export interface QuotaRow {
  key: "plan" | "used" | "limit" | "remaining";
  /** English source of truth; the component passes it as the t() default. */
  label: string;
  value: string;
}

export function quotaRows(quota: ChatQuota): QuotaRow[] {
  return [
    {
      key: "plan",
      label: "Plan",
      value: quota.plan ? `${quota.plan}${quota.paid ? " · paid" : ""}` : "—",
    },
    { key: "used", label: "Hosted messages used", value: formatQuotaCount(quota.used) },
    { key: "limit", label: "Hosted message limit", value: formatQuotaCount(quota.limit) },
    { key: "remaining", label: "Remaining", value: formatQuotaCount(quota.remaining) },
  ];
}
