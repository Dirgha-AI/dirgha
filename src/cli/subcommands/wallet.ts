/**
 * `dirgha wallet` — wallet balance, caps and approvals over the Abundance
 * service contract (or the local simulated adapter).
 *
 * Commands: balance, caps [--set caps.json], approvals [--approve ID|--deny ID].
 * Cap changes create an approval request and never apply silently; pending or
 * approval-required outcomes exit 3, not 0.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  backendNote,
  emitFailure,
  emitSuccess,
  flagBool,
  flagString,
  handleServiceError,
  mutationContext,
  parseCliArgs,
  readJsonInput,
  resolveService,
  type ParsedCliArgs,
  type ResolvedService,
} from "./jobs-cli-common.js";
import {
  DEFAULT_WALLET_ID,
  formatMinorUnits,
  validateWalletCapsInput,
  type ApprovalDecisionResponse,
  type WalletBalance,
  type WalletCapsResponse,
} from "../../jobs/index.js";

const HELP = `Usage: dirgha wallet <command> [options]

Commands:
  balance [--wallet <id>] [--json]
      Available, reserved, pending, currency, as-of and external state.
  caps [--wallet <id>] [--set <caps.json>] [--dry-run] [--json]
      Show caps and policy revisions; --set submits a cap change that
      requires approval and never inherits silently.
  approvals [--wallet <id>] [--approve <id>|--deny <id>] [--approver <principal>]
            [--dry-run] [--json]
      Approval queue; exact intent before a person signs. Declined and
      expired requests are retained.

Options:
  --wallet <id>           Wallet id (default wal_workshop_coop)
  --set <caps.json>       Proposed caps document (closed allowlist)
  --approve <id>          Approve a pending request
  --deny <id>             Deny a pending request
  --approver <principal>  Approver principal (or --actor / DIRGHA_ACTOR)
  --state <path>          Local simulated state file
  --service-url <url>     Abundance service base URL (or DIRGHA_ABUNDANCE_URL)
  --json                  One machine-readable JSON envelope line
  --dry-run               Validate and print the intended request; no mutation
  --help, -h              Show this help

Exit codes: 0 completed, 1 refused/failed, 2 usage error, 3 pending or
approval required (NEEDS_APPROVAL is not success).
`;

function parse(argv: string[]): ParsedCliArgs {
  return parseCliArgs(argv, {
    booleans: ["yes", "dry-run"],
    values: [
      "mock-state",
      "service-url",
      "actor",
      "idempotency-key",
      "wallet",
      "set",
      "approve",
      "deny",
      "approver",
    ],
  });
}

function humanBalance(balance: WalletBalance, resolved: ResolvedService): string {
  return [
    `wallet: ${balance.wallet_id} (${balance.currency})`,
    `available: ${formatMinorUnits(balance.available_minor, balance.currency)}`,
    `reserved: ${formatMinorUnits(balance.reserved_minor, balance.currency)}`,
    `pending: ${formatMinorUnits(balance.pending_minor, balance.currency)}`,
    `as_of: ${balance.as_of}  external_state=${balance.external_state}`,
    backendNote(resolved),
  ].join("\n");
}

function humanCaps(result: WalletCapsResponse, resolved: ResolvedService): string {
  const caps = result.caps;
  const lines = [
    `wallet: ${result.wallet_id}  policy_revision=${caps.policy_revision}`,
    `per_transaction_max: ${formatMinorUnits(caps.per_transaction_max_minor, caps.currency)} ${caps.currency}`,
    `daily_max: ${formatMinorUnits(caps.daily_max_minor, caps.currency)} ${caps.currency}`,
    `job_max: ${formatMinorUnits(caps.job_max_minor, caps.currency)} ${caps.currency}`,
    `approval_threshold: ${formatMinorUnits(caps.approval_threshold_minor, caps.currency)} ${caps.currency}  min_approvals=${caps.min_approvals}`,
    `jurisdictions: ${caps.allowed_jurisdictions.join(",") || "none"}`,
    `categories: ${caps.allowed_categories.join(",")}`,
  ];
  if (result.pending_change) {
    lines.push(
      `pending_change: ${result.pending_change.approval_id} status=${result.pending_change.status}`,
    );
  }
  lines.push(backendNote(resolved));
  return lines.join("\n");
}

function humanApprovalDecision(
  result: ApprovalDecisionResponse,
  resolved: ResolvedService,
): string {
  const lines = [
    `approval: ${result.approval.approval_id} kind=${result.approval.kind} status=${result.approval.status}`,
    `approvals: ${result.approval.approvals.length}/${result.approval.required_approvals}  applied=${result.applied}`,
  ];
  if (result.job) {
    lines.push(
      `job: ${result.job.job_id} job_state=${result.job.job_state} funds_state=${result.job.funds_state} operation_status=${result.job.operation_status}`,
    );
  }
  if (result.caps) {
    lines.push(`caps: policy_revision=${result.caps.policy_revision}`);
  }
  lines.push(backendNote(resolved));
  return lines.join("\n");
}

async function runBalance(parsed: ParsedCliArgs, resolved: ResolvedService): Promise<number> {
  const json = flagBool(parsed, "json");
  try {
    const balance = await resolved.service.getWalletBalance(flagString(parsed, "wallet"));
    emitSuccess(
      json,
      { ...balance, backend: resolved.backend },
      humanBalance(balance, resolved),
    );
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runCaps(
  parsed: ParsedCliArgs,
  ctx: SubcommandCtx,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const walletId = flagString(parsed, "wallet") ?? DEFAULT_WALLET_ID;
  const setPath = flagString(parsed, "set");
  if (!setPath) {
    try {
      const result = await resolved.service.getWalletCaps(walletId);
      emitSuccess(
        json,
        { ...result, backend: resolved.backend },
        humanCaps(result, resolved),
      );
      return 0;
    } catch (error) {
      return handleServiceError(error, json);
    }
  }
  let raw: unknown;
  try {
    raw = readJsonInput(setPath, ctx.cwd);
  } catch (error) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      `cannot read caps JSON: ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
  const validated = validateWalletCapsInput(raw);
  if (!validated.valid || !validated.caps) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      `invalid caps document: ${validated.errors.join("; ")}`,
      1,
    );
  }
  if (flagBool(parsed, "dry-run")) {
    emitSuccess(
      json,
      {
        dry_run: true,
        action: "set_caps",
        wallet_id: walletId,
        caps: validated.caps,
        simulated: resolved.simulated,
        backend: resolved.backend,
      },
      `Dry run: cap change for ${walletId} would require approval`,
    );
    return 0;
  }
  try {
    const result = await resolved.service.setWalletCaps(
      walletId,
      validated.caps,
      mutationContext(resolved),
    );
    const data = {
      ...result,
      status: "NEEDS_APPROVAL",
      approval_required: true,
      backend: resolved.backend,
    };
    emitSuccess(
      json,
      data,
      [
        humanCaps(result, resolved),
        `NEEDS_APPROVAL: cap change ${result.pending_change?.approval_id ?? "pending"} requires approval`,
      ].join("\n"),
    );
    return 3;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runApprovals(parsed: ParsedCliArgs, resolved: ResolvedService): Promise<number> {
  const json = flagBool(parsed, "json");
  const walletId = flagString(parsed, "wallet") ?? DEFAULT_WALLET_ID;
  const approveId = flagString(parsed, "approve");
  const denyId = flagString(parsed, "deny");
  if (approveId && denyId) {
    return emitFailure(json, "INVALID_ARGUMENT", "use either --approve or --deny, not both", 2);
  }
  if (!approveId && !denyId) {
    try {
      const result = await resolved.service.listApprovals(walletId);
      const human =
        result.approvals.length === 0
          ? `No approvals for ${walletId}.\n${backendNote(resolved)}`
          : [
              ...result.approvals.map(
                (approval) =>
                  `${approval.approval_id}  kind=${approval.kind} status=${approval.status} approvals=${approval.approvals.length}/${approval.required_approvals} job=${approval.job_id ?? "-"}`,
              ),
              backendNote(resolved),
            ].join("\n");
      emitSuccess(json, { ...result, backend: resolved.backend }, human);
      return 0;
    } catch (error) {
      return handleServiceError(error, json);
    }
  }
  const approverPrincipal =
    flagString(parsed, "approver") ??
    flagString(parsed, "actor") ??
    process.env.DIRGHA_ACTOR ??
    resolved.actor.principal_id;
  const actor = { principal_id: approverPrincipal };
  if (flagBool(parsed, "dry-run")) {
    emitSuccess(
      json,
      {
        dry_run: true,
        action: approveId ? "approve" : "deny",
        approval_id: approveId ?? denyId,
        approver_principal_id: approverPrincipal,
        simulated: resolved.simulated,
        backend: resolved.backend,
      },
      `Dry run: ${approveId ? "approve" : "deny"} ${approveId ?? denyId} as ${approverPrincipal}`,
    );
    return 0;
  }
  try {
    const result = approveId
      ? await resolved.service.approve(
          approveId,
          mutationContext(resolved, actor),
        )
      : await resolved.service.deny(denyId!, mutationContext(resolved, actor));
    emitSuccess(
      json,
      { ...result, backend: resolved.backend },
      humanApprovalDecision(result, resolved),
    );
    if (result.approval.status === "approved" && result.applied) return 0;
    if (result.approval.status === "pending") return 3;
    return 1;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

export const walletSubcommand: Subcommand = {
  name: "wallet",
  description: "Wallet balance, caps and approvals over the Abundance service contract",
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
      case "balance":
        return runBalance(parsed, resolved);
      case "caps":
        return runCaps(parsed, ctx, resolved);
      case "approvals":
        return runApprovals(parsed, resolved);
      default:
        return emitFailure(
          flagBool(parsed, "json"),
          "INVALID_ARGUMENT",
          `unknown wallet command: ${command}`,
          2,
        );
    }
  },
};
