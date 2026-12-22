/**
 * Mail (Machine Mail) send boundary — public entrypoint.
 *
 * The external mail module stays external: import `MailClient` here, implement
 * it in a deployment, and inject it. The fake client is for tests only.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export * from "./types.js";
export {
  DEFAULT_MAIL_APPROVAL_TTL_SECONDS,
  MAIL_APPROVAL_ACTION,
  MAIL_APPROVAL_TOOL,
  MAIL_GUARD_ACTION,
  MAIL_GUARD_TOOL,
  MAIL_MODULE,
  buildMailReceiptPayload,
  computeMailBodyDigest,
  computeMailIntentDigest,
  createMailAdapter,
  mailActionInput,
  mailApprovalInput,
  mailGuardCall,
  mailApprovalPolicy,
  type MailAdapter,
  type MailAdapterOptions,
  type MailReceiptSigner,
  type MailReceiptSink,
  type RunMailOptions,
} from "./mail-adapter.js";
export {
  requestMailApproval,
  type MailApprovalPolicyOverrides,
  type MailApprovalRequest,
  type RequestMailApprovalDeps,
} from "./approval-request.js";
export {
  createFakeMailClient,
  createUnavailableMailClient,
  type FakeMailClient,
  type FakeMailClientOptions,
} from "./mail-client.js";
