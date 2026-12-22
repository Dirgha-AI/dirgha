/**
 * Pay (Abundance) spend boundary — public entrypoint.
 *
 * The external rail stays external: import `PayRailClient` here, implement it
 * in a deployment, and inject it. The fake client is for tests only.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export * from "./types.js";
export {
  DEFAULT_SPEND_APPROVAL_TTL_SECONDS,
  DEFAULT_SPEND_ESCALATION_THRESHOLD,
  SPEND_MODULE,
  buildSpendReceiptPayload,
  computeSpendIntentDigest,
  createSpendAdapter,
  spendActionInput,
  spendApprovalInput,
  spendGuardCall,
  spendPolicyForAmount,
  type RunSpendOptions,
  type SpendAdapter,
  type SpendAdapterOptions,
  type SpendReceiptSigner,
  type SpendReceiptSink,
} from "./spend-adapter.js";
export {
  requestPayApproval,
  type PayApprovalPolicyOverrides,
  type PayApprovalRequest,
  type RequestPayApprovalDeps,
} from "./approval-request.js";
export {
  createFakePayRailClient,
  createUnavailablePayRailClient,
  type FakePayRailClient,
  type FakePayRailClientOptions,
} from "./rail-client.js";
