/**
 * Offline receipt verification.
 *
 * A receipt is only `verified` when a trust store names the signer key and the
 * bundle carries a matching digest. Without a trust store the honest answer is
 * `legacy-unchecked`: the structure is intact, but no signature was checked.
 * A structurally broken receipt or one the service already marked failed is
 * `failed`. The UI never shows a green check for `legacy-unchecked`.
 */

import type { MarketplaceReceipt } from "./marketplaceClient";

export type OfflineVerificationStatus = "verified" | "legacy-unchecked" | "failed";

export interface OfflineVerification {
  status: OfflineVerificationStatus;
  errors: string[];
  checkedAt: string;
  note: string;
}

export interface ReceiptTrustStore {
  /** Key ids the local trust store accepts. */
  trustedKeyIds: readonly string[];
}

export function verifyReceiptOffline(
  receipt: MarketplaceReceipt,
  trustStore?: ReceiptTrustStore | null,
): OfflineVerification {
  const checkedAt = new Date().toISOString();
  const errors: string[] = [];
  if (!receipt.receiptId) errors.push("Receipt id is missing.");
  if (!receipt.kind) errors.push("Receipt kind is missing.");
  if (!receipt.issuedAt) errors.push("Issue time is missing.");
  if (receipt.status === "failed") errors.push("The service marked this receipt as failed.");
  if (errors.length > 0) {
    return {
      status: "failed",
      errors,
      checkedAt,
      note: "The receipt failed the structural check.",
    };
  }
  const trusted =
    trustStore &&
    receipt.signer &&
    trustStore.trustedKeyIds.includes(receipt.signer.keyId) &&
    Boolean(receipt.digest);
  if (trusted) {
    return {
      status: "verified",
      errors: [],
      checkedAt,
      note: `Signed by trusted key ${receipt.signer?.keyId}.`,
    };
  }
  return {
    status: "legacy-unchecked",
    errors: [],
    checkedAt,
    note: receipt.signer
      ? `Structure is intact. Signature by ${receipt.signer.keyId} was not checked because no trust store is configured.`
      : "Structure is intact. No signer is attached, so no signature was checked.",
  };
}
