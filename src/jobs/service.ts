/**
 * jobs/service.ts — Abundance order/payment service contract and the local
 * simulated adapter.
 *
 * The contract mirrors ARCHITECTURE §2.4: every mutation carries an
 * idempotency key, an actor identity and an optional expected revision, and
 * returns `job_id`, `revision`, `job_state`, `funds_state`, `execution_state`,
 * `operation_id`, `operation_status`, `external_state`, `receipt_refs` and
 * `next_allowed_actions`.
 *
 * `InMemoryJobsService` is an explicit simulated stand-in for the Abundance
 * service (file-backed when a path is given) so the CLI and tests can run the
 * full order → escrow → delivery → release → receipt flow offline. It is not
 * a second wallet ledger: every response is marked `simulated: true`, and the
 * real service remains authoritative for money.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import {
  canonicalizeJcs,
  sha256Hex,
  type CanonicalReceipt,
} from "../receipts/index.js";
import {
  acceptedTermsDigest,
  jobDocumentDigest,
  jobTermsDigest,
  sumMilestoneAmounts,
} from "./canonical.js";
import {
  createPaymentReceiptRef,
  isJobPaid,
  jobPaymentStatus,
  jobReceiptDigest,
  validateJobExecutionPayload,
  validateJobVerificationPayload,
  type PaymentReceiptRef,
  type VerificationDecision,
} from "./evidence.js";
import {
  filterWorkers,
  type WorkerCandidate,
  type WorkerFilter,
  type WorkerMatch,
} from "./matching.js";
import {
  AMOUNT_MINOR_RE,
  CURRENCIES,
  FULFILLMENT_KINDS,
  JURISDICTION_RE,
  PARTY_TYPES,
  PRINCIPAL_ID_RE,
  isBoundedRef,
  isRecord,
  isValidUtcTimestamp,
  validateJobDocument,
  type Currency,
  type FulfillmentKind,
  type JobDocument,
  type Money,
  type PartyType,
  type VerificationRule,
} from "./schema.js";

export const JOB_STATES = [
  "draft",
  "published",
  "accepted",
  "funding_pending",
  "funded",
  "active",
  "milestone_submitted",
  "review",
  "release_pending",
  "completed",
  "changes_requested",
  "disputed",
  "resolution_pending",
  "closed",
  "cancelled",
  "funding_failed",
  "review_overdue",
  "unknown",
] as const;
export type JobState = (typeof JOB_STATES)[number];

export const FUNDS_STATES = [
  "unfunded",
  "funding_pending",
  "reserved",
  "release_pending",
  "released",
  "refunded",
  "funding_failed",
  "unknown",
] as const;
export type FundsState = (typeof FUNDS_STATES)[number];

export const EXECUTION_STATES = [
  "not_started",
  "in_progress",
  "delivered",
  "verified",
  "rejected",
  "disputed",
  "completed",
  "failed",
] as const;
export type ExecutionState = (typeof EXECUTION_STATES)[number];

export const EXTERNAL_STATES = [
  "not_applicable",
  "pending",
  "confirmed",
  "failed",
  "simulated_confirmed",
] as const;
export type ExternalState = (typeof EXTERNAL_STATES)[number];

export const OPERATION_STATUSES = ["completed", "pending", "failed", "refused"] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number];

export const MILESTONE_STATES = [
  "pending",
  "submitted",
  "verified",
  "rejected",
  "release_pending",
  "released",
  "disputed",
  "refunded",
] as const;
export type MilestoneStateName = (typeof MILESTONE_STATES)[number];

export interface ActorRef {
  principal_id: string;
  role?: "requester" | "worker" | "verifier" | "approver" | "observer";
}

export interface MutationContext {
  idempotencyKey: string;
  actor: ActorRef;
  expectedRevision?: number;
}

export interface BidRecord {
  bid_id: string;
  job_id: string;
  terms_digest: string;
  bid_digest: string;
  worker_principal_id: string;
  party_type: PartyType;
  capabilities: string[];
  jurisdictions: string[];
  amount: Money;
  delivery_deadline: string;
  milestone_terms: Array<{ milestone_id: string; amount: Money }>;
  credentials: Array<{ credential_id: string; issuer: string; expires_at: string }>;
  validity_until: string;
  signature: string;
  simulated: boolean;
  status: "submitted" | "accepted" | "rejected" | "expired" | "withdrawn";
  created_at: string;
}

export interface SubmitBidInput {
  worker_principal_id: string;
  party_type: PartyType;
  capabilities: string[];
  jurisdictions: string[];
  amount: Money;
  delivery_deadline: string;
  validity_until: string;
  credentials?: Array<{ credential_id: string; issuer: string; expires_at: string }>;
  signature?: string;
}

export interface DeliveryRecord {
  delivery_id: string;
  job_id: string;
  milestone_id: string;
  artifact_digest: string;
  artifact_bytes: number;
  artifact_files: number;
  execution_receipt_digest: string;
  execution_receipt: CanonicalReceipt;
  submitted_at: string;
  submitted_by: string;
  status: "submitted" | "accepted" | "rejected" | "superseded";
}

export interface SubmitDeliveryInput {
  milestone_id: string;
  artifact_digest: string;
  artifact_bytes: number;
  artifact_files: number;
  execution_receipt: CanonicalReceipt;
  execution_receipt_digest?: string;
  submitted_by: string;
}

export interface VerifyMilestoneInput {
  decision: VerificationDecision;
  verifier_principal_id: string;
  reasons?: string[];
  evidence_refs?: string[];
  verification_receipt?: CanonicalReceipt;
}

export interface DisputeInput {
  opened_by: string;
  reason: string;
  evidence_refs?: string[];
}

export interface MilestoneState {
  milestone_id: string;
  title: string;
  amount: Money;
  verification: VerificationRule;
  state: MilestoneStateName;
  delivery_digest: string | null;
  execution_receipt_digest: string | null;
  verification_receipt_digest: string | null;
  verification_receipt: CanonicalReceipt | null;
  payment_receipt: PaymentReceiptRef | null;
  dispute_id: string | null;
}

export interface ApprovalRecordView {
  approval_id: string;
  kind: "funding" | "release" | "refund" | "cap_change";
  job_id: string | null;
  milestone_id: string | null;
  accepted_terms_digest: string | null;
  amount: Money | null;
  beneficiary_principal_id: string | null;
  wallet_id: string;
  policy_revision: number;
  required_approvals: number;
  approvals: Array<{
    approver_principal_id: string;
    decision: "approve" | "deny";
    decided_at: string;
  }>;
  status: "pending" | "approved" | "denied" | "expired" | "cancelled";
  expires_at: string;
  nonce: string;
  created_at: string;
  intent_digest: string;
  simulated: boolean;
  caps_change?: WalletCapsInput;
}

export interface DisputeCase {
  dispute_id: string;
  job_id: string;
  milestone_id: string;
  opened_by: string;
  reason: string;
  evidence_refs: string[];
  status: "open" | "resolved" | "withdrawn";
  amount: Money;
  created_at: string;
  resolved_at: string | null;
  resolution: "refund" | "release" | null;
}

export interface ReceiptRef {
  receipt_id: string;
  kind: "order" | "execution" | "verification" | "payment" | "spend" | "external" | "dispute";
  digest: string | null;
  job_id: string;
  milestone_id?: string;
  state: string;
  simulated: boolean;
}

export interface JobOrderView {
  job_id: string;
  revision: number;
  terms_digest: string;
  job: JobDocument;
  job_state: JobState;
  funds_state: FundsState;
  execution_state: ExecutionState;
  external_state: ExternalState;
  operation_id: string;
  operation_status: OperationStatus;
  receipt_refs: string[];
  next_allowed_actions: string[];
  accepted_bid: BidRecord | null;
  accepted_terms_digest: string | null;
  milestones: MilestoneState[];
  deliveries: DeliveryRecord[];
  approvals: ApprovalRecordView[];
  payment_receipt: PaymentReceiptRef | null;
  dispute: DisputeCase | null;
  simulated: boolean;
  created_at: string;
  updated_at: string;
}

export interface JobServiceResponse {
  job_id: string;
  revision: number;
  job_state: JobState;
  funds_state: FundsState;
  execution_state: ExecutionState;
  operation_id: string;
  operation_status: OperationStatus;
  external_state: ExternalState;
  receipt_refs: string[];
  next_allowed_actions: string[];
  simulated: boolean;
  order?: JobOrderView;
  bid?: BidRecord;
  delivery?: DeliveryRecord;
  approval?: ApprovalRecordView;
  dispute?: DisputeCase;
  payment_receipt?: PaymentReceiptRef | null;
  paid?: boolean;
  payment_status?: string;
  accepted?: boolean;
  funding_required?: boolean;
  reason?: string;
  code?: string;
}

export interface JobListResponse {
  jobs: JobServiceResponse[];
  count: number;
  simulated: boolean;
}

export interface ListJobsFilter {
  state?: JobState;
  role?: "buying" | "selling";
  public?: boolean;
  wallet_id?: string;
  principal_id?: string;
}

export interface WalletCaps {
  wallet_id: string;
  policy_revision: number;
  currency: Currency;
  per_transaction_max_minor: string;
  daily_max_minor: string;
  job_max_minor: string;
  allowed_jurisdictions: string[];
  allowed_categories: FulfillmentKind[];
  min_approvals: number;
  approval_threshold_minor: string;
  valid_from: string;
  valid_until: string | null;
  updated_at: string;
  simulated: boolean;
}

export interface WalletCapsInput {
  per_transaction_max_minor: string;
  daily_max_minor: string;
  job_max_minor: string;
  allowed_jurisdictions: string[];
  allowed_categories: FulfillmentKind[];
  min_approvals: number;
  approval_threshold_minor: string;
  valid_from?: string;
  valid_until?: string | null;
}

export interface WalletBalance {
  wallet_id: string;
  currency: Currency;
  available_minor: string;
  reserved_minor: string;
  pending_minor: string;
  as_of: string;
  external_state: ExternalState;
  simulated: boolean;
}

export interface WalletCapsResponse {
  wallet_id: string;
  caps: WalletCaps;
  pending_change: ApprovalRecordView | null;
  simulated: boolean;
}

export interface ApprovalsResponse {
  wallet_id: string;
  approvals: ApprovalRecordView[];
  count: number;
  simulated: boolean;
}

export interface ApprovalDecisionResponse {
  approval: ApprovalRecordView;
  applied: boolean;
  job?: JobServiceResponse;
  caps?: WalletCaps;
  simulated: boolean;
}

export interface ReputationCapability {
  capability: string;
  completed: number;
  cancelled: number;
  disputed: number;
  dispute_outcomes: {
    worker_won: number;
    worker_lost: number;
    split: number;
    open: number;
  };
  sample_period: { from: string | null; to: string | null };
  evidence_refs: string[];
}

export interface ReputationSummary {
  worker_id: string;
  capabilities: ReputationCapability[];
  note: string;
  simulated: boolean;
}

export interface WorkerProfileResponse {
  worker: WorkerCandidate;
  responsible_principal_id: string;
  credentials: WorkerCandidate["credentials"];
  reputation: ReputationSummary;
  publication_scope: "public" | "private";
  simulated: boolean;
}

export interface WorkerDirectoryResponse {
  workers: WorkerMatch[];
  count: number;
  eligible_count: number;
  filters: WorkerFilter;
  simulated: boolean;
}

export interface JobReceiptsResponse {
  job_id: string;
  receipts: ReceiptRef[];
  order: JobOrderView;
  simulated: boolean;
}

export interface JobsService {
  readonly id: string;
  readonly simulated: boolean;
  createJob(input: { job: JobDocument } & MutationContext): Promise<JobServiceResponse>;
  publishJob(jobId: string, input: MutationContext): Promise<JobServiceResponse>;
  submitBid(jobId: string, input: SubmitBidInput & MutationContext): Promise<JobServiceResponse>;
  acceptBid(jobId: string, bidId: string, input: MutationContext): Promise<JobServiceResponse>;
  fundJob(jobId: string, input: MutationContext): Promise<JobServiceResponse>;
  submitDelivery(
    jobId: string,
    input: SubmitDeliveryInput & MutationContext,
  ): Promise<JobServiceResponse>;
  verifyMilestone(
    jobId: string,
    milestoneId: string,
    input: VerifyMilestoneInput & MutationContext,
  ): Promise<JobServiceResponse>;
  releaseMilestone(
    jobId: string,
    milestoneId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse>;
  disputeMilestone(
    jobId: string,
    milestoneId: string,
    input: DisputeInput & MutationContext,
  ): Promise<JobServiceResponse>;
  refundMilestone(
    jobId: string,
    milestoneId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse>;
  listJobs(filter?: ListJobsFilter): Promise<JobListResponse>;
  getJob(jobId: string): Promise<JobServiceResponse>;
  listWorkers(filter?: WorkerFilter): Promise<WorkerDirectoryResponse>;
  getWorker(workerId: string): Promise<WorkerProfileResponse>;
  getReputation(workerId: string): Promise<ReputationSummary>;
  getReceipts(jobId: string): Promise<JobReceiptsResponse>;
  getWalletBalance(walletId?: string): Promise<WalletBalance>;
  getWalletCaps(walletId?: string): Promise<WalletCapsResponse>;
  setWalletCaps(
    walletId: string,
    caps: WalletCapsInput,
    input: MutationContext,
  ): Promise<WalletCapsResponse>;
  listApprovals(walletId?: string): Promise<ApprovalsResponse>;
  approve(approvalId: string, input: MutationContext): Promise<ApprovalDecisionResponse>;
  deny(approvalId: string, input: MutationContext): Promise<ApprovalDecisionResponse>;
}

export class ServiceRefusal extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number,
    message: string,
    readonly response?: Partial<JobServiceResponse>,
  ) {
    super(message);
    this.name = "ServiceRefusal";
  }
}

export interface MockRailOutcome {
  state: "simulated_confirmed" | "pending" | "failed";
  rail_ref: string | null;
  reason?: string;
}

export interface MockRail {
  readonly id: string;
  readonly simulated: true;
  reserve(input: { job_id: string; amount: Money; idempotency_key: string }): MockRailOutcome;
  release(input: {
    job_id: string;
    milestone_id: string;
    amount: Money;
    idempotency_key: string;
  }): MockRailOutcome;
  refund(input: {
    job_id: string;
    milestone_id: string;
    amount: Money;
    idempotency_key: string;
  }): MockRailOutcome;
}

function railRef(prefix: string, input: unknown): string {
  return `${prefix}-${sha256Hex(canonicalizeJcs(input)).slice(0, 16)}`;
}

export class SimulatedRail implements MockRail {
  readonly id = "simulated-rail";
  readonly simulated = true as const;
  reserve(input: { job_id: string; amount: Money; idempotency_key: string }): MockRailOutcome {
    return { state: "simulated_confirmed", rail_ref: railRef("sim-reserve", input) };
  }
  release(input: {
    job_id: string;
    milestone_id: string;
    amount: Money;
    idempotency_key: string;
  }): MockRailOutcome {
    return { state: "simulated_confirmed", rail_ref: railRef("sim-release", input) };
  }
  refund(input: {
    job_id: string;
    milestone_id: string;
    amount: Money;
    idempotency_key: string;
  }): MockRailOutcome {
    return { state: "simulated_confirmed", rail_ref: railRef("sim-refund", input) };
  }
}

export class PendingRail implements MockRail {
  readonly id = "pending-rail";
  readonly simulated = true as const;
  reserve(): MockRailOutcome {
    return { state: "pending", rail_ref: null };
  }
  release(): MockRailOutcome {
    return { state: "pending", rail_ref: null };
  }
  refund(): MockRailOutcome {
    return { state: "pending", rail_ref: null };
  }
}

export class FailingRail implements MockRail {
  readonly id = "failing-rail";
  readonly simulated = true as const;
  reserve(): MockRailOutcome {
    return { state: "failed", rail_ref: null, reason: "simulated_rail_failure" };
  }
  release(): MockRailOutcome {
    return { state: "failed", rail_ref: null, reason: "simulated_rail_failure" };
  }
  refund(): MockRailOutcome {
    return { state: "failed", rail_ref: null, reason: "simulated_rail_failure" };
  }
}

export const DEFAULT_WALLET_ID = "wal_workshop_coop";
export const DEFAULT_REQUESTER_PRINCIPAL = "principal_requester_01";
export const DEFAULT_APPROVAL_POLICY_ID = "apol_standard_v1";

const WALLET_CAPS_FIELDS = new Set([
  "per_transaction_max_minor",
  "daily_max_minor",
  "job_max_minor",
  "allowed_jurisdictions",
  "allowed_categories",
  "min_approvals",
  "approval_threshold_minor",
  "valid_from",
  "valid_until",
]);

export interface WalletCapsValidation {
  valid: boolean;
  errors: string[];
  caps?: WalletCapsInput;
}

export function validateWalletCapsInput(raw: unknown): WalletCapsValidation {
  const errors: string[] = [];
  if (!isRecord(raw)) return { valid: false, errors: ["caps_must_be_object"] };
  for (const key of Object.keys(raw)) {
    if (!WALLET_CAPS_FIELDS.has(key)) errors.push(`unknown_field:${key}`);
  }
  const moneyFields = [
    "per_transaction_max_minor",
    "daily_max_minor",
    "job_max_minor",
    "approval_threshold_minor",
  ] as const;
  for (const field of moneyFields) {
    const value = raw[field];
    if (typeof value !== "string" || !AMOUNT_MINOR_RE.test(value)) {
      errors.push(`${field}_invalid`);
    } else if (field !== "approval_threshold_minor" && BigInt(value) <= 0n) {
      errors.push(`${field}_not_positive`);
    }
  }
  let jurisdictions: string[] | null = null;
  if (!Array.isArray(raw.allowed_jurisdictions) || raw.allowed_jurisdictions.length > 32) {
    errors.push("allowed_jurisdictions_invalid");
  } else {
    const seen = new Set<string>();
    let ok = true;
    for (const item of raw.allowed_jurisdictions) {
      if (typeof item !== "string" || !JURISDICTION_RE.test(item)) {
        errors.push("allowed_jurisdiction_invalid");
        ok = false;
      } else if (seen.has(item)) {
        errors.push(`duplicate_allowed_jurisdiction:${item}`);
        ok = false;
      } else {
        seen.add(item);
      }
    }
    if (ok) jurisdictions = [...(raw.allowed_jurisdictions as string[])];
  }
  let categories: FulfillmentKind[] | null = null;
  if (
    !Array.isArray(raw.allowed_categories) ||
    raw.allowed_categories.length < 1 ||
    raw.allowed_categories.length > FULFILLMENT_KINDS.length
  ) {
    errors.push("allowed_categories_invalid");
  } else {
    const seen = new Set<string>();
    let ok = true;
    for (const item of raw.allowed_categories) {
      if (
        typeof item !== "string" ||
        !(FULFILLMENT_KINDS as readonly string[]).includes(item)
      ) {
        errors.push("allowed_category_invalid");
        ok = false;
      } else if (seen.has(item)) {
        errors.push(`duplicate_allowed_category:${item}`);
        ok = false;
      } else {
        seen.add(item);
      }
    }
    if (ok) categories = [...(raw.allowed_categories as FulfillmentKind[])];
  }
  const minApprovalsOk =
    typeof raw.min_approvals === "number" &&
    Number.isInteger(raw.min_approvals) &&
    raw.min_approvals >= 1 &&
    raw.min_approvals <= 5;
  if (!minApprovalsOk) errors.push("min_approvals_invalid");
  let validFrom: string | undefined;
  if (raw.valid_from !== undefined) {
    if (!isValidUtcTimestamp(raw.valid_from)) errors.push("valid_from_invalid");
    else validFrom = raw.valid_from;
  }
  let validUntil: string | null = null;
  if (raw.valid_until !== undefined && raw.valid_until !== null) {
    if (!isValidUtcTimestamp(raw.valid_until)) errors.push("valid_until_invalid");
    else validUntil = raw.valid_until;
  }
  if (validFrom && validUntil && Date.parse(validUntil) <= Date.parse(validFrom)) {
    errors.push("valid_until_not_after_valid_from");
  }
  if (errors.length > 0 || !jurisdictions || !categories) {
    return { valid: false, errors };
  }
  return {
    valid: true,
    errors: [],
    caps: {
      per_transaction_max_minor: raw.per_transaction_max_minor as string,
      daily_max_minor: raw.daily_max_minor as string,
      job_max_minor: raw.job_max_minor as string,
      allowed_jurisdictions: jurisdictions,
      allowed_categories: categories,
      min_approvals: raw.min_approvals as number,
      approval_threshold_minor: raw.approval_threshold_minor as string,
      ...(validFrom !== undefined ? { valid_from: validFrom } : {}),
      valid_until: validUntil,
    },
  };
}

const SYNTHETIC_WORKERS: readonly WorkerCandidate[] = [
  {
    worker_id: "worker_agent_nl_01",
    display_name: "Synthetic compute agent (NL)",
    party_type: "agent",
    responsible_principal_id: "principal_agent_operator_01",
    capabilities: ["compute.gpu.batch-inference", "digital.code-review"],
    jurisdictions: ["NL", "EU"],
    price: { amount_minor: "25000", currency: "usd_cents", unit_basis: "per_job", basis: "fixed" },
    availability: "available",
    credentials: [
      {
        credential_id: "cred_agent_compute_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "compute.gpu.batch-inference",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-12-31T00:00:00Z",
        status: "active",
      },
      {
        credential_id: "cred_agent_review_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "digital.code-review",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-12-31T00:00:00Z",
        status: "active",
      },
    ],
    endpoint_ref: "endpoint_agent_nl_01",
    publication_scope: "public",
  },
  {
    worker_id: "worker_guild_eu_01",
    display_name: "Synthetic research guild (EU)",
    party_type: "guild",
    responsible_principal_id: "principal_guild_steward_01",
    capabilities: ["digital.research", "digital.translation"],
    jurisdictions: ["NL", "EU"],
    price: { amount_minor: "40000", currency: "usd_cents", unit_basis: "per_milestone", basis: "fixed" },
    availability: "available",
    credentials: [
      {
        credential_id: "cred_guild_research_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "digital.research",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-12-31T00:00:00Z",
        status: "active",
      },
      {
        credential_id: "cred_guild_translation_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "digital.translation",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-12-31T00:00:00Z",
        status: "active",
      },
    ],
    endpoint_ref: "endpoint_guild_eu_01",
    publication_scope: "public",
  },
  {
    worker_id: "worker_human_nl_01",
    display_name: "Synthetic human reviewer (NL)",
    party_type: "human",
    responsible_principal_id: "principal_human_reviewer_01",
    capabilities: ["digital.review", "service.inspection"],
    jurisdictions: ["NL"],
    price: { amount_minor: "15000", currency: "usd_cents", unit_basis: "per_job", basis: "quoted" },
    availability: "available",
    credentials: [
      {
        credential_id: "cred_human_review_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "digital.review",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-12-31T00:00:00Z",
        status: "active",
      },
    ],
    endpoint_ref: null,
    publication_scope: "public",
  },
  {
    worker_id: "worker_robot_nl_01",
    display_name: "Synthetic local delivery robot (NL)",
    party_type: "robot",
    responsible_principal_id: "principal_robot_operator_01",
    capabilities: ["logistics.local-delivery"],
    jurisdictions: ["NL"],
    price: { amount_minor: "12000", currency: "usd_cents", unit_basis: "per_item", basis: "fixed" },
    availability: "busy",
    credentials: [
      {
        credential_id: "cred_robot_logistics_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "logistics.local-delivery",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-12-31T00:00:00Z",
        status: "active",
      },
    ],
    endpoint_ref: "endpoint_robot_nl_01",
    publication_scope: "public",
  },
  {
    worker_id: "worker_factory_nl_01",
    display_name: "Synthetic community factory (NL)",
    party_type: "factory",
    responsible_principal_id: "principal_factory_steward_01",
    capabilities: ["production.small-batch"],
    jurisdictions: ["NL"],
    price: { amount_minor: "80000", currency: "usd_cents", unit_basis: "per_batch", basis: "quoted" },
    availability: "available",
    credentials: [
      {
        credential_id: "cred_factory_production_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "production.small-batch",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-12-31T00:00:00Z",
        status: "active",
      },
    ],
    endpoint_ref: "endpoint_factory_nl_01",
    publication_scope: "public",
  },
  {
    worker_id: "worker_agent_expired_01",
    display_name: "Synthetic expired-credential agent",
    party_type: "agent",
    responsible_principal_id: "principal_agent_operator_02",
    capabilities: ["digital.code-review"],
    jurisdictions: ["NL"],
    price: { amount_minor: "10000", currency: "usd_cents", unit_basis: "per_job", basis: "fixed" },
    availability: "available",
    credentials: [
      {
        credential_id: "cred_agent_expired_01",
        issuer: "issuer_dirgha_test_authority",
        capability: "digital.code-review",
        issued_at: "2025-01-01T00:00:00Z",
        expires_at: "2026-01-01T00:00:00Z",
        status: "active",
      },
    ],
    endpoint_ref: "endpoint_agent_expired_01",
    publication_scope: "public",
  },
];

const SYNTHETIC_REPUTATION: Record<string, ReputationCapability[]> = {
  worker_agent_nl_01: [
    {
      capability: "compute.gpu.batch-inference",
      completed: 3,
      cancelled: 0,
      disputed: 1,
      dispute_outcomes: { worker_won: 1, worker_lost: 0, split: 0, open: 0 },
      sample_period: { from: "2026-09-01T00:00:00Z", to: "2026-12-01T00:00:00Z" },
      evidence_refs: ["sha256:1111111111111111111111111111111111111111111111111111111111111111"],
    },
  ],
  worker_guild_eu_01: [
    {
      capability: "digital.research",
      completed: 2,
      cancelled: 1,
      disputed: 0,
      dispute_outcomes: { worker_won: 0, worker_lost: 0, split: 0, open: 0 },
      sample_period: { from: "2026-08-01T00:00:00Z", to: "2026-12-01T00:00:00Z" },
      evidence_refs: ["sha256:2222222222222222222222222222222222222222222222222222222222222222"],
    },
  ],
};

interface WalletRecord {
  wallet_id: string;
  currency: Currency;
  available_minor: string;
  reserved_minor: string;
  pending_minor: string;
  caps: WalletCaps;
  daily_reserved: Record<string, string>;
  simulated: boolean;
}

interface JobOrderRecord {
  job: JobDocument;
  revision: number;
  job_state: JobState;
  funds_state: FundsState;
  execution_state: ExecutionState;
  external_state: ExternalState;
  operation_id: string;
  operation_status: OperationStatus;
  accepted_bid_id: string | null;
  accepted_terms_digest: string | null;
  milestones: MilestoneState[];
  deliveries: DeliveryRecord[];
  approval_ids: string[];
  payment_receipt: PaymentReceiptRef | null;
  dispute_id: string | null;
  created_at: string;
  updated_at: string;
  simulated: boolean;
}

interface PendingOperation {
  operation_id: string;
  kind: "fund" | "release" | "refund";
  job_id: string;
  milestone_id: string | null;
  amount: Money;
  rail_ref: string | null;
  created_at: string;
  status: "pending" | "confirmed" | "failed";
}

interface MockState {
  schema: "dirgha.jobs-mock-state/v1";
  orders: Record<string, JobOrderRecord>;
  bids: Record<string, BidRecord>;
  wallets: Record<string, WalletRecord>;
  approvals: Record<string, ApprovalRecordView>;
  disputes: Record<string, DisputeCase>;
  pending_operations: Record<string, PendingOperation>;
  idempotency: Record<string, { request_digest: string; response: unknown }>;
}

export interface InMemoryJobsServiceOptions {
  statePath?: string | null;
  rail?: MockRail;
  now?: () => Date;
  workers?: readonly WorkerCandidate[];
  wallet?: {
    wallet_id?: string;
    currency?: Currency;
    available_minor?: string;
    caps?: Partial<WalletCapsInput>;
  };
  verifyExecutionReceipt?: (receipt: CanonicalReceipt) => boolean;
}

function defaultCaps(walletId: string, nowIso: string): WalletCaps {
  return {
    wallet_id: walletId,
    policy_revision: 1,
    currency: "usd_cents",
    per_transaction_max_minor: "200000",
    daily_max_minor: "400000",
    job_max_minor: "300000",
    allowed_jurisdictions: ["NL", "EU", "US", "IN", "SG", "CA", "APAC", "GLOBAL"],
    allowed_categories: ["digital", "compute", "logistics", "production", "service"],
    min_approvals: 1,
    approval_threshold_minor: "50000",
    valid_from: "2026-01-01T00:00:00Z",
    valid_until: null,
    updated_at: nowIso,
    simulated: true,
  };
}

function emptyState(): MockState {
  return {
    schema: "dirgha.jobs-mock-state/v1",
    orders: {},
    bids: {},
    wallets: {},
    approvals: {},
    disputes: {},
    pending_operations: {},
    idempotency: {},
  };
}

function addMinor(a: string, b: string): string {
  return (BigInt(a) + BigInt(b)).toString();
}

function subMinor(a: string, b: string): string {
  const result = BigInt(a) - BigInt(b);
  if (result < 0n) throw new Error("negative_minor_balance");
  return result.toString();
}

function opId(): string {
  return `op_${randomBytes(10).toString("hex")}`;
}

function approvalId(): string {
  return `apr_${randomBytes(10).toString("hex")}`;
}

function bidId(): string {
  return `bid_${randomBytes(8).toString("hex")}`;
}

function deliveryId(): string {
  return `dlv_${randomBytes(8).toString("hex")}`;
}

function disputeId(): string {
  return `dsp_${randomBytes(8).toString("hex")}`;
}

function requestDigest(op: string, actor: string, payload: unknown): string {
  return sha256Hex(canonicalizeJcs({ actor, op, payload }));
}

function bidTermsDigest(bid: Omit<BidRecord, "bid_id" | "bid_digest" | "signature" | "simulated" | "status" | "created_at">): string {
  return sha256Hex(
    canonicalizeJcs({
      job_id: bid.job_id,
      terms_digest: bid.terms_digest,
      worker_principal_id: bid.worker_principal_id,
      party_type: bid.party_type,
      capabilities: bid.capabilities,
      jurisdictions: bid.jurisdictions,
      amount: bid.amount,
      delivery_deadline: bid.delivery_deadline,
      milestone_terms: bid.milestone_terms,
      credentials: bid.credentials,
      validity_until: bid.validity_until,
    }),
  );
}

export class InMemoryJobsService implements JobsService {
  readonly id = "dirgha-jobs-mock";
  readonly simulated = true;
  private state: MockState;
  private readonly statePath: string | null;
  private readonly rail: MockRail;
  private readonly now: () => Date;
  private readonly workers: readonly WorkerCandidate[];
  private readonly verifyExecutionReceipt?: (receipt: CanonicalReceipt) => boolean;

  constructor(options: InMemoryJobsServiceOptions = {}) {
    this.statePath = options.statePath ?? null;
    this.rail = options.rail ?? new SimulatedRail();
    this.now = options.now ?? (() => new Date());
    this.workers = options.workers ?? SYNTHETIC_WORKERS;
    this.verifyExecutionReceipt = options.verifyExecutionReceipt;
    this.state = this.loadState();
    this.ensureDefaultWallet(options.wallet);
  }

  private loadState(): MockState {
    if (!this.statePath || !existsSync(this.statePath)) return emptyState();
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
    } catch (error) {
      throw new Error(
        `mock_state_invalid: cannot parse ${this.statePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed) || parsed.schema !== "dirgha.jobs-mock-state/v1") {
      throw new Error(`mock_state_invalid: unsupported schema in ${this.statePath}`);
    }
    const base = emptyState();
    return {
      schema: "dirgha.jobs-mock-state/v1",
      orders: isRecord(parsed.orders) ? (parsed.orders as MockState["orders"]) : base.orders,
      bids: isRecord(parsed.bids) ? (parsed.bids as MockState["bids"]) : base.bids,
      wallets: isRecord(parsed.wallets) ? (parsed.wallets as MockState["wallets"]) : base.wallets,
      approvals: isRecord(parsed.approvals)
        ? (parsed.approvals as MockState["approvals"])
        : base.approvals,
      disputes: isRecord(parsed.disputes)
        ? (parsed.disputes as MockState["disputes"])
        : base.disputes,
      pending_operations: isRecord(parsed.pending_operations)
        ? (parsed.pending_operations as MockState["pending_operations"])
        : base.pending_operations,
      idempotency: isRecord(parsed.idempotency)
        ? (parsed.idempotency as MockState["idempotency"])
        : base.idempotency,
    };
  }

  private saveState(): void {
    if (!this.statePath) return;
    mkdirSync(dirname(this.statePath), { recursive: true });
    const temp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    renameSync(temp, this.statePath);
  }

  private ensureDefaultWallet(
    override?: InMemoryJobsServiceOptions["wallet"],
  ): void {
    const walletId = override?.wallet_id ?? DEFAULT_WALLET_ID;
    if (this.state.wallets[walletId]) return;
    const nowIso = this.now().toISOString();
    const caps = defaultCaps(walletId, nowIso);
    const merged: WalletCaps = {
      ...caps,
      ...(override?.caps ?? {}),
      wallet_id: walletId,
      currency: override?.currency ?? caps.currency,
      simulated: true,
    };
    this.state.wallets[walletId] = {
      wallet_id: walletId,
      currency: merged.currency,
      available_minor: override?.available_minor ?? "500000",
      reserved_minor: "0",
      pending_minor: "0",
      caps: merged,
      daily_reserved: {},
      simulated: true,
    };
  }

  private getOrder(jobId: string): JobOrderRecord {
    const order = this.state.orders[jobId];
    if (!order) throw new ServiceRefusal("job_not_found", 404, `job ${jobId} not found`);
    return order;
  }

  private getWallet(walletId?: string): WalletRecord {
    const id = walletId ?? DEFAULT_WALLET_ID;
    const wallet = this.state.wallets[id];
    if (!wallet) throw new ServiceRefusal("wallet_not_found", 404, `wallet ${id} not found`);
    return wallet;
  }

  private checkRevision(order: JobOrderRecord, ctx: MutationContext): void {
    if (ctx.expectedRevision !== undefined && ctx.expectedRevision !== order.revision) {
      throw new ServiceRefusal(
        "stale_revision",
        409,
        `expected revision ${ctx.expectedRevision}, current revision is ${order.revision}`,
      );
    }
  }

  private bump(order: JobOrderRecord): void {
    order.revision += 1;
    order.updated_at = this.now().toISOString();
  }

  private async idempotent<T>(
    ctx: MutationContext,
    op: string,
    payload: unknown,
    run: () => Promise<T> | T,
  ): Promise<T> {
    if (typeof ctx.idempotencyKey !== "string" || ctx.idempotencyKey.length < 8) {
      throw new ServiceRefusal(
        "idempotency_key_required",
        422,
        "Idempotency-Key is required (8-128 chars)",
      );
    }
    const digest = requestDigest(op, ctx.actor.principal_id, payload);
    const existing = this.state.idempotency[ctx.idempotencyKey];
    if (existing) {
      if (existing.request_digest !== digest) {
        throw new ServiceRefusal(
          "idempotency_key_reuse",
          409,
          "idempotency key was already used with a different payload",
        );
      }
      return existing.response as T;
    }
    const result = await run();
    this.state.idempotency[ctx.idempotencyKey] = {
      request_digest: digest,
      response: result,
    };
    this.saveState();
    return result;
  }

  private nextActions(order: JobOrderRecord): string[] {
    switch (order.job_state) {
      case "draft":
        return ["publish", "cancel"];
      case "published":
        return ["bid", "cancel"];
      case "accepted":
        return ["fund", "cancel"];
      case "funding_pending":
        return ["approve", "cancel"];
      case "active":
      case "changes_requested":
        return ["deliver", "dispute"];
      case "milestone_submitted":
        return ["verify", "dispute"];
      case "review":
        return ["release", "dispute"];
      case "release_pending":
        return ["reconcile"];
      case "disputed":
        return ["refund", "resolve_dispute"];
      case "completed":
      case "closed":
      case "cancelled":
        return ["export_receipts"];
      case "funding_failed":
        return ["retry_funding", "cancel"];
      default:
        return [];
    }
  }

  private receiptRefsFor(order: JobOrderRecord): string[] {
    const refs: string[] = [jobTermsDigest(order.job)];
    for (const delivery of order.deliveries) {
      refs.push(delivery.execution_receipt_digest);
    }
    for (const milestone of order.milestones) {
      if (milestone.verification_receipt_digest) {
        refs.push(milestone.verification_receipt_digest);
      }
      if (milestone.payment_receipt) refs.push(milestone.payment_receipt.receipt_id);
    }
    if (order.dispute_id) refs.push(order.dispute_id);
    return [...new Set(refs)];
  }

  private viewOf(order: JobOrderRecord): JobOrderView {
    const acceptedBid = order.accepted_bid_id
      ? this.state.bids[order.accepted_bid_id] ?? null
      : null;
    const approvals = order.approval_ids
      .map((id) => this.state.approvals[id])
      .filter((item): item is ApprovalRecordView => Boolean(item));
    const dispute = order.dispute_id ? this.state.disputes[order.dispute_id] ?? null : null;
    const paymentReceipt =
      order.payment_receipt ??
      [...order.milestones]
        .reverse()
        .map((milestone) => milestone.payment_receipt)
        .find((item): item is PaymentReceiptRef => Boolean(item)) ??
      null;
    return {
      job_id: order.job.job_id,
      revision: order.revision,
      terms_digest: jobTermsDigest(order.job),
      job: order.job,
      job_state: order.job_state,
      funds_state: order.funds_state,
      execution_state: order.execution_state,
      external_state: order.external_state,
      operation_id: order.operation_id,
      operation_status: order.operation_status,
      receipt_refs: this.receiptRefsFor(order),
      next_allowed_actions: this.nextActions(order),
      accepted_bid: acceptedBid,
      accepted_terms_digest: order.accepted_terms_digest,
      milestones: order.milestones,
      deliveries: order.deliveries,
      approvals,
      payment_receipt: paymentReceipt,
      dispute,
      simulated: true,
      created_at: order.created_at,
      updated_at: order.updated_at,
    };
  }

  private responseFor(
    order: JobOrderRecord,
    extra: Partial<JobServiceResponse> = {},
  ): JobServiceResponse {
    const view = this.viewOf(order);
    return {
      job_id: view.job_id,
      revision: view.revision,
      job_state: view.job_state,
      funds_state: view.funds_state,
      execution_state: view.execution_state,
      operation_id: view.operation_id,
      operation_status: view.operation_status,
      external_state: view.external_state,
      receipt_refs: view.receipt_refs,
      next_allowed_actions: view.next_allowed_actions,
      simulated: true,
      order: view,
      paid: isJobPaid(view),
      payment_status: jobPaymentStatus(view),
      ...extra,
    };
  }

  async createJob(
    input: { job: JobDocument } & MutationContext,
  ): Promise<JobServiceResponse> {
    return this.idempotent(input, "createJob", { job: input.job }, () => {
      const validated = validateJobDocument(input.job, { now: this.now() });
      if (!validated.valid || !validated.job) {
        throw new ServiceRefusal(
          "invalid_job",
          422,
          `invalid job document: ${validated.errors.join("; ")}`,
        );
      }
      const job = validated.job;
      const existing = this.state.orders[job.job_id];
      if (existing) {
        if (jobDocumentDigest(existing.job) === jobDocumentDigest(job)) {
          return this.responseFor(existing);
        }
        throw new ServiceRefusal("job_exists", 409, `job ${job.job_id} already exists`);
      }
      const nowIso = this.now().toISOString();
      const order: JobOrderRecord = {
        job,
        revision: 1,
        job_state: "draft",
        funds_state: "unfunded",
        execution_state: "not_started",
        external_state: "not_applicable",
        operation_id: opId(),
        operation_status: "completed",
        accepted_bid_id: null,
        accepted_terms_digest: null,
        milestones: job.milestones.map((milestone) => ({
          milestone_id: milestone.milestone_id,
          title: milestone.title,
          amount: milestone.amount,
          verification: milestone.verification,
          state: "pending",
          delivery_digest: null,
          execution_receipt_digest: null,
          verification_receipt_digest: null,
          verification_receipt: null,
          payment_receipt: null,
          dispute_id: null,
        })),
        deliveries: [],
        approval_ids: [],
        payment_receipt: null,
        dispute_id: null,
        created_at: nowIso,
        updated_at: nowIso,
        simulated: true,
      };
      this.state.orders[job.job_id] = order;
      return this.responseFor(order);
    });
  }

  async publishJob(jobId: string, input: MutationContext): Promise<JobServiceResponse> {
    return this.idempotent(input, "publishJob", { jobId }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (input.actor.principal_id !== order.job.requester.principal_id) {
        throw new ServiceRefusal("requester_only", 403, "only the requester may publish");
      }
      if (order.job_state !== "draft") {
        throw new ServiceRefusal(
          "illegal_transition",
          409,
          `cannot publish from ${order.job_state}`,
        );
      }
      if (
        order.job.discovery.visibility === "public" &&
        order.job.discovery.public_summary_ref === null
      ) {
        throw new ServiceRefusal(
          "public_summary_ref_required",
          422,
          "public visibility requires an approved public_summary_ref",
        );
      }
      order.job_state = "published";
      order.operation_id = opId();
      order.operation_status = "completed";
      this.bump(order);
      return this.responseFor(order);
    });
  }

  async submitBid(
    jobId: string,
    input: SubmitBidInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const payload = { ...input, idempotencyKey: undefined, actor: undefined, expectedRevision: undefined };
    return this.idempotent(input, "submitBid", { jobId, payload }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (order.job_state !== "published") {
        throw new ServiceRefusal(
          "illegal_transition",
          409,
          `cannot bid on a job in ${order.job_state}`,
        );
      }
      if (input.actor.principal_id !== input.worker_principal_id) {
        throw new ServiceRefusal(
          "worker_actor_mismatch",
          403,
          "bid actor must be the worker principal",
        );
      }
      const nowMs = this.now().getTime();
      const errors: string[] = [];
      if (!PRINCIPAL_ID_RE.test(input.worker_principal_id)) errors.push("worker_principal_id_invalid");
      if (!(PARTY_TYPES as readonly string[]).includes(input.party_type)) {
        errors.push("party_type_invalid");
      }
      if (!Array.isArray(input.capabilities) || input.capabilities.length === 0) {
        errors.push("capabilities_invalid");
      }
      if (!Array.isArray(input.jurisdictions) || input.jurisdictions.length === 0) {
        errors.push("jurisdictions_invalid");
      }
      if (
        !isRecord(input.amount) ||
        typeof input.amount.amount_minor !== "string" ||
        !AMOUNT_MINOR_RE.test(input.amount.amount_minor) ||
        BigInt(input.amount.amount_minor) <= 0n ||
        !(CURRENCIES as readonly string[]).includes(input.amount.currency)
      ) {
        errors.push("amount_invalid");
      }
      if (!isValidUtcTimestamp(input.delivery_deadline)) errors.push("delivery_deadline_invalid");
      if (!isValidUtcTimestamp(input.validity_until)) errors.push("validity_until_invalid");
      if (errors.length > 0) {
        throw new ServiceRefusal("invalid_bid", 422, errors.join("; "));
      }
      if (Date.parse(input.validity_until) <= nowMs) {
        throw new ServiceRefusal("bid_expired", 422, "bid validity window has already closed");
      }
      if (Date.parse(input.delivery_deadline) <= nowMs) {
        throw new ServiceRefusal("bid_deadline_not_in_future", 422, "bid deadline is in the past");
      }
      if (Date.parse(input.delivery_deadline) > Date.parse(order.job.fulfillment.delivery_deadline)) {
        throw new ServiceRefusal(
          "bid_deadline_exceeds_job_deadline",
          422,
          "bid deadline exceeds the job delivery deadline",
        );
      }
      const constraints = order.job.worker_constraints;
      if (!constraints.party_types.includes(input.party_type)) {
        throw new ServiceRefusal("party_type_not_allowed", 422, "party type is not allowed");
      }
      if (constraints.excluded_principal_ids.includes(input.worker_principal_id)) {
        throw new ServiceRefusal("worker_excluded", 403, "worker is excluded from this job");
      }
      for (const capability of constraints.required_capabilities) {
        if (!input.capabilities.includes(capability)) {
          throw new ServiceRefusal(
            "missing_required_capability",
            422,
            `bid is missing required capability ${capability}`,
          );
        }
      }
      if (
        constraints.jurisdictions.length > 0 &&
        !input.jurisdictions.some((item) => constraints.jurisdictions.includes(item))
      ) {
        throw new ServiceRefusal(
          "jurisdiction_not_allowed",
          422,
          "bid jurisdiction does not intersect the job jurisdictions",
        );
      }
      if (input.amount.currency !== constraints.max_price.currency) {
        throw new ServiceRefusal("currency_mismatch", 422, "bid currency differs from job currency");
      }
      if (BigInt(input.amount.amount_minor) > BigInt(constraints.max_price.amount_minor)) {
        throw new ServiceRefusal("bid_above_max_price", 422, "bid exceeds the job max_price");
      }
      const milestoneSum = sumMilestoneAmounts(order.job);
      if (BigInt(input.amount.amount_minor) !== milestoneSum) {
        throw new ServiceRefusal(
          "bid_amount_must_equal_milestone_sum",
          422,
          "fixed-price bid must equal the sum of milestone amounts",
        );
      }
      const credentials = (input.credentials ?? []).map((credential) => {
        if (
          !isRecord(credential) ||
          typeof credential.credential_id !== "string" ||
          typeof credential.issuer !== "string" ||
          !isValidUtcTimestamp(credential.expires_at)
        ) {
          throw new ServiceRefusal("credential_invalid", 422, "bid credential is malformed");
        }
        if (Date.parse(credential.expires_at) <= nowMs) {
          throw new ServiceRefusal("credential_expired", 422, "bid credential is expired");
        }
        return {
          credential_id: credential.credential_id,
          issuer: credential.issuer,
          expires_at: credential.expires_at,
        };
      });
      const termsDigest = jobTermsDigest(order.job);
      const terms = {
        job_id: jobId,
        terms_digest: termsDigest,
        worker_principal_id: input.worker_principal_id,
        party_type: input.party_type,
        capabilities: [...input.capabilities],
        jurisdictions: [...input.jurisdictions],
        amount: { ...input.amount },
        delivery_deadline: input.delivery_deadline,
        milestone_terms: order.job.milestones.map((milestone) => ({
          milestone_id: milestone.milestone_id,
          amount: { ...milestone.amount },
        })),
        credentials,
        validity_until: input.validity_until,
      };
      const digest = bidTermsDigest(terms);
      const bid: BidRecord = {
        bid_id: bidId(),
        ...terms,
        bid_digest: digest,
        signature: input.signature ?? `simulated:${digest}`,
        simulated: true,
        status: "submitted",
        created_at: this.now().toISOString(),
      };
      this.state.bids[bid.bid_id] = bid;
      order.operation_id = opId();
      order.operation_status = "completed";
      this.bump(order);
      return this.responseFor(order, { bid });
    });
  }

  async acceptBid(
    jobId: string,
    bidId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse> {
    return this.idempotent(input, "acceptBid", { jobId, bidId }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (input.actor.principal_id !== order.job.requester.principal_id) {
        throw new ServiceRefusal("requester_only", 403, "only the requester may accept a bid");
      }
      if (order.job_state !== "published") {
        throw new ServiceRefusal(
          "illegal_transition",
          409,
          `cannot accept a bid from ${order.job_state}`,
        );
      }
      const bid = this.state.bids[bidId];
      if (!bid || bid.job_id !== jobId) {
        throw new ServiceRefusal("bid_not_found", 404, `bid ${bidId} not found`);
      }
      if (bid.status !== "submitted") {
        throw new ServiceRefusal("bid_not_open", 409, `bid ${bidId} is ${bid.status}`);
      }
      if (Date.parse(bid.validity_until) <= this.now().getTime()) {
        bid.status = "expired";
        this.saveState();
        throw new ServiceRefusal("bid_expired", 409, `bid ${bidId} has expired`);
      }
      if (bid.terms_digest !== jobTermsDigest(order.job)) {
        throw new ServiceRefusal(
          "bid_terms_digest_mismatch",
          409,
          "bid binds a different job terms digest",
        );
      }
      for (const other of Object.values(this.state.bids)) {
        if (other.job_id === jobId && other.bid_id !== bidId && other.status === "submitted") {
          other.status = "rejected";
        }
      }
      bid.status = "accepted";
      order.accepted_bid_id = bid.bid_id;
      order.accepted_terms_digest = acceptedTermsDigest(
        jobDocumentDigest(order.job),
        bid.bid_digest,
      );
      order.job_state = "accepted";
      order.funds_state = "unfunded";
      order.execution_state = "not_started";
      order.external_state = "not_applicable";
      order.operation_id = opId();
      order.operation_status = "completed";
      this.bump(order);
      return this.responseFor(order, {
        bid,
        accepted: true,
        funding_required: true,
      });
    });
  }

  private checkCaps(
    wallet: WalletRecord,
    order: JobOrderRecord,
    amountMinor: string,
  ): void {
    const caps = wallet.caps;
    const nowMs = this.now().getTime();
    if (caps.valid_from && Date.parse(caps.valid_from) > nowMs) {
      throw new ServiceRefusal("cap_not_yet_valid", 403, "wallet cap policy is not yet valid");
    }
    if (caps.valid_until && Date.parse(caps.valid_until) <= nowMs) {
      throw new ServiceRefusal("cap_expired", 403, "wallet cap policy has expired");
    }
    if (BigInt(amountMinor) > BigInt(caps.per_transaction_max_minor)) {
      throw new ServiceRefusal(
        "cap_exceeded:per_transaction",
        403,
        "amount exceeds the per-transaction cap",
      );
    }
    if (BigInt(amountMinor) > BigInt(caps.job_max_minor)) {
      throw new ServiceRefusal("cap_exceeded:job", 403, "amount exceeds the job cap");
    }
    const day = this.now().toISOString().slice(0, 10);
    const dailyUsed = wallet.daily_reserved[day] ?? "0";
    if (BigInt(dailyUsed) + BigInt(amountMinor) > BigInt(caps.daily_max_minor)) {
      throw new ServiceRefusal("cap_exceeded:daily", 403, "amount exceeds the daily cap");
    }
    if (
      caps.allowed_jurisdictions.length > 0 &&
      order.job.worker_constraints.jurisdictions.length > 0 &&
      !order.job.worker_constraints.jurisdictions.some((item) =>
        caps.allowed_jurisdictions.includes(item),
      )
    ) {
      throw new ServiceRefusal(
        "cap_exceeded:jurisdiction",
        403,
        "job jurisdiction is outside the wallet policy",
      );
    }
    if (!caps.allowed_categories.includes(order.job.fulfillment.kind)) {
      throw new ServiceRefusal(
        "cap_exceeded:category",
        403,
        "job category is outside the wallet policy",
      );
    }
  }

  private createApproval(
    wallet: WalletRecord,
    input: {
      kind: ApprovalRecordView["kind"];
      job_id: string | null;
      milestone_id: string | null;
      accepted_terms_digest: string | null;
      amount: Money | null;
      beneficiary_principal_id: string | null;
      required_approvals: number;
      caps_change?: WalletCapsInput;
    },
  ): ApprovalRecordView {
    const now = this.now();
    const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    const nonce = randomBytes(12).toString("hex");
    const intent = {
      kind: input.kind,
      job_id: input.job_id,
      milestone_id: input.milestone_id,
      accepted_terms_digest: input.accepted_terms_digest,
      amount: input.amount,
      beneficiary_principal_id: input.beneficiary_principal_id,
      wallet_id: wallet.wallet_id,
      policy_revision: wallet.caps.policy_revision,
      expires_at: expires,
      nonce,
    };
    const approval: ApprovalRecordView = {
      approval_id: approvalId(),
      ...input,
      wallet_id: wallet.wallet_id,
      policy_revision: wallet.caps.policy_revision,
      approvals: [],
      status: "pending",
      expires_at: expires,
      nonce,
      created_at: now.toISOString(),
      intent_digest: `sha256:${sha256Hex(canonicalizeJcs(intent))}`,
      simulated: true,
    };
    this.state.approvals[approval.approval_id] = approval;
    return approval;
  }

  private reserveFunds(
    order: JobOrderRecord,
    wallet: WalletRecord,
    ctx: MutationContext,
  ): JobServiceResponse {
    const amount = sumMilestoneAmounts(order.job);
    const amountMinor = amount.toString();
    if (BigInt(wallet.available_minor) < amount) {
      order.job_state = "funding_failed";
      order.funds_state = "funding_failed";
      order.external_state = "failed";
      order.operation_status = "failed";
      order.operation_id = opId();
      this.bump(order);
      return this.responseFor(order, {
        code: "insufficient_funds",
        reason: "wallet available balance is below the job amount",
      });
    }
    try {
      this.checkCaps(wallet, order, amountMinor);
    } catch (error) {
      if (error instanceof ServiceRefusal) {
        order.operation_status = "refused";
        order.operation_id = opId();
        this.bump(order);
        return this.responseFor(order, { code: error.code, reason: error.message });
      }
      throw error;
    }
    const currency = order.job.worker_constraints.max_price.currency;
    const money: Money = { amount_minor: amountMinor, currency };
    const outcome = this.rail.reserve({
      job_id: order.job.job_id,
      amount: money,
      idempotency_key: ctx.idempotencyKey,
    });
    if (outcome.state === "simulated_confirmed") {
      wallet.available_minor = subMinor(wallet.available_minor, amountMinor);
      wallet.reserved_minor = addMinor(wallet.reserved_minor, amountMinor);
      const day = this.now().toISOString().slice(0, 10);
      wallet.daily_reserved[day] = addMinor(wallet.daily_reserved[day] ?? "0", amountMinor);
      order.job_state = "active";
      order.funds_state = "reserved";
      order.external_state = outcome.state;
      order.operation_status = "completed";
      order.operation_id = opId();
      this.bump(order);
      return this.responseFor(order);
    }
    if (outcome.state === "pending") {
      wallet.available_minor = subMinor(wallet.available_minor, amountMinor);
      wallet.pending_minor = addMinor(wallet.pending_minor, amountMinor);
      const operation: PendingOperation = {
        operation_id: opId(),
        kind: "fund",
        job_id: order.job.job_id,
        milestone_id: null,
        amount: money,
        rail_ref: outcome.rail_ref,
        created_at: this.now().toISOString(),
        status: "pending",
      };
      this.state.pending_operations[operation.operation_id] = operation;
      order.job_state = "funding_pending";
      order.funds_state = "funding_pending";
      order.external_state = "pending";
      order.operation_status = "pending";
      order.operation_id = operation.operation_id;
      this.bump(order);
      return this.responseFor(order);
    }
    order.job_state = "funding_failed";
    order.funds_state = "funding_failed";
    order.external_state = "failed";
    order.operation_status = "failed";
    order.operation_id = opId();
    this.bump(order);
    return this.responseFor(order, {
      code: outcome.reason ?? "rail_failed",
      reason: "simulated rail refused the reservation",
    });
  }

  async fundJob(jobId: string, input: MutationContext): Promise<JobServiceResponse> {
    return this.idempotent(input, "fundJob", { jobId }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (input.actor.principal_id !== order.job.requester.principal_id) {
        throw new ServiceRefusal("requester_only", 403, "only the requester may fund a job");
      }
      if (order.job_state !== "accepted") {
        throw new ServiceRefusal(
          "illegal_transition",
          409,
          `cannot fund a job in ${order.job_state}`,
        );
      }
      if (!order.accepted_bid_id || !order.accepted_terms_digest) {
        throw new ServiceRefusal("bid_not_accepted", 409, "no accepted bid on this job");
      }
      const wallet = this.getWallet(order.job.requester.wallet_id);
      const amount = sumMilestoneAmounts(order.job);
      const amountMinor = amount.toString();
      const caps = wallet.caps;
      const needsApproval =
        BigInt(amountMinor) > BigInt(caps.approval_threshold_minor) ||
        caps.min_approvals > 1;
      if (needsApproval) {
        const bid = this.state.bids[order.accepted_bid_id];
        const approval = this.createApproval(wallet, {
          kind: "funding",
          job_id: jobId,
          milestone_id: null,
          accepted_terms_digest: order.accepted_terms_digest,
          amount: { amount_minor: amountMinor, currency: order.job.worker_constraints.max_price.currency },
          beneficiary_principal_id: bid?.worker_principal_id ?? null,
          required_approvals: caps.min_approvals,
        });
        order.approval_ids.push(approval.approval_id);
        order.job_state = "funding_pending";
        order.funds_state = "funding_pending";
        order.external_state = "not_applicable";
        order.operation_status = "pending";
        order.operation_id = opId();
        this.bump(order);
        return this.responseFor(order, { approval });
      }
      return this.reserveFunds(order, wallet, input);
    });
  }

  async submitDelivery(
    jobId: string,
    input: SubmitDeliveryInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const payload = {
      milestone_id: input.milestone_id,
      artifact_digest: input.artifact_digest,
      artifact_bytes: input.artifact_bytes,
      artifact_files: input.artifact_files,
      execution_receipt: input.execution_receipt,
      execution_receipt_digest: input.execution_receipt_digest,
      submitted_by: input.submitted_by,
    };
    return this.idempotent(input, "submitDelivery", { jobId, payload }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (order.job_state !== "active" && order.job_state !== "changes_requested") {
        throw new ServiceRefusal(
          "illegal_transition",
          409,
          `cannot deliver a job in ${order.job_state}`,
        );
      }
      const milestone = order.milestones.find((item) => item.milestone_id === input.milestone_id);
      if (!milestone) {
        throw new ServiceRefusal("milestone_not_found", 404, `milestone ${input.milestone_id} not found`);
      }
      if (milestone.state !== "pending" && milestone.state !== "rejected") {
        throw new ServiceRefusal(
          "milestone_not_deliverable",
          409,
          `milestone ${input.milestone_id} is ${milestone.state}`,
        );
      }
      if (input.submitted_by !== input.actor.principal_id) {
        throw new ServiceRefusal("actor_mismatch", 403, "submitted_by must match the actor");
      }
      const receipt = input.execution_receipt;
      if (!isRecord(receipt) || receipt.kind !== "job.execution") {
        throw new ServiceRefusal(
          "execution_receipt_required",
          422,
          "a canonical job.execution receipt is required",
        );
      }
      const validated = validateJobExecutionPayload(receipt.payload);
      if (!validated.valid || !validated.payload) {
        throw new ServiceRefusal(
          "execution_receipt_invalid",
          422,
          validated.errors.join("; "),
        );
      }
      const execution = validated.payload;
      if (execution.job_id !== jobId || execution.milestone_id !== input.milestone_id) {
        throw new ServiceRefusal(
          "execution_receipt_binding_mismatch",
          422,
          "execution receipt binds a different job or milestone",
        );
      }
      const expectedTerms = order.accepted_terms_digest ?? jobTermsDigest(order.job);
      if (execution.terms_digest !== expectedTerms) {
        throw new ServiceRefusal(
          "execution_receipt_terms_mismatch",
          422,
          "execution receipt binds a different accepted terms digest",
        );
      }
      if (
        execution.artifact_digest !== input.artifact_digest ||
        execution.artifact_bytes !== input.artifact_bytes ||
        execution.artifact_files !== input.artifact_files
      ) {
        throw new ServiceRefusal(
          "execution_receipt_artifact_mismatch",
          422,
          "execution receipt artifact digest does not match the delivery",
        );
      }
      if (this.verifyExecutionReceipt && !this.verifyExecutionReceipt(receipt)) {
        throw new ServiceRefusal(
          "execution_receipt_signature_invalid",
          422,
          "execution receipt signature did not verify",
        );
      }
      const digest = input.execution_receipt_digest ?? jobReceiptDigest(receipt);
      if (digest !== jobReceiptDigest(receipt)) {
        throw new ServiceRefusal(
          "execution_receipt_digest_mismatch",
          422,
          "execution receipt digest does not match the receipt",
        );
      }
      const delivery: DeliveryRecord = {
        delivery_id: deliveryId(),
        job_id: jobId,
        milestone_id: input.milestone_id,
        artifact_digest: input.artifact_digest,
        artifact_bytes: input.artifact_bytes,
        artifact_files: input.artifact_files,
        execution_receipt_digest: digest,
        execution_receipt: receipt,
        submitted_at: this.now().toISOString(),
        submitted_by: input.submitted_by,
        status: "submitted",
      };
      order.deliveries.push(delivery);
      milestone.state = "submitted";
      milestone.delivery_digest = digest;
      milestone.execution_receipt_digest = digest;
      order.job_state = "milestone_submitted";
      order.execution_state = "delivered";
      order.operation_id = opId();
      order.operation_status = "completed";
      this.bump(order);
      return this.responseFor(order, { delivery });
    });
  }

  async verifyMilestone(
    jobId: string,
    milestoneId: string,
    input: VerifyMilestoneInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const payload = {
      decision: input.decision,
      verifier_principal_id: input.verifier_principal_id,
      reasons: input.reasons,
      evidence_refs: input.evidence_refs,
      verification_receipt: input.verification_receipt,
    };
    return this.idempotent(input, "verifyMilestone", { jobId, milestoneId, payload }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (order.job_state !== "milestone_submitted") {
        throw new ServiceRefusal(
          "illegal_transition",
          409,
          `cannot verify a job in ${order.job_state}`,
        );
      }
      const milestone = order.milestones.find((item) => item.milestone_id === milestoneId);
      if (!milestone) {
        throw new ServiceRefusal("milestone_not_found", 404, `milestone ${milestoneId} not found`);
      }
      if (milestone.state !== "submitted") {
        throw new ServiceRefusal(
          "milestone_not_submitted",
          409,
          `milestone ${milestoneId} is ${milestone.state}`,
        );
      }
      const authorizedVerifier =
        milestone.verification.verifier_principal_id ?? order.job.requester.principal_id;
      if (input.actor.principal_id !== authorizedVerifier) {
        throw new ServiceRefusal(
          "verifier_not_authorized",
          403,
          "actor is not the authorized verifier for this milestone",
        );
      }
      if (input.verifier_principal_id !== input.actor.principal_id) {
        throw new ServiceRefusal(
          "verifier_actor_mismatch",
          403,
          "verifier_principal_id must match the actor",
        );
      }
      if (!["accepted", "rejected", "changes_requested"].includes(input.decision)) {
        throw new ServiceRefusal("decision_invalid", 422, "unsupported verification decision");
      }
      let verificationDigest: string | null = null;
      if (input.verification_receipt) {
        const receipt = input.verification_receipt;
        if (!isRecord(receipt) || receipt.kind !== "job.verification") {
          throw new ServiceRefusal(
            "verification_receipt_invalid",
            422,
            "verification receipt must be a canonical job.verification receipt",
          );
        }
        const validated = validateJobVerificationPayload(receipt.payload);
        if (!validated.valid || !validated.payload) {
          throw new ServiceRefusal(
            "verification_receipt_invalid",
            422,
            validated.errors.join("; "),
          );
        }
        const verification = validated.payload;
        if (
          verification.job_id !== jobId ||
          verification.milestone_id !== milestoneId ||
          verification.decision !== input.decision ||
          verification.verifier_principal_id !== input.verifier_principal_id ||
          verification.terms_digest !== (order.accepted_terms_digest ?? jobTermsDigest(order.job)) ||
          verification.execution_receipt_digest !== milestone.execution_receipt_digest
        ) {
          throw new ServiceRefusal(
            "verification_receipt_binding_mismatch",
            422,
            "verification receipt does not bind this job, milestone, delivery and decision",
          );
        }
        milestone.verification_receipt = receipt;
        verificationDigest = jobReceiptDigest(receipt);
        milestone.verification_receipt_digest = verificationDigest;
      }
      if (input.decision === "accepted") {
        milestone.state = "verified";
        order.job_state = "review";
        order.execution_state = "verified";
      } else {
        milestone.state = "rejected";
        order.job_state = "changes_requested";
        order.execution_state = "rejected";
      }
      order.operation_id = opId();
      order.operation_status = "completed";
      this.bump(order);
      return this.responseFor(order);
    });
  }

  private applyRelease(
    order: JobOrderRecord,
    milestone: MilestoneState,
    wallet: WalletRecord,
    railState: string,
    railRef: string | null,
  ): void {
    const amountMinor = milestone.amount.amount_minor;
    wallet.reserved_minor = subMinor(wallet.reserved_minor, amountMinor);
    const receipt = createPaymentReceiptRef({
      kind: "payment.release",
      rail_state: railState,
      rail_ref: railRef,
      amount: milestone.amount,
      issued_at: this.now().toISOString(),
      simulated: true,
    });
    milestone.state = "released";
    milestone.payment_receipt = receipt;
    order.payment_receipt = receipt;
    const allReleased = order.milestones.every((item) => item.state === "released");
    if (allReleased) {
      order.job_state = "completed";
      order.funds_state = "released";
      order.execution_state = "completed";
    } else {
      order.job_state = "active";
      order.funds_state = "reserved";
      order.execution_state = "in_progress";
    }
    order.external_state = railState as ExternalState;
    order.operation_status = "completed";
    order.operation_id = opId();
    this.bump(order);
  }

  async releaseMilestone(
    jobId: string,
    milestoneId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse> {
    return this.idempotent(input, "releaseMilestone", { jobId, milestoneId }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (input.actor.principal_id !== order.job.requester.principal_id) {
        throw new ServiceRefusal("requester_only", 403, "only the requester may release funds");
      }
      const milestone = order.milestones.find((item) => item.milestone_id === milestoneId);
      if (!milestone) {
        throw new ServiceRefusal("milestone_not_found", 404, `milestone ${milestoneId} not found`);
      }
      if (milestone.state !== "verified") {
        throw new ServiceRefusal(
          "milestone_not_verified",
          409,
          `milestone ${milestoneId} is ${milestone.state}; verification is required before release`,
        );
      }
      if (order.job_state !== "review" && order.job_state !== "active") {
        throw new ServiceRefusal(
          "illegal_transition",
          409,
          `cannot release from ${order.job_state}`,
        );
      }
      const wallet = this.getWallet(order.job.requester.wallet_id);
      if (BigInt(wallet.reserved_minor) < BigInt(milestone.amount.amount_minor)) {
        throw new ServiceRefusal(
          "reserved_balance_insufficient",
          409,
          "reserved balance does not cover the milestone amount",
        );
      }
      const outcome = this.rail.release({
        job_id: jobId,
        milestone_id: milestoneId,
        amount: milestone.amount,
        idempotency_key: input.idempotencyKey,
      });
      if (outcome.state === "simulated_confirmed") {
        this.applyRelease(order, milestone, wallet, outcome.state, outcome.rail_ref);
        return this.responseFor(order, { payment_receipt: milestone.payment_receipt });
      }
      if (outcome.state === "pending") {
        const operation: PendingOperation = {
          operation_id: opId(),
          kind: "release",
          job_id: jobId,
          milestone_id: milestoneId,
          amount: milestone.amount,
          rail_ref: outcome.rail_ref,
          created_at: this.now().toISOString(),
          status: "pending",
        };
        this.state.pending_operations[operation.operation_id] = operation;
        milestone.state = "release_pending";
        order.job_state = "release_pending";
        order.funds_state = "release_pending";
        order.external_state = "pending";
        order.operation_status = "pending";
        order.operation_id = operation.operation_id;
        this.bump(order);
        return this.responseFor(order);
      }
      order.external_state = "failed";
      order.operation_status = "failed";
      order.operation_id = opId();
      this.bump(order);
      return this.responseFor(order, {
        code: outcome.reason ?? "rail_failed",
        reason: "simulated rail refused the release",
      });
    });
  }

  async disputeMilestone(
    jobId: string,
    milestoneId: string,
    input: DisputeInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const payload = {
      opened_by: input.opened_by,
      reason: input.reason,
      evidence_refs: input.evidence_refs,
    };
    return this.idempotent(input, "disputeMilestone", { jobId, milestoneId, payload }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      const milestone = order.milestones.find((item) => item.milestone_id === milestoneId);
      if (!milestone) {
        throw new ServiceRefusal("milestone_not_found", 404, `milestone ${milestoneId} not found`);
      }
      if (milestone.state === "released" || milestone.state === "refunded") {
        throw new ServiceRefusal(
          "milestone_already_settled",
          409,
          `milestone ${milestoneId} is already ${milestone.state}`,
        );
      }
      if (milestone.state === "disputed") {
        throw new ServiceRefusal("already_disputed", 409, "milestone is already disputed");
      }
      if (milestone.state === "pending") {
        throw new ServiceRefusal(
          "milestone_not_delivered",
          409,
          "cannot dispute a milestone with no delivery",
        );
      }
      if (input.opened_by !== input.actor.principal_id) {
        throw new ServiceRefusal("actor_mismatch", 403, "opened_by must match the actor");
      }
      const requester = order.job.requester.principal_id;
      const worker = order.accepted_bid_id
        ? this.state.bids[order.accepted_bid_id]?.worker_principal_id
        : null;
      if (input.actor.principal_id !== requester && input.actor.principal_id !== worker) {
        throw new ServiceRefusal(
          "party_only",
          403,
          "only the requester or the accepted worker may open a dispute",
        );
      }
      if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
        throw new ServiceRefusal("reason_required", 422, "a dispute reason is required");
      }
      const evidenceRefs = (input.evidence_refs ?? []).map((ref) => {
        if (!isBoundedRef(ref)) {
          throw new ServiceRefusal("evidence_ref_invalid", 422, "dispute evidence ref is invalid");
        }
        return ref;
      });
      const dispute: DisputeCase = {
        dispute_id: disputeId(),
        job_id: jobId,
        milestone_id: milestoneId,
        opened_by: input.opened_by,
        reason: input.reason,
        evidence_refs: evidenceRefs,
        status: "open",
        amount: milestone.amount,
        created_at: this.now().toISOString(),
        resolved_at: null,
        resolution: null,
      };
      this.state.disputes[dispute.dispute_id] = dispute;
      milestone.state = "disputed";
      milestone.dispute_id = dispute.dispute_id;
      order.dispute_id = dispute.dispute_id;
      order.job_state = "disputed";
      order.execution_state = "disputed";
      order.operation_id = opId();
      order.operation_status = "completed";
      this.bump(order);
      return this.responseFor(order, { dispute });
    });
  }

  private applyRefund(
    order: JobOrderRecord,
    milestone: MilestoneState,
    wallet: WalletRecord,
    railState: string,
    railRef: string | null,
  ): void {
    const amountMinor = milestone.amount.amount_minor;
    wallet.reserved_minor = subMinor(wallet.reserved_minor, amountMinor);
    wallet.available_minor = addMinor(wallet.available_minor, amountMinor);
    const receipt = createPaymentReceiptRef({
      kind: "payment.refund",
      rail_state: railState,
      rail_ref: railRef,
      amount: milestone.amount,
      issued_at: this.now().toISOString(),
      simulated: true,
    });
    milestone.state = "refunded";
    milestone.payment_receipt = receipt;
    order.payment_receipt = receipt;
    const dispute = milestone.dispute_id ? this.state.disputes[milestone.dispute_id] : null;
    if (dispute) {
      dispute.status = "resolved";
      dispute.resolved_at = this.now().toISOString();
      dispute.resolution = "refund";
    }
    const allSettled = order.milestones.every(
      (item) => item.state === "released" || item.state === "refunded",
    );
    if (allSettled) {
      order.job_state = "closed";
      const anyReleased = order.milestones.some((item) => item.state === "released");
      order.funds_state = anyReleased ? "released" : "refunded";
      order.execution_state = anyReleased ? "completed" : "failed";
    } else {
      order.job_state = "active";
      order.funds_state = "reserved";
    }
    order.external_state = railState as ExternalState;
    order.operation_status = "completed";
    order.operation_id = opId();
    this.bump(order);
  }

  async refundMilestone(
    jobId: string,
    milestoneId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse> {
    return this.idempotent(input, "refundMilestone", { jobId, milestoneId }, () => {
      const order = this.getOrder(jobId);
      this.checkRevision(order, input);
      if (input.actor.principal_id !== order.job.requester.principal_id) {
        throw new ServiceRefusal("requester_only", 403, "only the requester may authorize a refund");
      }
      const milestone = order.milestones.find((item) => item.milestone_id === milestoneId);
      if (!milestone) {
        throw new ServiceRefusal("milestone_not_found", 404, `milestone ${milestoneId} not found`);
      }
      if (milestone.state !== "disputed") {
        throw new ServiceRefusal(
          "milestone_not_disputed",
          409,
          `milestone ${milestoneId} is ${milestone.state}; a scoped dispute is required`,
        );
      }
      const wallet = this.getWallet(order.job.requester.wallet_id);
      if (BigInt(wallet.reserved_minor) < BigInt(milestone.amount.amount_minor)) {
        throw new ServiceRefusal(
          "reserved_balance_insufficient",
          409,
          "reserved balance does not cover the refund",
        );
      }
      const outcome = this.rail.refund({
        job_id: jobId,
        milestone_id: milestoneId,
        amount: milestone.amount,
        idempotency_key: input.idempotencyKey,
      });
      if (outcome.state === "simulated_confirmed") {
        this.applyRefund(order, milestone, wallet, outcome.state, outcome.rail_ref);
        return this.responseFor(order, { payment_receipt: milestone.payment_receipt });
      }
      if (outcome.state === "pending") {
        const operation: PendingOperation = {
          operation_id: opId(),
          kind: "refund",
          job_id: jobId,
          milestone_id: milestoneId,
          amount: milestone.amount,
          rail_ref: outcome.rail_ref,
          created_at: this.now().toISOString(),
          status: "pending",
        };
        this.state.pending_operations[operation.operation_id] = operation;
        order.job_state = "resolution_pending";
        order.external_state = "pending";
        order.operation_status = "pending";
        order.operation_id = operation.operation_id;
        this.bump(order);
        return this.responseFor(order);
      }
      order.external_state = "failed";
      order.operation_status = "failed";
      order.operation_id = opId();
      this.bump(order);
      return this.responseFor(order, {
        code: outcome.reason ?? "rail_failed",
        reason: "simulated rail refused the refund",
      });
    });
  }

  /**
   * Reconcile a pending simulated rail operation. Only the observed rail
   * outcome moves the order; a pending operation is never assumed failed or
   * paid before this call.
   */
  reconcileOperation(
    operationId: string,
    outcome: "simulated_confirmed" | "failed",
  ): JobServiceResponse {
    const operation = this.state.pending_operations[operationId];
    if (!operation) {
      throw new ServiceRefusal("operation_not_found", 404, `operation ${operationId} not found`);
    }
    if (operation.status !== "pending") {
      return this.responseFor(this.getOrder(operation.job_id));
    }
    const order = this.getOrder(operation.job_id);
    const wallet = this.getWallet(order.job.requester.wallet_id);
    operation.status = outcome === "simulated_confirmed" ? "confirmed" : "failed";
    if (operation.kind === "fund") {
      const amountMinor = operation.amount.amount_minor;
      wallet.pending_minor = subMinor(wallet.pending_minor, amountMinor);
      if (outcome === "simulated_confirmed") {
        wallet.reserved_minor = addMinor(wallet.reserved_minor, amountMinor);
        const day = this.now().toISOString().slice(0, 10);
        wallet.daily_reserved[day] = addMinor(wallet.daily_reserved[day] ?? "0", amountMinor);
        order.job_state = "active";
        order.funds_state = "reserved";
        order.external_state = "simulated_confirmed";
        order.operation_status = "completed";
      } else {
        wallet.available_minor = addMinor(wallet.available_minor, amountMinor);
        order.job_state = "funding_failed";
        order.funds_state = "funding_failed";
        order.external_state = "failed";
        order.operation_status = "failed";
      }
      order.operation_id = opId();
      this.bump(order);
      this.saveState();
      return this.responseFor(order);
    }
    const milestone = order.milestones.find((item) => item.milestone_id === operation.milestone_id);
    if (!milestone) {
      throw new ServiceRefusal("milestone_not_found", 404, "pending operation milestone missing");
    }
    if (operation.kind === "release") {
      if (outcome === "simulated_confirmed") {
        this.applyRelease(order, milestone, wallet, "simulated_confirmed", operation.rail_ref);
      } else {
        milestone.state = "verified";
        order.job_state = "review";
        order.funds_state = "reserved";
        order.external_state = "failed";
        order.operation_status = "failed";
        order.operation_id = opId();
        this.bump(order);
      }
    } else {
      if (outcome === "simulated_confirmed") {
        this.applyRefund(order, milestone, wallet, "simulated_confirmed", operation.rail_ref);
      } else {
        order.job_state = "disputed";
        order.external_state = "failed";
        order.operation_status = "failed";
        order.operation_id = opId();
        this.bump(order);
      }
    }
    this.saveState();
    return this.responseFor(order);
  }

  async listJobs(filter: ListJobsFilter = {}): Promise<JobListResponse> {
    const jobs = Object.values(this.state.orders)
      .filter((order) => {
        if (filter.state && order.job_state !== filter.state) return false;
        if (filter.wallet_id && order.job.requester.wallet_id !== filter.wallet_id) return false;
        if (filter.public) {
          if (order.job.discovery.visibility !== "public") return false;
          if (order.job_state !== "published") return false;
        }
        if (filter.role === "buying" && filter.principal_id) {
          if (order.job.requester.principal_id !== filter.principal_id) return false;
        }
        if (filter.role === "selling" && filter.principal_id) {
          const bids = Object.values(this.state.bids).filter(
            (bid) => bid.job_id === order.job.job_id,
          );
          if (!bids.some((bid) => bid.worker_principal_id === filter.principal_id)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const byTime = Date.parse(b.created_at) - Date.parse(a.created_at);
        return byTime !== 0 ? byTime : a.job.job_id.localeCompare(b.job.job_id);
      })
      .map((order) => this.responseFor(order));
    return { jobs, count: jobs.length, simulated: true };
  }

  async getJob(jobId: string): Promise<JobServiceResponse> {
    return this.responseFor(this.getOrder(jobId));
  }

  async listWorkers(filter: WorkerFilter = {}): Promise<WorkerDirectoryResponse> {
    const matches = filterWorkers(this.workers, filter);
    return {
      workers: matches,
      count: matches.length,
      eligible_count: matches.filter((match) => match.eligible).length,
      filters: filter,
      simulated: true,
    };
  }

  async getWorker(workerId: string): Promise<WorkerProfileResponse> {
    const worker = this.workers.find((item) => item.worker_id === workerId);
    if (!worker) throw new ServiceRefusal("worker_not_found", 404, `worker ${workerId} not found`);
    return {
      worker,
      responsible_principal_id: worker.responsible_principal_id,
      credentials: worker.credentials,
      reputation: await this.getReputation(workerId),
      publication_scope: worker.publication_scope,
      simulated: true,
    };
  }

  async getReputation(workerId: string): Promise<ReputationSummary> {
    const worker = this.workers.find((item) => item.worker_id === workerId);
    if (!worker) throw new ServiceRefusal("worker_not_found", 404, `worker ${workerId} not found`);
    const capabilities = new Map<string, ReputationCapability>();
    for (const baseline of SYNTHETIC_REPUTATION[workerId] ?? []) {
      capabilities.set(baseline.capability, {
        ...baseline,
        dispute_outcomes: { ...baseline.dispute_outcomes },
        sample_period: { ...baseline.sample_period },
        evidence_refs: [...baseline.evidence_refs],
      });
    }
    for (const order of Object.values(this.state.orders)) {
      if (!order.accepted_bid_id) continue;
      const bid = this.state.bids[order.accepted_bid_id];
      if (!bid || bid.worker_principal_id !== workerId) continue;
      const capability = order.job.worker_constraints.required_capabilities[0] ?? "general";
      const entry =
        capabilities.get(capability) ??
        ({
          capability,
          completed: 0,
          cancelled: 0,
          disputed: 0,
          dispute_outcomes: { worker_won: 0, worker_lost: 0, split: 0, open: 0 },
          sample_period: { from: null, to: null },
          evidence_refs: [],
        } satisfies ReputationCapability);
      if (order.job_state === "completed") entry.completed += 1;
      if (order.job_state === "cancelled") entry.cancelled += 1;
      if (order.job_state === "disputed" || order.job_state === "closed") {
        const dispute = order.dispute_id ? this.state.disputes[order.dispute_id] : null;
        if (dispute) {
          entry.disputed += 1;
          if (dispute.status === "open") entry.dispute_outcomes.open += 1;
          else if (dispute.resolution === "refund") entry.dispute_outcomes.worker_lost += 1;
          else if (dispute.resolution === "release") entry.dispute_outcomes.worker_won += 1;
          else entry.dispute_outcomes.split += 1;
        }
      }
      capabilities.set(capability, entry);
    }
    return {
      worker_id: workerId,
      capabilities: [...capabilities.values()].sort((a, b) =>
        a.capability.localeCompare(b.capability),
      ),
      note: "Contextual outcome counts only; no universal trust score. Simulated fixture data.",
      simulated: true,
    };
  }

  async getReceipts(jobId: string): Promise<JobReceiptsResponse> {
    const order = this.getOrder(jobId);
    const receipts: ReceiptRef[] = [
      {
        receipt_id: `order_${jobId}`,
        kind: "order",
        digest: jobTermsDigest(order.job),
        job_id: jobId,
        state: order.job_state,
        simulated: true,
      },
    ];
    for (const delivery of order.deliveries) {
      receipts.push({
        receipt_id: `exec_${delivery.execution_receipt_digest.slice("sha256:".length, "sha256:".length + 24)}`,
        kind: "execution",
        digest: delivery.execution_receipt_digest,
        job_id: jobId,
        milestone_id: delivery.milestone_id,
        state: delivery.status,
        simulated: true,
      });
    }
    for (const milestone of order.milestones) {
      if (milestone.verification_receipt_digest) {
        receipts.push({
          receipt_id: `verify_${milestone.verification_receipt_digest.slice("sha256:".length, "sha256:".length + 24)}`,
          kind: "verification",
          digest: milestone.verification_receipt_digest,
          job_id: jobId,
          milestone_id: milestone.milestone_id,
          state: milestone.state,
          simulated: true,
        });
      }
      if (milestone.payment_receipt) {
        receipts.push({
          receipt_id: milestone.payment_receipt.receipt_id,
          kind: "payment",
          digest: milestone.payment_receipt.receipt_digest,
          job_id: jobId,
          milestone_id: milestone.milestone_id,
          state: milestone.payment_receipt.rail_state,
          simulated: true,
        });
        receipts.push({
          receipt_id: `ext_${milestone.payment_receipt.rail_ref ?? milestone.payment_receipt.receipt_id}`,
          kind: "external",
          digest: null,
          job_id: jobId,
          milestone_id: milestone.milestone_id,
          state: milestone.payment_receipt.rail_state,
          simulated: true,
        });
      }
    }
    for (const approval of Object.values(this.state.approvals)) {
      if (approval.job_id === jobId) {
        receipts.push({
          receipt_id: approval.approval_id,
          kind: "spend",
          digest: approval.intent_digest,
          job_id: jobId,
          state: approval.status,
          simulated: true,
        });
      }
    }
    if (order.dispute_id) {
      const dispute = this.state.disputes[order.dispute_id];
      if (dispute) {
        receipts.push({
          receipt_id: dispute.dispute_id,
          kind: "dispute",
          digest: null,
          job_id: jobId,
          milestone_id: dispute.milestone_id,
          state: dispute.status,
          simulated: true,
        });
      }
    }
    return {
      job_id: jobId,
      receipts,
      order: this.viewOf(order),
      simulated: true,
    };
  }

  async getWalletBalance(walletId?: string): Promise<WalletBalance> {
    const wallet = this.getWallet(walletId);
    return {
      wallet_id: wallet.wallet_id,
      currency: wallet.currency,
      available_minor: wallet.available_minor,
      reserved_minor: wallet.reserved_minor,
      pending_minor: wallet.pending_minor,
      as_of: this.now().toISOString(),
      external_state: "simulated_confirmed",
      simulated: true,
    };
  }

  async getWalletCaps(walletId?: string): Promise<WalletCapsResponse> {
    const wallet = this.getWallet(walletId);
    const pending = Object.values(this.state.approvals)
      .filter(
        (approval) =>
          approval.wallet_id === wallet.wallet_id &&
          approval.kind === "cap_change" &&
          approval.status === "pending",
      )
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    return {
      wallet_id: wallet.wallet_id,
      caps: wallet.caps,
      pending_change: pending ?? null,
      simulated: true,
    };
  }

  async setWalletCaps(
    walletId: string,
    caps: WalletCapsInput,
    input: MutationContext,
  ): Promise<WalletCapsResponse> {
    return this.idempotent(input, "setWalletCaps", { walletId, caps }, () => {
      const wallet = this.getWallet(walletId);
      const validated = validateWalletCapsInput(caps);
      if (!validated.valid || !validated.caps) {
        throw new ServiceRefusal("invalid_caps", 422, validated.errors.join("; "));
      }
      const approval = this.createApproval(wallet, {
        kind: "cap_change",
        job_id: null,
        milestone_id: null,
        accepted_terms_digest: null,
        amount: null,
        beneficiary_principal_id: null,
        required_approvals: 1,
        caps_change: validated.caps,
      });
      this.saveState();
      return {
        wallet_id: wallet.wallet_id,
        caps: wallet.caps,
        pending_change: approval,
        simulated: true,
      };
    });
  }

  async listApprovals(walletId?: string): Promise<ApprovalsResponse> {
    const wallet = this.getWallet(walletId);
    const approvals = Object.values(this.state.approvals)
      .filter((approval) => approval.wallet_id === wallet.wallet_id)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return {
      wallet_id: wallet.wallet_id,
      approvals,
      count: approvals.length,
      simulated: true,
    };
  }

  private applyApproval(approval: ApprovalRecordView): ApprovalDecisionResponse {
    if (approval.kind === "cap_change" && approval.caps_change) {
      const wallet = this.getWallet(approval.wallet_id);
      const nextCaps: WalletCaps = {
        ...wallet.caps,
        ...approval.caps_change,
        wallet_id: wallet.wallet_id,
        policy_revision: wallet.caps.policy_revision + 1,
        updated_at: this.now().toISOString(),
        simulated: true,
      };
      wallet.caps = nextCaps;
      return { approval, applied: true, caps: nextCaps, simulated: true };
    }
    if (approval.kind === "funding" && approval.job_id) {
      const order = this.getOrder(approval.job_id);
      const wallet = this.getWallet(approval.wallet_id);
      if (order.job_state !== "funding_pending") {
        return { approval, applied: false, job: this.responseFor(order), simulated: true };
      }
      let response = this.reserveFunds(order, wallet, {
        idempotencyKey: `approval-${approval.approval_id}`,
        actor: { principal_id: order.job.requester.principal_id },
      });
      if (response.operation_status === "refused") {
        order.job_state = "accepted";
        order.funds_state = "unfunded";
        this.bump(order);
        response = this.responseFor(order, {
          code: response.code,
          reason: response.reason,
        });
      } else if (response.operation_status === "failed") {
        order.job_state = "funding_failed";
        order.funds_state = "funding_failed";
        this.bump(order);
        response = this.responseFor(order, {
          code: response.code,
          reason: response.reason,
        });
      }
      return { approval, applied: true, job: response, simulated: true };
    }
    return { approval, applied: false, simulated: true };
  }

  async approve(
    approvalId: string,
    input: MutationContext,
  ): Promise<ApprovalDecisionResponse> {
    return this.idempotent(input, "approve", { approvalId }, () => {
      const approval = this.state.approvals[approvalId];
      if (!approval) {
        throw new ServiceRefusal("approval_not_found", 404, `approval ${approvalId} not found`);
      }
      if (approval.status !== "pending") {
        throw new ServiceRefusal(
          "approval_not_pending",
          409,
          `approval ${approvalId} is ${approval.status}`,
        );
      }
      if (Date.parse(approval.expires_at) <= this.now().getTime()) {
        approval.status = "expired";
        this.saveState();
        throw new ServiceRefusal("approval_expired", 409, "approval request has expired");
      }
      if (approval.beneficiary_principal_id === input.actor.principal_id) {
        throw new ServiceRefusal(
          "beneficiary_cannot_approve",
          403,
          "the beneficiary cannot approve its own payment",
        );
      }
      if (
        approval.approvals.some(
          (decision) => decision.approver_principal_id === input.actor.principal_id,
        )
      ) {
        throw new ServiceRefusal(
          "duplicate_approver",
          409,
          "this approver has already decided this request",
        );
      }
      approval.approvals.push({
        approver_principal_id: input.actor.principal_id,
        decision: "approve",
        decided_at: this.now().toISOString(),
      });
      if (approval.approvals.filter((item) => item.decision === "approve").length >= approval.required_approvals) {
        approval.status = "approved";
        const result = this.applyApproval(approval);
        this.saveState();
        return result;
      }
      this.saveState();
      return { approval, applied: false, simulated: true };
    });
  }

  async deny(
    approvalId: string,
    input: MutationContext,
  ): Promise<ApprovalDecisionResponse> {
    return this.idempotent(input, "deny", { approvalId }, () => {
      const approval = this.state.approvals[approvalId];
      if (!approval) {
        throw new ServiceRefusal("approval_not_found", 404, `approval ${approvalId} not found`);
      }
      if (approval.status !== "pending") {
        throw new ServiceRefusal(
          "approval_not_pending",
          409,
          `approval ${approvalId} is ${approval.status}`,
        );
      }
      approval.approvals.push({
        approver_principal_id: input.actor.principal_id,
        decision: "deny",
        decided_at: this.now().toISOString(),
      });
      approval.status = "denied";
      let job: JobServiceResponse | undefined;
      if (approval.kind === "funding" && approval.job_id) {
        const order = this.getOrder(approval.job_id);
        if (order.job_state === "funding_pending") {
          order.job_state = "accepted";
          order.funds_state = "unfunded";
          order.operation_status = "refused";
          order.operation_id = opId();
          this.bump(order);
        }
        job = this.responseFor(order);
      }
      this.saveState();
      return { approval, applied: false, ...(job ? { job } : {}), simulated: true };
    });
  }
}

export function createFileBackedMockService(
  statePath: string,
  options: Omit<InMemoryJobsServiceOptions, "statePath"> = {},
): InMemoryJobsService {
  return new InMemoryJobsService({ ...options, statePath });
}

export function syntheticWorkers(): readonly WorkerCandidate[] {
  return SYNTHETIC_WORKERS;
}
