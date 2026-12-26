/** Shared marketplace test fixtures. Test-only; never imported by the app. */

import type {
  MarketplaceClient,
  MarketplaceDisputes,
  MarketplaceFreshness,
  MarketplaceJobDetail,
  MarketplaceJobDetailResult,
  MarketplaceJobList,
  MarketplaceJobSummary,
  MarketplacePermissions,
  MarketplaceReceipts,
  MarketplaceReputation,
  MarketplaceStatus,
  MarketplaceWallet,
  MarketplaceWorkers,
} from "../marketplaceClient";

export function makeFreshness(
  overrides: Partial<MarketplaceFreshness> = {},
): MarketplaceFreshness {
  return {
    asOf: "2026-12-26T10:00:00Z",
    source: "live",
    reconciliation: "reconciled",
    ...overrides,
  };
}

export function makePermissions(
  overrides: Partial<MarketplacePermissions> = {},
): MarketplacePermissions {
  return {
    role: "requester",
    canFund: false,
    canRelease: false,
    canVerify: false,
    canDispute: false,
    canApprove: false,
    canPublish: false,
    canInvite: false,
    canExport: true,
    canAppeal: false,
    ...overrides,
  };
}

export function makeStatus(overrides: Partial<MarketplaceStatus> = {}): MarketplaceStatus {
  return {
    configured: true,
    baseUrl: "https://abundance.example",
    reachable: true,
    simulation: false,
    checkedAt: "2026-12-26T10:00:00Z",
    serviceVersion: "1.0.0",
    message: null,
    ...overrides,
  };
}

export function makeJobSummary(
  overrides: Partial<MarketplaceJobSummary> = {},
): MarketplaceJobSummary {
  return {
    jobId: "job_1",
    title: "Label 500 images",
    revision: 2,
    visibility: "private",
    jobState: "active",
    fundsState: "funded",
    executionState: "in_progress",
    amount: { amountMinor: "100000", currency: "usd_cents" },
    requester: {
      principalId: "principal_a",
      displayName: "Acme",
      partyType: "organization",
      walletId: "wal_1",
      responsiblePrincipal: "Salik Shah",
    },
    worker: {
      principalId: "principal_b",
      displayName: "Guild",
      partyType: "guild",
      walletId: null,
      responsiblePrincipal: null,
    },
    nextAction: "review",
    pendingOperation: false,
    capabilities: ["image-labeling"],
    region: "NL",
    deadline: "2027-01-04T10:00:00Z",
    createdAt: "2026-12-26T09:00:00Z",
    updatedAt: "2026-12-26T09:30:00Z",
    ...overrides,
  };
}

export function makeJobDetail(
  overrides: Partial<MarketplaceJobDetail> = {},
): MarketplaceJobDetail {
  return {
    job: makeJobSummary(),
    termsDigest: "sha256:terms",
    terms: { maxPrice: { amountMinor: "100000", currency: "usd_cents" } },
    milestones: [
      {
        milestoneId: "ms_1",
        title: "Draft delivery",
        amount: { amountMinor: "70000", currency: "usd_cents" },
        verificationMethod: "requester",
        state: "submitted",
        deadline: "2027-01-03T10:00:00Z",
        reviewDeadline: "2027-01-05T10:00:00Z",
        deliveryDigest: "sha256:delivery",
      },
    ],
    bids: [
      {
        bidId: "bid_1",
        worker: {
          principalId: "principal_b",
          displayName: "Guild",
          partyType: "guild",
          walletId: null,
          responsiblePrincipal: null,
        },
        amount: { amountMinor: "95000", currency: "usd_cents" },
        schedule: "5 days",
        milestoneTerms: "Half on draft, half on final",
        credentials: ["signed-capability-1"],
        validityUntil: "2027-01-01T10:00:00Z",
        status: "submitted",
        termsDigest: "sha256:bid",
      },
    ],
    activity: [
      {
        eventId: "ev_1",
        at: "2026-12-26T09:00:00Z",
        actor: "principal_a",
        action: "job.created",
        summary: "Draft created",
        receiptRef: null,
      },
    ],
    evidence: [
      {
        deliveryId: "del_1",
        milestoneId: "ms_1",
        submittedAt: "2026-12-26T09:45:00Z",
        evidenceRefs: ["sha256:report"],
        executionReceiptRef: "rcpt_exec_1",
        attestationRefs: [],
        digest: "sha256:delivery",
        status: "submitted",
      },
    ],
    payments: [
      {
        paymentId: "pay_1",
        milestoneId: "ms_1",
        kind: "reservation",
        amount: { amountMinor: "70000", currency: "usd_cents" },
        status: "settled",
        railState: "simulated",
        receiptRef: "rcpt_pay_1",
        at: "2026-12-26T09:10:00Z",
      },
    ],
    dispute: null,
    nextAllowedActions: ["verify", "release", "dispute", "accept-bid"],
    acceptedTermsDigest: "sha256:accepted",
    ...overrides,
  };
}

