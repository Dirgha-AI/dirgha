/**
 * Public surface for the standalone Dirgha evidence layer.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export { EvidenceLedger, evidenceLedgerPath } from "./ledger.js";
export { receiptIdForToolCall, receiptInputsFromMetadata } from "./capture.js";
export {
  DECISION_RECEIPT_SCHEMA,
  DSSE_RECEIPT_PAYLOAD_TYPE,
  EVIDENCE_BUNDLE_SCHEMA,
  createDecisionReceipt,
  createEvidenceBundle,
  dssePae,
  exportDsseReceipt,
  exportJsonl,
  parseEvidenceBundle,
  parseJsonl,
  signReceipt,
  verifyBundle,
  verifyDsseReceipt,
  verifyReceipt,
  type BundleReceiptFailure,
  type BundleVerificationResult,
  type DecisionReceipt,
  type DecisionReceiptInput,
  type DecisionReceiptSignature,
  type DsseEnvelope,
  type DsseSignature,
  type DsseVerificationResult,
  type EvidenceBundle,
  type EvidenceBundleMetadata,
  type ReceiptVerificationResult,
} from "./decision-receipt.js";
