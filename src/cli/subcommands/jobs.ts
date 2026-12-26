/**
 * `dirgha jobs` — canonical `dirgha.job.v1` work protocol CLI.
 *
 * Commands: post, list, show, bid, accept, fund, deliver, verify, pay,
 * dispute. Mutations require explicit `--yes` where they publish, accept,
 * fund, release or open a dispute; `--dry-run` validates and prints the
 * intended request without calling the service.
 *
 * Exit codes: 0 completed, 1 refused/failed, 2 usage error, 3 pending or
 * approval required (NEEDS_APPROVAL is not success).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  backendNote,
  emitFailure,
  emitSuccess,
  exitCodeForResponse,
  flagBool,
  flagList,
  flagString,
  handleServiceError,
  hashArtifact,
  loadOrCreateJobsSigningKey,
  mutationContext,
  parseCliArgs,
  readJsonInput,
  readTextOrFile,
  requireYes,
  resolveService,
  type ParsedCliArgs,
  type ResolvedService,
} from "./jobs-cli-common.js";
import {
  CURRENCIES,
  EXECUTION_RESULTS,
  JOB_EXECUTION_RECEIPT_SCHEMA,
  JOB_STATES,
  JOB_VERIFICATION_RECEIPT_SCHEMA,
  VERIFICATION_DECISIONS,
  buildJobExecutionReceipt,
  buildJobVerificationReceipt,
  formatMinorUnits,
  isMilestonePaid,
  jobReceiptDigest,
  jobTermsDigest,
  parsePriceToMinorUnits,
  prepareJobDraft,
  validateJobExecutionPayload,
  validateJobVerificationPayload,
  type Currency,
  type ExecutionResult,
  type JobServiceResponse,
  type JobState,
  type PartyType,
  type VerificationDecision,
} from "../../jobs/index.js";

const HELP = `Usage: dirgha jobs <command> [options]

Canonical dirgha.job.v1 work protocol: post, bid, accept, fund, deliver,
verify, pay and dispute. Wired to the Abundance service contract
(/api/v1/jobs) or a local simulated adapter when no service URL is set.

Commands:
  post <draft.json> [--publish] [--yes] [--dry-run] [--json]
      Validate canonical terms; print draft digest and preview warnings.
      No publication without --publish and --yes.
  list [--state <state>] [--public] [--role buying|selling] [--json]
      Role-scoped orders; --public selects the public discovery directory.
  show <job> [--receipts] [--json]
      Progress, funds, approvals, milestones and receipt status.
  bid <job> --price <amount> --currency <currency> [--terms <bid.json>]
      [--worker <principal>] [--party <type>] [--capability <cap>]...
      [--jurisdiction <code>]... [--deadline <iso>] [--valid-until <iso>]
      [--dry-run] [--json]
      Signed fixed-price bid; price is parsed exactly to minor units.
  accept <job> --bid <bid> [--yes] [--dry-run] [--json]
      Approve exact job/bid digests; returns accepted, funding_required.
  fund <job> [--yes] [--dry-run] [--json]
      Request escrow reservation; never bypasses required approvals.
  deliver <job> --milestone <ms> --artifact <path> [--result completed|partial|failed]
      [--authorized-tool <name>]... [--max-tokens <n>] [--max-cost-minor <n>]
      [--max-time-seconds <n>] [--started-at <iso>] [--dry-run] [--json]
      Hash the artifact, sign a job.execution receipt and submit delivery.
  verify <job> --milestone <ms> --decision accepted|rejected|changes_requested
      [--reason <text>]... [--evidence <ref>]... [--dry-run] [--json]
      Signed verifier result bound to the delivery receipt.
  pay <job> --milestone <ms> [--yes] [--dry-run] [--json]
      Authorized release alias. Prints paid only after the rail state.
  dispute <job> --milestone <ms> --reason <file|text> [--evidence <ref>]...
      [--dry-run] [--json]
      Scoped dispute; freezes only the affected milestone.

Options:
  --state <path>          Local simulated state file (default ~/.dirgha/jobs-mock.json)
  --service-url <url>     Abundance service base URL (or DIRGHA_ABUNDANCE_URL)
  --actor <principal>     Actor principal (or DIRGHA_ACTOR)
  --idempotency-key <k>   Idempotency key for the mutation
  --signing-key <path>    Ed25519 key for execution/verification receipts
  --json                  One machine-readable JSON envelope line
  --dry-run               Validate and print the intended request; no mutation
  --yes                   Explicit confirmation for publish/accept/fund/pay
  --help, -h              Show this help

Exit codes: 0 completed, 1 refused/failed, 2 usage error, 3 pending or
approval required (NEEDS_APPROVAL is not success).
`;

const VALUE_FLAGS = [
  "mock-state",
  "service-url",
  "actor",
  "idempotency-key",
  "signing-key",
  "state",
  "role",
  "price",
  "currency",
  "terms",
  "worker",
  "party",
  "deadline",
  "valid-until",
  "bid",
  "milestone",
  "artifact",
  "result",
  "max-tokens",
  "max-cost-minor",
  "max-time-seconds",
  "started-at",
  "decision",
] as const;
const MULTI_FLAGS = [
  "capability",
  "jurisdiction",
  "authorized-tool",
  "reason",
  "evidence",
] as const;
const BOOLEAN_FLAGS = ["publish", "yes", "public", "receipts", "dry-run"] as const;

function parse(argv: string[]): ParsedCliArgs {
  return parseCliArgs(argv, {
    booleans: BOOLEAN_FLAGS,
    values: VALUE_FLAGS,
    multi: MULTI_FLAGS,
  });
}

function usageFailure(parsed: ParsedCliArgs, message: string): number {
  return emitFailure(flagBool(parsed, "json"), "INVALID_ARGUMENT", message, 2);
}

function humanJob(response: JobServiceResponse, resolved: ResolvedService): string {
  const lines = [
    `job: ${response.job_id}  revision=${response.revision}`,
    `state: job=${response.job_state} funds=${response.funds_state} execution=${response.execution_state} external=${response.external_state}`,
    `operation: ${response.operation_id} status=${response.operation_status}`,
    `paid: ${response.paid === true}  payment_status=${response.payment_status ?? "unknown"}`,
    `next: ${response.next_allowed_actions.join(", ") || "none"}`,
  ];
  if (response.approval) {
    lines.push(
      `approval: ${response.approval.approval_id} status=${response.approval.status} required=${response.approval.required_approvals}`,
    );
  }
  if (response.bid) {
    lines.push(
      `bid: ${response.bid.bid_id} status=${response.bid.status} amount=${formatMinorUnits(response.bid.amount.amount_minor, response.bid.amount.currency)} ${response.bid.amount.currency}`,
    );
  }
  if (response.delivery) {
    lines.push(
      `delivery: ${response.delivery.delivery_id} artifact=${response.delivery.artifact_digest} receipt=${response.delivery.execution_receipt_digest}`,
    );
  }
  if (response.dispute) {
    lines.push(`dispute: ${response.dispute.dispute_id} status=${response.dispute.status}`);
  }
  lines.push(backendNote(resolved));
  return lines.join("\n");
}

async function runPost(
  parsed: ParsedCliArgs,
  ctx: SubcommandCtx,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const draftPath = parsed.positionals[1];
  if (!draftPath) return usageFailure(parsed, "jobs post requires <draft.json>");
  let raw: unknown;
  try {
    raw = readJsonInput(draftPath, ctx.cwd);
  } catch (error) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      `cannot read draft JSON: ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
  const prepared = prepareJobDraft(raw, { now: new Date() });
  if (!prepared.valid || !prepared.job) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      `invalid job document: ${prepared.errors.join("; ")}`,
      1,
    );
  }
  const job = prepared.job;
  const draftDigest = jobTermsDigest(job);
  const publish = flagBool(parsed, "publish");
  if (!publish || flagBool(parsed, "dry-run")) {
    const data = {
      job_id: job.job_id,
      draft_digest: draftDigest,
      valid: true,
      published: false,
      dry_run: flagBool(parsed, "dry-run"),
      warnings: prepared.warnings,
      simulated: resolved.simulated,
      backend: resolved.backend,
    };
    emitSuccess(
      json,
      data,
      [
        `job: ${job.job_id}`,
        `draft_digest: ${draftDigest}`,
        `warnings: ${prepared.warnings.join(", ") || "none"}`,
        "Draft only; pass --publish --yes to publish.",
        backendNote(resolved),
      ].join("\n"),
    );
    return 0;
  }
  const gate = requireYes(parsed, json, "publishing a job");
  if (gate !== null) return gate;
  try {
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: job.requester.principal_id };
    const created = await resolved.service.createJob({
      job,
      ...mutationContext(resolved, actor, undefined, "create"),
    });
    const published = await resolved.service.publishJob(
      created.job_id,
      mutationContext(resolved, actor, created.revision, "publish"),
    );
    const data = {
      ...published,
      draft_digest: draftDigest,
      warnings: prepared.warnings,
      published: true,
      backend: resolved.backend,
    };
    emitSuccess(json, data, humanJob(published, resolved));
    return exitCodeForResponse(published);
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runList(parsed: ParsedCliArgs, resolved: ResolvedService): Promise<number> {
  const json = flagBool(parsed, "json");
  const state = flagString(parsed, "state");
  if (state && !(JOB_STATES as readonly string[]).includes(state)) {
    return usageFailure(parsed, `unknown job state: ${state}`);
  }
  const role = flagString(parsed, "role");
  if (role && role !== "buying" && role !== "selling") {
    return usageFailure(parsed, "--role must be buying or selling");
  }
  try {
    const principal =
      flagString(parsed, "actor") ?? process.env.DIRGHA_ACTOR ?? resolved.actor.principal_id;
    const result = await resolved.service.listJobs({
      ...(state ? { state: state as JobState } : {}),
      ...(role ? { role: role as "buying" | "selling" } : {}),
      ...(flagBool(parsed, "public") ? { public: true } : {}),
      ...(role ? { principal_id: principal } : {}),
    });
    const data = { ...result, backend: resolved.backend };
    const human =
      result.jobs.length === 0
        ? `No jobs found.\n${backendNote(resolved)}`
        : [
            ...result.jobs.map(
              (job) =>
                `${job.job_id}  job=${job.job_state} funds=${job.funds_state} execution=${job.execution_state} paid=${job.paid === true}`,
            ),
            backendNote(resolved),
          ].join("\n");
    emitSuccess(json, data, human);
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runShow(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  if (!jobId) return usageFailure(parsed, "jobs show requires <job>");
  try {
    const response = await resolved.service.getJob(jobId);
    const data: Record<string, unknown> = { ...response, backend: resolved.backend };
    if (flagBool(parsed, "receipts")) {
      const receipts = await resolved.service.getReceipts(jobId);
      data.receipts = receipts.receipts;
    }
    emitSuccess(json, data, humanJob(response, resolved));
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runBid(
  parsed: ParsedCliArgs,
  ctx: SubcommandCtx,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  if (!jobId) return usageFailure(parsed, "jobs bid requires <job>");
  const priceText = flagString(parsed, "price");
  const currencyText = flagString(parsed, "currency");
  if (!priceText || !currencyText) {
    return usageFailure(parsed, "jobs bid requires --price <amount> --currency <currency>");
  }
  if (!(CURRENCIES as readonly string[]).includes(currencyText)) {
    return usageFailure(parsed, `unsupported currency: ${currencyText}`);
  }
  const currency = currencyText as Currency;
  const price = parsePriceToMinorUnits(priceText, currency);
  if (!price.ok) return usageFailure(parsed, price.error);
  let terms: Record<string, unknown> = {};
  const termsPath = flagString(parsed, "terms");
  if (termsPath) {
    try {
      const parsedTerms = readJsonInput(termsPath, ctx.cwd);
      if (typeof parsedTerms !== "object" || parsedTerms === null || Array.isArray(parsedTerms)) {
        return usageFailure(parsed, "--terms must contain a JSON object");
      }
      terms = parsedTerms as Record<string, unknown>;
    } catch (error) {
      return emitFailure(
        json,
        "INVALID_ARGUMENT",
        `cannot read --terms JSON: ${error instanceof Error ? error.message : String(error)}`,
        2,
      );
    }
  }
  try {
    const jobResponse = await resolved.service.getJob(jobId);
    const order = jobResponse.order;
    if (!order) return emitFailure(json, "INTERNAL", "service response has no order detail", 1);
    const workerPrincipal =
      flagString(parsed, "worker") ??
      (typeof terms.worker_principal_id === "string" ? terms.worker_principal_id : undefined) ??
      resolved.actor.principal_id;
    const partyType =
      flagString(parsed, "party") ??
      (typeof terms.party_type === "string" ? terms.party_type : undefined) ??
      "agent";
    const capabilities = flagList(parsed, "capability").length
      ? flagList(parsed, "capability")
      : Array.isArray(terms.capabilities)
        ? (terms.capabilities as string[])
        : [];
    const jurisdictions = flagList(parsed, "jurisdiction").length
      ? flagList(parsed, "jurisdiction")
      : Array.isArray(terms.jurisdictions)
        ? (terms.jurisdictions as string[])
        : [];
    const deliveryDeadline =
      flagString(parsed, "deadline") ??
      (typeof terms.delivery_deadline === "string" ? terms.delivery_deadline : undefined) ??
      order.job.fulfillment.delivery_deadline;
    const validityUntil =
      flagString(parsed, "valid-until") ??
      (typeof terms.validity_until === "string" ? terms.validity_until : undefined) ??
      order.job.expires_at;
    const credentials = Array.isArray(terms.credentials)
      ? (terms.credentials as Array<{ credential_id: string; issuer: string; expires_at: string }>)
      : [];
    const bidInput = {
      worker_principal_id: workerPrincipal,
      party_type: partyType as PartyType,
      capabilities,
      jurisdictions,
      amount: { amount_minor: price.amount_minor, currency },
      delivery_deadline: deliveryDeadline,
      validity_until: validityUntil,
      credentials,
      ...(typeof terms.signature === "string" ? { signature: terms.signature } : {}),
    };
    if (flagBool(parsed, "dry-run")) {
      emitSuccess(
        json,
        {
          dry_run: true,
          action: "bid",
          job_id: jobId,
          bid: bidInput,
          simulated: resolved.simulated,
          backend: resolved.backend,
        },
        `Dry run: bid ${formatMinorUnits(price.amount_minor, currency)} ${currency} on ${jobId}`,
      );
      return 0;
    }
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: workerPrincipal };
    const response = await resolved.service.submitBid(jobId, {
      ...bidInput,
      ...mutationContext(resolved, actor, jobResponse.revision),
    });
    emitSuccess(json, { ...response, backend: resolved.backend }, humanJob(response, resolved));
    return exitCodeForResponse(response);
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runAccept(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  const bidId = flagString(parsed, "bid");
  if (!jobId || !bidId) return usageFailure(parsed, "jobs accept requires <job> --bid <bid>");
  const gate = requireYes(parsed, json, "accepting a bid");
  if (gate !== null) return gate;
  try {
    const current = await resolved.service.getJob(jobId);
    const requester = current.order?.job.requester.principal_id;
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: requester ?? resolved.actor.principal_id };
    if (flagBool(parsed, "dry-run")) {
      emitSuccess(
        json,
        {
          dry_run: true,
          action: "accept",
          job_id: jobId,
          bid_id: bidId,
          expected_revision: current.revision,
          simulated: resolved.simulated,
          backend: resolved.backend,
        },
        `Dry run: accept bid ${bidId} on ${jobId}`,
      );
      return 0;
    }
    const response = await resolved.service.acceptBid(
      jobId,
      bidId,
      mutationContext(resolved, actor, current.revision),
    );
    emitSuccess(
      json,
      { ...response, accepted: true, funding_required: true, backend: resolved.backend },
      humanJob(response, resolved),
    );
    return exitCodeForResponse(response);
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runFund(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  if (!jobId) return usageFailure(parsed, "jobs fund requires <job>");
  const gate = requireYes(parsed, json, "funding a job");
  if (gate !== null) return gate;
  try {
    const current = await resolved.service.getJob(jobId);
    const requester = current.order?.job.requester.principal_id;
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: requester ?? resolved.actor.principal_id };
    if (flagBool(parsed, "dry-run")) {
      emitSuccess(
        json,
        {
          dry_run: true,
          action: "fund",
          job_id: jobId,
          expected_revision: current.revision,
          simulated: resolved.simulated,
          backend: resolved.backend,
        },
        `Dry run: fund ${jobId}`,
      );
      return 0;
    }
    const response = await resolved.service.fundJob(
      jobId,
      mutationContext(resolved, actor, current.revision),
    );
    emitSuccess(json, { ...response, backend: resolved.backend }, humanJob(response, resolved));
    return exitCodeForResponse(response);
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runDeliver(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  const milestoneId = flagString(parsed, "milestone");
  const artifactPath = flagString(parsed, "artifact");
  if (!jobId || !milestoneId || !artifactPath) {
    return usageFailure(parsed, "jobs deliver requires <job> --milestone <ms> --artifact <path>");
  }
  try {
    const current = await resolved.service.getJob(jobId);
    const order = current.order;
    if (!order) return emitFailure(json, "INTERNAL", "service response has no order detail", 1);
    if (!order.accepted_bid || !order.accepted_terms_digest) {
      return emitFailure(json, "CONFLICT", "job has no accepted bid; accept a bid first", 1);
    }
    const milestone = order.milestones.find((item) => item.milestone_id === milestoneId);
    if (!milestone) {
      return emitFailure(json, "NOT_FOUND", `milestone ${milestoneId} not found`, 1);
    }
    const artifact = hashArtifact(artifactPath);
    const resultText = flagString(parsed, "result") ?? "completed";
    if (!(EXECUTION_RESULTS as readonly string[]).includes(resultText)) {
      return usageFailure(parsed, `--result must be one of ${EXECUTION_RESULTS.join("|")}`);
    }
    const nowIso = new Date().toISOString();
    const startedAt = flagString(parsed, "started-at") ?? nowIso;
    const maxTokensText = flagString(parsed, "max-tokens") ?? "0";
    const maxTimeText = flagString(parsed, "max-time-seconds") ?? "3600";
    const maxTokens = Number(maxTokensText);
    const maxTime = Number(maxTimeText);
    if (!Number.isInteger(maxTokens) || maxTokens < 0) {
      return usageFailure(parsed, "--max-tokens must be a non-negative integer");
    }
    if (!Number.isInteger(maxTime) || maxTime < 1) {
      return usageFailure(parsed, "--max-time-seconds must be a positive integer");
    }
    const authorizedTools = flagList(parsed, "authorized-tool").length
      ? flagList(parsed, "authorized-tool")
      : ["artifact.hash"];
    const payload = {
      schema: JOB_EXECUTION_RECEIPT_SCHEMA,
      job_id: jobId,
      milestone_id: milestoneId,
      terms_digest: order.accepted_terms_digest,
      worker_principal_id: order.accepted_bid.worker_principal_id,
      worker_party_type: order.accepted_bid.party_type,
      authorized_tools: authorizedTools,
      limits: {
        max_tokens: maxTokens,
        max_cost_minor:
          flagString(parsed, "max-cost-minor") ?? milestone.amount.amount_minor,
        currency: milestone.amount.currency,
        max_time_seconds: maxTime,
      },
      artifact_digest: artifact.digest,
      artifact_bytes: artifact.bytes,
      artifact_files: artifact.files,
      result: resultText as ExecutionResult,
      started_at: startedAt,
      ended_at: nowIso,
    };
    const validated = validateJobExecutionPayload(payload);
    if (!validated.valid || !validated.payload) {
      return emitFailure(
        json,
        "INVALID_ARGUMENT",
        `invalid execution payload: ${validated.errors.join("; ")}`,
        1,
      );
    }
    if (flagBool(parsed, "dry-run")) {
      emitSuccess(
        json,
        {
          dry_run: true,
          action: "deliver",
          job_id: jobId,
          execution_payload: validated.payload,
          artifact,
          simulated: resolved.simulated,
          backend: resolved.backend,
        },
        `Dry run: deliver ${milestoneId} artifact=${artifact.digest} (${artifact.bytes} bytes, ${artifact.files} file(s))`,
      );
      return 0;
    }
    const key = loadOrCreateJobsSigningKey(parsed);
    const receipt = buildJobExecutionReceipt(validated.payload, {
      privateKey: key.privateKey,
      keyId: key.keyId,
      issuedAt: nowIso,
    });
    const receiptDigest = jobReceiptDigest(receipt);
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: order.accepted_bid.worker_principal_id };
    const response = await resolved.service.submitDelivery(jobId, {
      milestone_id: milestoneId,
      artifact_digest: artifact.digest,
      artifact_bytes: artifact.bytes,
      artifact_files: artifact.files,
      execution_receipt: receipt,
      execution_receipt_digest: receiptDigest,
      submitted_by: actor.principal_id,
      ...mutationContext(resolved, actor, current.revision),
    });
    const data = {
      ...response,
      execution_receipt: receipt,
      execution_receipt_digest: receiptDigest,
      artifact,
      backend: resolved.backend,
    };
    emitSuccess(
      json,
      data,
      [
        humanJob(response, resolved),
        `execution_receipt: ${receiptDigest}`,
        `artifact: ${artifact.digest} (${artifact.bytes} bytes, ${artifact.files} file(s))`,
      ].join("\n"),
    );
    return exitCodeForResponse(response);
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runVerify(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  const milestoneId = flagString(parsed, "milestone");
  const decisionText = flagString(parsed, "decision");
  if (!jobId || !milestoneId || !decisionText) {
    return usageFailure(
      parsed,
      "jobs verify requires <job> --milestone <ms> --decision accepted|rejected|changes_requested",
    );
  }
  if (!(VERIFICATION_DECISIONS as readonly string[]).includes(decisionText)) {
    return usageFailure(
      parsed,
      `--decision must be one of ${VERIFICATION_DECISIONS.join("|")}`,
    );
  }
  const decision = decisionText as VerificationDecision;
  try {
    const current = await resolved.service.getJob(jobId);
    const order = current.order;
    if (!order) return emitFailure(json, "INTERNAL", "service response has no order detail", 1);
    const milestone = order.milestones.find((item) => item.milestone_id === milestoneId);
    if (!milestone) {
      return emitFailure(json, "NOT_FOUND", `milestone ${milestoneId} not found`, 1);
    }
    if (!milestone.execution_receipt_digest) {
      return emitFailure(
        json,
        "CONFLICT",
        `milestone ${milestoneId} has no delivery to verify`,
        1,
      );
    }
    const authorizedVerifier =
      milestone.verification.verifier_principal_id ?? order.job.requester.principal_id;
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: authorizedVerifier };
    const reasons = flagList(parsed, "reason");
    const evidenceRefs = flagList(parsed, "evidence");
    const nowIso = new Date().toISOString();
    const payload = {
      schema: JOB_VERIFICATION_RECEIPT_SCHEMA,
      job_id: jobId,
      milestone_id: milestoneId,
      terms_digest: order.accepted_terms_digest ?? order.terms_digest,
      execution_receipt_digest: milestone.execution_receipt_digest,
      decision,
      verifier_principal_id: actor.principal_id,
      reasons,
      evidence_refs: evidenceRefs,
      verified_at: nowIso,
    };
    const validated = validateJobVerificationPayload(payload);
    if (!validated.valid || !validated.payload) {
      return emitFailure(
        json,
        "INVALID_ARGUMENT",
        `invalid verification payload: ${validated.errors.join("; ")}`,
        1,
      );
    }
    if (flagBool(parsed, "dry-run")) {
      emitSuccess(
        json,
        {
          dry_run: true,
          action: "verify",
          job_id: jobId,
          verification_payload: validated.payload,
          simulated: resolved.simulated,
          backend: resolved.backend,
        },
        `Dry run: verify ${milestoneId} decision=${decision}`,
      );
      return 0;
    }
    const key = loadOrCreateJobsSigningKey(parsed);
    const receipt = buildJobVerificationReceipt(validated.payload, {
      privateKey: key.privateKey,
      keyId: key.keyId,
      issuedAt: nowIso,
    });
    const receiptDigest = jobReceiptDigest(receipt);
    const response = await resolved.service.verifyMilestone(jobId, milestoneId, {
      decision,
      verifier_principal_id: actor.principal_id,
      reasons,
      evidence_refs: evidenceRefs,
      verification_receipt: receipt,
      ...mutationContext(resolved, actor, current.revision),
    });
    const data = {
      ...response,
      verification_receipt: receipt,
      verification_receipt_digest: receiptDigest,
      backend: resolved.backend,
    };
    emitSuccess(
      json,
      data,
      [humanJob(response, resolved), `verification_receipt: ${receiptDigest}`].join("\n"),
    );
    return exitCodeForResponse(response);
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runPay(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  const milestoneId = flagString(parsed, "milestone");
  if (!jobId || !milestoneId) {
    return usageFailure(parsed, "jobs pay requires <job> --milestone <ms>");
  }
  const gate = requireYes(parsed, json, "releasing payment");
  if (gate !== null) return gate;
  try {
    const current = await resolved.service.getJob(jobId);
    const requester = current.order?.job.requester.principal_id;
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: requester ?? resolved.actor.principal_id };
    if (flagBool(parsed, "dry-run")) {
      emitSuccess(
        json,
        {
          dry_run: true,
          action: "pay",
          job_id: jobId,
          milestone_id: milestoneId,
          expected_revision: current.revision,
          simulated: resolved.simulated,
          backend: resolved.backend,
        },
        `Dry run: release milestone ${milestoneId} on ${jobId}`,
      );
      return 0;
    }
    const response = await resolved.service.releaseMilestone(
      jobId,
      milestoneId,
      mutationContext(resolved, actor, current.revision),
    );
    const milestone = response.order?.milestones.find(
      (item) => item.milestone_id === milestoneId,
    );
    const milestonePaid = milestone ? isMilestonePaid(milestone) : false;
    const data = {
      ...response,
      paid: response.paid === true,
      milestone_paid: milestonePaid,
      payment_status: response.payment_status ?? "unknown",
      payment_receipt: response.payment_receipt ?? milestone?.payment_receipt ?? null,
      backend: resolved.backend,
    };
    emitSuccess(
      json,
      data,
      [
        humanJob(response, resolved),
        `milestone_paid: ${milestonePaid}`,
        `payment_receipt: ${data.payment_receipt?.receipt_id ?? "none"}`,
      ].join("\n"),
    );
    if (response.operation_status === "pending") return 3;
    if (response.operation_status === "failed" || response.operation_status === "refused") {
      return 1;
    }
    return milestonePaid ? 0 : 1;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runDispute(
  parsed: ParsedCliArgs,
  ctx: SubcommandCtx,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  const milestoneId = flagString(parsed, "milestone");
  const reasonParts = flagList(parsed, "reason");
  if (!jobId || !milestoneId || reasonParts.length === 0) {
    return usageFailure(parsed, "jobs dispute requires <job> --milestone <ms> --reason <file|text>");
  }
  const reason = readTextOrFile(reasonParts.join(" "), ctx.cwd);
  const evidenceRefs = flagList(parsed, "evidence");
  try {
    const current = await resolved.service.getJob(jobId);
    const requester = current.order?.job.requester.principal_id;
    const actor = resolved.explicitActor
      ? resolved.actor
      : { principal_id: requester ?? resolved.actor.principal_id };
    if (flagBool(parsed, "dry-run")) {
      emitSuccess(
        json,
        {
          dry_run: true,
          action: "dispute",
          job_id: jobId,
          milestone_id: milestoneId,
          opened_by: actor.principal_id,
          reason,
          evidence_refs: evidenceRefs,
          simulated: resolved.simulated,
          backend: resolved.backend,
        },
        `Dry run: dispute milestone ${milestoneId} on ${jobId}`,
      );
      return 0;
    }
    const response = await resolved.service.disputeMilestone(jobId, milestoneId, {
      opened_by: actor.principal_id,
      reason,
      evidence_refs: evidenceRefs,
      ...mutationContext(resolved, actor, current.revision),
    });
    emitSuccess(json, { ...response, backend: resolved.backend }, humanJob(response, resolved));
    return exitCodeForResponse(response);
  } catch (error) {
    return handleServiceError(error, json);
  }
}

export const jobsSubcommand: Subcommand = {
  name: "jobs",
  description: "Canonical dirgha.job.v1 work protocol: post, bid, accept, fund, deliver, verify, pay, dispute",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parse(argv);
    if (parsed.errors.length > 0) {
      stderr.write(`${parsed.errors.join("; ")}\n`);
      return 2;
    }
    const command = parsed.positionals[0];
    if (!command || command === "help" || flagBool(parsed, "help")) {
      stdout.write(HELP);
      return 0;
    }
    const resolved = resolveService(parsed);
    switch (command) {
      case "post":
        return runPost(parsed, ctx, resolved);
      case "list":
        return runList(parsed, resolved);
      case "show":
        return runShow(parsed, resolved);
      case "bid":
        return runBid(parsed, ctx, resolved);
      case "accept":
        return runAccept(parsed, resolved);
      case "fund":
        return runFund(parsed, resolved);
      case "deliver":
        return runDeliver(parsed, resolved);
      case "verify":
        return runVerify(parsed, resolved);
      case "pay":
        return runPay(parsed, resolved);
      case "dispute":
        return runDispute(parsed, ctx, resolved);
      default:
        return emitFailure(
          flagBool(parsed, "json"),
          "INVALID_ARGUMENT",
          `unknown jobs command: ${command}`,
          2,
        );
    }
  },
};