export function makeJobList(overrides: Partial<MarketplaceJobList> = {}): MarketplaceJobList {
  return {
    items: [makeJobSummary()],
    nextCursor: null,
    total: 1,
    freshness: makeFreshness(),
    permissions: makePermissions({ canVerify: true, canRelease: true, canDispute: true }),
    ...overrides,
  };
}

export function makeJobDetailResult(
  overrides: Partial<MarketplaceJobDetailResult> = {},
): MarketplaceJobDetailResult {
  return {
    job: makeJobDetail(),
    freshness: makeFreshness(),
    permissions: makePermissions({
      canVerify: true,
      canRelease: true,
      canDispute: true,
      canPublish: true,
    }),
    ...overrides,
  };
}

export function makeWallet(overrides: Partial<MarketplaceWallet> = {}): MarketplaceWallet {
  return {
    walletId: "wal_1",
    owner: {
      principalId: "principal_a",
      displayName: "Workshop cooperative",
      partyType: "guild",
      walletId: "wal_1",
      responsiblePrincipal: "Salik Shah",
    },
    organization: "Workshop cooperative",
    balances: [
      {
        currency: "usd_cents",
        availableMinor: "175000",
        reservedMinor: "35000",
        pendingMinor: "0",
      },
    ],
    caps: [
      {
        capId: "cap_1",
        scope: "per-job",
        limitMinor: "50000",
        remainingMinor: "15000",
        currency: "usd_cents",
        allowedWorkerCategories: ["annotation"],
        allowedJurisdictions: ["NL"],
        validFrom: "2026-12-01T00:00:00Z",
        validUntil: "2027-06-01T00:00:00Z",
        minimumApprovals: 2,
        mandateDigest: "sha256:mandate",
        policyRevision: "rev_3",
      },
    ],
    approvals: [
      {
        approvalId: "ap_1",
        revision: 2,
        jobId: "job_1",
        jobTitle: "Production order",
        milestoneId: "ms_1",
        milestoneTitle: "Draft",
        amount: { amountMinor: "25000", currency: "usd_cents" },
        requester: "principal_a",
        beneficiary: "principal_b",
        acceptedTermsDigest: "sha256:accepted",
        remainingCapMinor: "15000",
        requiredRole: "treasurer",
        signatures: [
          { role: "treasurer", principalId: "principal_c", state: "pending", at: null },
        ],
        expiresAt: "2027-01-01T00:00:00Z",
        state: "pending",
      },
    ],
    activity: [
      {
        activityId: "act_1",
        at: "2026-12-26T09:10:00Z",
        kind: "reservation",
        amount: { amountMinor: "35000", currency: "usd_cents" },
        jobId: "job_1",
        description: "Reserved for job_1",
        status: "settled",
      },
    ],
    linkedJobs: [makeJobSummary()],
    railStatus: { state: "simulated", label: "Simulated rail", checkedAt: "2026-12-26T10:00:00Z" },
    simulation: true,
    freshness: makeFreshness(),
    permissions: makePermissions({ canFund: true, canApprove: true }),
    ...overrides,
  };
}

export function makeWorkers(overrides: Partial<MarketplaceWorkers> = {}): MarketplaceWorkers {
  return {
    workers: [
      {
        workerId: "w_1",
        principal: {
          principalId: "p_1",
          displayName: "Bot",
          partyType: "agent",
          walletId: null,
          responsiblePrincipal: "Salik Shah",
        },
        displayName: "Bot",
        capabilities: [
          {
            capabilityId: "cap_1",
            label: "OCR",
            issuer: "Dirgha",
            issuedAt: "2026-12-01T00:00:00Z",
            expiresAt: "2027-06-01T00:00:00Z",
            status: "signed",
          },
        ],
        categories: ["annotation"],
        price: { amountMinor: "2500", currency: "usd_cents", basis: "hour" },
        availability: "available",
        region: "NL",
        reputation: {
          completed: 4,
          cancelled: 1,
          disputed: 0,
          samplePeriod: "2026-Q4",
          publicBadges: ["verified-issuer"],
        },
        contactRoute: "mailto:bot@example.invalid",
        freshness: "2026-12-26T09:55:00Z",
      },
    ],
    openRequests: [
      {
        jobId: "job_pub",
        title: "Open task",
        summary: "Do work",
        budget: { amountMinor: "9000", currency: "usd_cents" },
        deadline: "2027-01-10T00:00:00Z",
        region: "NL",
        capabilities: ["ocr"],
        visibility: "public",
        publishedAt: "2026-12-26T08:00:00Z",
      },
    ],
    nextCursor: null,
    freshness: makeFreshness(),
    permissions: makePermissions({ canInvite: true }),
    ...overrides,
  };
}

export function makeReceipts(overrides: Partial<MarketplaceReceipts> = {}): MarketplaceReceipts {
  return {
    receipts: [
      {
        receiptId: "rcpt_1",
        kind: "rail-settlement",
        jobId: "job_1",
        milestoneId: "ms_1",
        workerId: "principal_b",
        issuedAt: "2026-12-26T09:50:00Z",
        status: "verified",
        signer: {
          keyId: "key_1",
          issuer: "Dirgha",
          expiresAt: "2027-01-01T00:00:00Z",
        },
        digest: "sha256:receipt",
        externalState: "settled",
        summary: "Released milestone 1",
        bundle: { receiptId: "rcpt_1", kind: "rail-settlement" },
      },
    ],
    nextCursor: null,
    freshness: makeFreshness(),
    permissions: makePermissions(),
    ...overrides,
  };
}

export function makeDisputes(overrides: Partial<MarketplaceDisputes> = {}): MarketplaceDisputes {
  return {
    disputes: [
      {
        disputeId: "dsp_1",
        jobId: "job_1",
        jobTitle: "Audit",
        milestoneId: "ms_1",
        milestoneTitle: "Draft",
        amount: { amountMinor: "3000", currency: "usd_cents" },
        status: "evidence",
        openedAt: "2026-12-26T09:00:00Z",
        responseDeadline: "2026-12-28T09:00:00Z",
        resolutionDeadline: "2027-01-02T09:00:00Z",
        parties: [
          {
            principalId: "p1",
            displayName: "Acme",
            partyType: "organization",
            walletId: null,
            responsiblePrincipal: null,
          },
          {
            principalId: "p2",
            displayName: "Guild",
            partyType: "guild",
            walletId: null,
            responsiblePrincipal: null,
          },
        ],
        resolver: { principalId: "p9", displayName: "Neutral", kind: "arbiter" },
        claims: [{ claimId: "c1", by: "p1", summary: "Incomplete", submittedAt: "2026-12-26T09:00:00Z" }],
        counterclaims: [{ claimId: "c2", by: "p2", summary: "Delivered", submittedAt: "2026-12-26T09:30:00Z" }],
        evidenceGrants: [
          {
            grantId: "g1",
            to: "p9",
            scope: "milestone:ms_1",
            grantedAt: "2026-12-26T09:05:00Z",
            expiresAt: null,
          },
        ],
        proposedAllocation: [
          { beneficiary: "p2", amount: { amountMinor: "2000", currency: "usd_cents" } },
          { beneficiary: "p1", amount: { amountMinor: "1000", currency: "usd_cents" } },
        ],
        approvals: [{ role: "requester", principalId: "p1", state: "pending", at: null }],
        resolutionOperation: {
          operationId: "op_1",
          status: "pending",
          externalState: "pending",
        },
        activity: [
          {
            eventId: "ev_1",
            at: "2026-12-26T09:00:00Z",
            actor: "p1",
            action: "dispute.opened",
            summary: "Dispute opened",
            receiptRef: null,
          },
        ],
      },
    ],
    nextCursor: null,
    freshness: makeFreshness(),
    permissions: makePermissions({ canApprove: true }),
    ...overrides,
  };
}

export function makeReputation(
  overrides: Partial<MarketplaceReputation> = {},
): MarketplaceReputation {
  return {
    profiles: [
      {
        principalId: "p1",
        displayName: "Guild",
        partyType: "guild",
        visibility: "public-badges",
        capabilities: [
          {
            capabilityId: "cap_1",
            label: "Annotation",
            completed: 12,
            cancelled: 1,
            disputed: 1,
            samplePeriodStart: "2026-01-01T00:00:00Z",
            samplePeriodEnd: "2026-12-01T00:00:00Z",
            evidenceRefs: ["rcpt_1"],
            issuer: "Dirgha",
          },
        ],
        publicBadges: ["12-completed"],
        appealRoute: "mailto:appeals@example.invalid",
        correctionRoute: null,
        updatedAt: "2026-12-26T09:00:00Z",
      },
    ],
    freshness: makeFreshness(),
    permissions: makePermissions({ canAppeal: true }),
    ...overrides,
  };
}

export function makeFakeClient(overrides: Partial<MarketplaceClient> = {}): MarketplaceClient {
  return {
    status: async () => makeStatus(),
    wallet: async () => makeWallet(),
    jobs: async () => makeJobList(),
    job: async () => makeJobDetailResult(),
    workers: async () => makeWorkers(),
    receipts: async () => makeReceipts(),
    disputes: async () => makeDisputes(),
    reputation: async () => makeReputation(),
    command: async () => ({
      jobId: "job_1",
      revision: 3,
      jobState: "review",
      fundsState: "funded",
      executionState: "verified",
      operationId: "op_1",
      operationStatus: "succeeded",
      externalState: null,
      receiptRefs: ["rcpt_1"],
      nextAllowedActions: ["release"],
      message: null,
    }),
    ...overrides,
  };
}
