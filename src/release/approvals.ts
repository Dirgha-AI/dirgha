/**
 * Approval-gated release actions and command allowlist for AV12.
 *
 * Every consequential release action (tag, push, publish, deploy) requires a
 * digest-bound approval record. Verification reuses the existing S2 action
 * digest contract (`computeActionHash` / `verifyS2ApprovalToken` from
 * `src/safety/lokahi-conformance.ts`) and the hash-chained audit log
 * (`src/safety/audit-log.ts`). Execution is dry-run only: this module never
 * runs `git tag`, `git push`, publish or deploy commands.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AuditLog } from "../safety/audit-log.js";
import {
  computeActionHash,
  verifyS2ApprovalToken,
  type S2ApprovalTicket,
} from "../safety/lokahi-conformance.js";
import {
  RELEASE_ACTIONS,
  RELEASE_APPROVAL_SCHEMA,
  RELEASE_APPROVAL_STORE_SCHEMA,
  type ReleaseAction,
  type ReleaseAllowlistDecision,
  type ReleaseApprovalExpectation,
  type ReleaseApprovalRecord,
  type ReleaseApprovalStoreDocument,
  type ReleaseApprovalVerification,
  type ReleasePlan,
  type ReleaseStepExecutionResult,
} from "./types.js";

const DEFAULT_APPROVAL_TTL_SECONDS = 900;
const MAX_APPROVAL_TTL_SECONDS = 3600;
const CLOCK_SKEW_MS = 5_000;

export class ReleaseApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseApprovalError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isReleaseAction(value: unknown): value is ReleaseAction {
  return typeof value === "string" && (RELEASE_ACTIONS as readonly string[]).includes(value);
}

export function releaseActionToolName(action: ReleaseAction): string {
  return `release.${action}`;
}

export function releaseActionInput(expectation: ReleaseApprovalExpectation): Record<string, unknown> {
  return {
    repoPath: resolve(expectation.repoPath),
    action: expectation.action,
    target: expectation.target,
    version: expectation.version,
  };
}

export function releaseActionDigest(expectation: ReleaseApprovalExpectation): string {
  return computeActionHash(releaseActionToolName(expectation.action), releaseActionInput(expectation));
}

export interface CreateReleaseApprovalInput {
  readonly action: ReleaseAction;
  readonly target: string;
  readonly version: string;
  readonly repoPath: string;
  readonly approvedBy: string;
  readonly ttlSeconds?: number;
  readonly note?: string;
  readonly now?: Date;
  readonly id?: string;
  readonly ticket?: S2ApprovalTicket;
}

export function createReleaseApprovalRecord(input: CreateReleaseApprovalInput): ReleaseApprovalRecord {
  if (!isReleaseAction(input.action)) {
    throw new ReleaseApprovalError(`Unsupported release action: ${String(input.action)}`);
  }
  if (!isNonEmptyString(input.target)) throw new ReleaseApprovalError("target must be a non-empty string");
  if (!isNonEmptyString(input.version)) throw new ReleaseApprovalError("version must be a non-empty string");
  if (!isNonEmptyString(input.approvedBy)) throw new ReleaseApprovalError("approvedBy must be a non-empty string");
  if (!isNonEmptyString(input.repoPath)) throw new ReleaseApprovalError("repoPath must be a non-empty string");
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > MAX_APPROVAL_TTL_SECONDS
  ) {
    throw new ReleaseApprovalError(
      `ttlSeconds must be an integer between 1 and ${MAX_APPROVAL_TTL_SECONDS}`,
    );
  }
  const now = input.now ?? new Date();
  const repoPath = resolve(input.repoPath);
  const expectation: ReleaseApprovalExpectation = {
    action: input.action,
    target: input.target,
    version: input.version,
    repoPath,
  };
  return {
    schema: RELEASE_APPROVAL_SCHEMA,
    id: input.id ?? `rel_${randomBytes(8).toString("hex")}`,
    action: input.action,
    target: input.target,
    version: input.version,
    repoPath,
    actionDigest: releaseActionDigest(expectation),
    approvedBy: input.approvedBy,
    approvedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.ticket !== undefined ? { ticket: input.ticket } : {}),
  };
}

export interface ReleaseApprovalVerifyOptions {
  readonly now?: Date;
  readonly trustedApproverPublicKeysPem?: readonly string[];
  readonly usedNonces?: Set<string>;
}

/** Fail-closed verification of one approval record against an exact action. */
export function verifyReleaseApproval(
  record: unknown,
  expected: ReleaseApprovalExpectation,
  options: ReleaseApprovalVerifyOptions = {},
): ReleaseApprovalVerification {
  if (!isRecord(record)) return { approved: false, reason: "approval_missing" };
  if (record.schema !== RELEASE_APPROVAL_SCHEMA) {
    return { approved: false, reason: "approval_malformed" };
  }
  if (!isReleaseAction(record.action)) return { approved: false, reason: "approval_malformed" };
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.target) ||
    !isNonEmptyString(record.version) ||
    !isNonEmptyString(record.repoPath) ||
    !isNonEmptyString(record.actionDigest) ||
    !isNonEmptyString(record.approvedBy) ||
    !isNonEmptyString(record.approvedAt) ||
    !isNonEmptyString(record.expiresAt)
  ) {
    return { approved: false, reason: "approval_malformed" };
  }
  if (
    record.action !== expected.action ||
    record.target !== expected.target ||
    record.version !== expected.version ||
    resolve(record.repoPath) !== resolve(expected.repoPath)
  ) {
    return { approved: false, reason: "approval_target_mismatch" };
  }
  const expectedDigest = releaseActionDigest(expected);
  if (record.actionDigest !== expectedDigest) {
    return { approved: false, reason: "approval_digest_mismatch" };
  }
  const now = options.now ?? new Date();
  const issuedMs = Date.parse(record.approvedAt);
  const expiresMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    return { approved: false, reason: "approval_malformed" };
  }
  if (issuedMs > now.getTime() + CLOCK_SKEW_MS) {
    return { approved: false, reason: "approval_future_timestamp" };
  }
  if (expiresMs <= now.getTime()) {
    return { approved: false, reason: "approval_expired_silence_refusal" };
  }
  if (record.ticket !== undefined) {
    const trusted = options.trustedApproverPublicKeysPem ?? [];
    if (trusted.length === 0) {
      return { approved: false, reason: "no_trusted_approvers_configured" };
    }
    const ticket = record.ticket as S2ApprovalTicket;
    if (!isRecord(ticket) || ticket.approverId !== record.approvedBy) {
      return { approved: false, reason: "approval_approver_mismatch" };
    }
    const verified = verifyS2ApprovalToken(ticket, {
      tool: releaseActionToolName(expected.action),
      input: releaseActionInput(expected),
      trustedApproverPublicKeysPem: [...trusted],
      ...(options.usedNonces ? { usedNonces: options.usedNonces } : {}),
      now,
    });
    if (!verified.approved) {
      return { approved: false, reason: verified.reason ?? "approval_ticket_invalid" };
    }
  }
  return {
    approved: true,
    reason: "approved",
    approvalId: record.id,
    approver: record.approvedBy,
  };
}

export function releaseApprovalStorePath(repoPath: string): string {
  return join(resolve(repoPath), ".dirgha", "release-approvals.json");
}

function parseApprovalRecord(value: unknown): ReleaseApprovalRecord | null {
  if (!isRecord(value) || value.schema !== RELEASE_APPROVAL_SCHEMA) return null;
  if (
    !isNonEmptyString(value.id) ||
    !isReleaseAction(value.action) ||
    !isNonEmptyString(value.target) ||
    !isNonEmptyString(value.version) ||
    !isNonEmptyString(value.repoPath) ||
    !isNonEmptyString(value.actionDigest) ||
    !isNonEmptyString(value.approvedBy) ||
    !isNonEmptyString(value.approvedAt) ||
    !isNonEmptyString(value.expiresAt)
  ) {
    return null;
  }
  return value as unknown as ReleaseApprovalRecord;
}

/** Read approval records from a store document or a single-record file. */
export async function loadReleaseApprovalsFromFile(filePath: string): Promise<ReleaseApprovalRecord[]> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ReleaseApprovalError(
      `Unable to read approval file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new ReleaseApprovalError(`Invalid JSON in approval file ${filePath}`);
  }
  if (isRecord(parsed) && parsed.schema === RELEASE_APPROVAL_SCHEMA) {
    const record = parseApprovalRecord(parsed);
    if (!record) throw new ReleaseApprovalError(`Malformed approval record in ${filePath}`);
    return [record];
  }
  if (
    isRecord(parsed) &&
    parsed.schema === RELEASE_APPROVAL_STORE_SCHEMA &&
    Array.isArray(parsed.approvals)
  ) {
    const records: ReleaseApprovalRecord[] = [];
    for (const entry of parsed.approvals) {
      const record = parseApprovalRecord(entry);
      if (!record) throw new ReleaseApprovalError(`Malformed approval record in ${filePath}`);
      records.push(record);
    }
    return records;
  }
  throw new ReleaseApprovalError(`Unrecognized approval document in ${filePath}`);
}

export async function readReleaseApprovals(repoPath: string): Promise<ReleaseApprovalRecord[]> {
  return loadReleaseApprovalsFromFile(releaseApprovalStorePath(repoPath));
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
}

export async function writeReleaseApprovals(
  repoPath: string,
  approvals: readonly ReleaseApprovalRecord[],
  filePath: string = releaseApprovalStorePath(repoPath),
): Promise<void> {
  const document: ReleaseApprovalStoreDocument = {
    schema: RELEASE_APPROVAL_STORE_SCHEMA,
    approvals,
  };
  await writeJsonAtomic(filePath, document);
}

export async function appendReleaseApproval(
  repoPath: string,
  record: ReleaseApprovalRecord,
  filePath: string = releaseApprovalStorePath(repoPath),
): Promise<void> {
  const existing = await loadReleaseApprovalsFromFile(filePath);
  const next = [...existing.filter((entry) => entry.id !== record.id), record];
  await writeReleaseApprovals(repoPath, next, filePath);
}

export async function writeSingleApprovalFile(
  filePath: string,
  record: ReleaseApprovalRecord,
): Promise<void> {
  await writeJsonAtomic(filePath, record);
}

export interface ExecuteReleaseStepOptions {
  readonly plan: ReleasePlan;
  readonly stepId: string;
  readonly approvals?: readonly ReleaseApprovalRecord[];
  readonly audit?: AuditLog;
  readonly now?: Date;
  readonly trustedApproverPublicKeysPem?: readonly string[];
  readonly usedNonces?: Set<string>;
}

/**
 * Evaluate one rollout step. Automatic steps are allowed as dry-run only.
 * Gated steps require a valid matching approval record and still return a
 * dry-run result: no tag, push, publish or deploy is ever executed here.
 */
export async function executeReleaseStep(
  options: ExecuteReleaseStepOptions,
): Promise<ReleaseStepExecutionResult> {
  const { plan, stepId } = options;
  const step = plan.steps.find((entry) => entry.id === stepId);
  const now = options.now ?? new Date();
  if (!step) {
    const result: ReleaseStepExecutionResult = {
      status: "blocked",
      allowed: false,
      executed: false,
      dryRun: true,
      stepId,
      command: "",
      reason: "unknown_step",
    };
    await options.audit?.record("release", {
      event: "release.step",
      status: result.status,
      stepId,
      reason: result.reason,
      repoPath: plan.repoPath,
      version: plan.version.next,
      dryRun: true,
    });
    return result;
  }

  if (!step.gated) {
    const result: ReleaseStepExecutionResult = {
      status: "automatic",
      allowed: true,
      executed: false,
      dryRun: true,
      stepId: step.id,
      command: step.command,
      reason: "automatic_dry_run",
    };
    await options.audit?.record("release", {
      event: "release.step",
      status: result.status,
      stepId: step.id,
      command: step.command,
      repoPath: plan.repoPath,
      version: plan.version.next,
      dryRun: true,
    });
    return result;
  }

  const action = step.action;
  const target = step.target ?? "";
  if (!action) {
    const result: ReleaseStepExecutionResult = {
      status: "blocked",
      allowed: false,
      executed: false,
      dryRun: true,
      stepId: step.id,
      command: step.command,
      reason: "gated_step_missing_action",
    };
    await options.audit?.record("release", {
      event: "release.step",
      status: result.status,
      stepId: step.id,
      reason: result.reason,
      repoPath: plan.repoPath,
      version: plan.version.next,
      dryRun: true,
    });
    return result;
  }

  const expected: ReleaseApprovalExpectation = {
    action,
    target,
    version: step.version,
    repoPath: plan.repoPath,
  };
  const approvals = options.approvals ?? [];
  let firstReason: string | undefined;
  for (const record of approvals) {
    const verification = verifyReleaseApproval(record, expected, {
      now,
      ...(options.trustedApproverPublicKeysPem
        ? { trustedApproverPublicKeysPem: options.trustedApproverPublicKeysPem }
        : {}),
      ...(options.usedNonces ? { usedNonces: options.usedNonces } : {}),
    });
    if (verification.approved) {
      const result: ReleaseStepExecutionResult = {
        status: "approved_dry_run",
        allowed: true,
        executed: false,
        dryRun: true,
        stepId: step.id,
        action,
        target,
        command: step.command,
        approvalId: verification.approvalId,
        reason: "approved",
      };
      await options.audit?.record("release", {
        event: "release.step",
        status: result.status,
        stepId: step.id,
        action,
        target,
        approvalId: verification.approvalId,
        approver: verification.approver,
        command: step.command,
        repoPath: plan.repoPath,
        version: plan.version.next,
        dryRun: true,
      });
      return result;
    }
    if (firstReason === undefined) firstReason = verification.reason;
  }

  const reason = approvals.length === 0 ? "approval_required" : firstReason ?? "approval_required";
  const result: ReleaseStepExecutionResult = {
    status: "blocked",
    allowed: false,
    executed: false,
    dryRun: true,
    stepId: step.id,
    action,
    target,
    command: step.command,
    reason,
  };
  await options.audit?.record("release", {
    event: "release.step",
    status: result.status,
    stepId: step.id,
    action,
    target,
    reason,
    command: step.command,
    repoPath: plan.repoPath,
    version: plan.version.next,
    dryRun: true,
  });
  return result;
}

// ── Command allowlist ───────────────────────────────────────────────────────

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "describe",
  "rev-list",
  "ls-files",
  "ls-tree",
  "cat-file",
  "blame",
  "shortlog",
  "name-rev",
  "merge-base",
  "check-ignore",
]);

const READ_ONLY_BRANCH_FLAGS = new Set([
  "--list",
  "-l",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--show-current",
  "--no-color",
]);

const TAG_VALUE_FLAGS = new Set(["-m", "--message", "-F", "--file", "-u", "--local-user"]);

function splitGitInvocation(args: readonly string[]): { subcommand: string; rest: string[] } | null {
  const effective = args[0] === "git" ? args.slice(1) : args;
  let index = 0;
  while (index < effective.length) {
    const arg = effective[index]!;
    if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree" || arg === "-c") {
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    return { subcommand: arg, rest: effective.slice(index + 1) };
  }
  return null;
}

export interface ReleaseCommandClassification {
  readonly allowed: boolean;
  readonly gated: boolean;
  readonly action?: ReleaseAction;
  readonly target?: string;
  readonly reason: string;
}

/** Classify a `git` argv (without the leading `git`, or with it). */
export function classifyGitCommand(args: readonly string[]): ReleaseCommandClassification {
  const parsed = splitGitInvocation(args);
  if (!parsed) {
    return { allowed: false, gated: false, reason: "git_command_missing" };
  }
  const { subcommand, rest } = parsed;
  if (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return { allowed: true, gated: false, reason: "read_only_git_command" };
  }
  if (subcommand === "branch") {
    if (rest.every((arg) => READ_ONLY_BRANCH_FLAGS.has(arg))) {
      return { allowed: true, gated: false, reason: "read_only_git_command" };
    }
    return { allowed: false, gated: false, reason: "git_branch_mutation_not_allowlisted" };
  }
  if (subcommand === "config") {
    if (rest.some((arg) => arg === "--get" || arg === "--get-all" || arg === "--list" || arg === "-l")) {
      return { allowed: true, gated: false, reason: "read_only_git_command" };
    }
    return { allowed: false, gated: false, reason: "git_config_mutation_not_allowlisted" };
  }
  if (subcommand === "remote") {
    if (rest.length === 0 || rest.every((arg) => arg === "-v" || arg === "--verbose")) {
      return { allowed: true, gated: false, reason: "read_only_git_command" };
    }
    return { allowed: false, gated: false, reason: "git_remote_mutation_not_allowlisted" };
  }
  if (subcommand === "tag") {
    const listOnly =
      rest.length === 0 ||
      (rest.some((arg) => arg === "--list" || arg === "-l") &&
        !rest.some((arg) => ["-d", "--delete", "-a", "-s", "-f", "-m", "-F", "-u"].includes(arg)));
    if (listOnly) {
      return { allowed: true, gated: false, reason: "read_only_git_command" };
    }
    let target = "";
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index]!;
      if (TAG_VALUE_FLAGS.has(arg)) {
        index += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      target = arg;
      break;
    }
    return {
      allowed: false,
      gated: true,
      action: "tag",
      target,
      reason: "tag_requires_approval",
    };
  }
  if (subcommand === "push") {
    const target = rest.filter((arg) => !arg.startsWith("-")).join(" ").trim() || "origin";
    return {
      allowed: false,
      gated: true,
      action: "push",
      target,
      reason: "push_requires_approval",
    };
  }
  return { allowed: false, gated: false, reason: `git_subcommand_not_allowlisted:${subcommand}` };
}

/** Classify a release-related command argv (git tag/push, publish, deploy). */
export function classifyReleaseCommand(argv: readonly string[]): ReleaseCommandClassification {
  if (argv.length === 0) return { allowed: false, gated: false, reason: "command_missing" };
  const [first, ...rest] = argv;
  if (first === "git") return classifyGitCommand(rest);
  const base = (first ?? "").split(/[\\/]/).pop() ?? "";
  const tokens = [base, ...rest];
  const has = (value: string): boolean => tokens.includes(value);
  const second = rest[0];

  if (
    ["npm", "pnpm", "yarn", "bun"].includes(base) &&
    (has("publish") || (second === "run" && rest[1] === "publish"))
  ) {
    return { allowed: false, gated: true, action: "publish", reason: "publish_requires_approval" };
  }
  if (base === "docker" && second === "push") {
    return { allowed: false, gated: true, action: "publish", reason: "publish_requires_approval" };
  }
  if (base === "gh" && second === "release" && rest[1] === "create") {
    const tag = rest.slice(2).find((arg) => !arg.startsWith("-"));
    return {
      allowed: false,
      gated: true,
      action: "publish",
      ...(tag ? { target: tag } : {}),
      reason: "publish_requires_approval",
    };
  }
  const deploy =
    (base === "npm" && second === "run" && rest[1] === "deploy") ||
    (base === "kubectl" && ["apply", "set", "rollout", "delete", "create"].includes(second ?? "")) ||
    (base === "terraform" && second === "apply") ||
    (base === "helm" && ["upgrade", "install"].includes(second ?? "")) ||
    (base === "fly" && second === "deploy") ||
    (base === "vercel" && (second === "deploy" || has("--prod"))) ||
    (base === "serverless" && second === "deploy") ||
    (base === "wrangler" && second === "deploy") ||
    (base === "cdk" && second === "deploy") ||
    (base === "pulumi" && second === "up") ||
    base === "deploy.sh";
  if (deploy) {
    return { allowed: false, gated: true, action: "deploy", reason: "deploy_requires_approval" };
  }
  return { allowed: false, gated: false, reason: `command_not_in_release_allowlist:${base || "unknown"}` };
}

export interface ReleaseAllowlistOptions {
  readonly repoPath: string;
  readonly version: string;
  readonly approvals: readonly ReleaseApprovalRecord[];
  /** Target used when the command itself does not name one (publish/deploy). */
  readonly target?: string;
  readonly now?: Date;
  readonly trustedApproverPublicKeysPem?: readonly string[];
  readonly usedNonces?: Set<string>;
}

/** Verify an approval for an explicit release action + target. */
export function checkReleaseActionAllowlist(options: {
  readonly action: ReleaseAction;
  readonly target: string;
  readonly repoPath: string;
  readonly version: string;
  readonly approvals: readonly ReleaseApprovalRecord[];
  readonly now?: Date;
  readonly trustedApproverPublicKeysPem?: readonly string[];
  readonly usedNonces?: Set<string>;
}): ReleaseAllowlistDecision {
  if (!isNonEmptyString(options.target)) {
    return {
      allowed: false,
      gated: true,
      action: options.action,
      reason: "approval_target_required",
    };
  }
  const expected: ReleaseApprovalExpectation = {
    action: options.action,
    target: options.target,
    version: options.version,
    repoPath: options.repoPath,
  };
  let firstReason: string | undefined;
  for (const record of options.approvals) {
    const verification = verifyReleaseApproval(record, expected, {
      ...(options.now ? { now: options.now } : {}),
      ...(options.trustedApproverPublicKeysPem
        ? { trustedApproverPublicKeysPem: options.trustedApproverPublicKeysPem }
        : {}),
      ...(options.usedNonces ? { usedNonces: options.usedNonces } : {}),
    });
    if (verification.approved) {
      return {
        allowed: true,
        gated: true,
        action: options.action,
        target: options.target,
        reason: "approval_verified",
        approvalId: verification.approvalId,
      };
    }
    if (firstReason === undefined) firstReason = verification.reason;
  }
  return {
    allowed: false,
    gated: true,
    action: options.action,
    target: options.target,
    reason: options.approvals.length === 0 ? "approval_required" : firstReason ?? "approval_required",
  };
}

function checkClassifiedCommand(
  classification: ReleaseCommandClassification,
  options: ReleaseAllowlistOptions,
): ReleaseAllowlistDecision {
  if (classification.allowed) {
    return { allowed: true, gated: false, reason: classification.reason };
  }
  if (!classification.gated || !classification.action) {
    return { allowed: false, gated: false, reason: classification.reason };
  }
  const target = classification.target ?? options.target ?? "";
  const decision = checkReleaseActionAllowlist({
    action: classification.action,
    target,
    repoPath: options.repoPath,
    version: options.version,
    approvals: options.approvals,
    ...(options.now ? { now: options.now } : {}),
    ...(options.trustedApproverPublicKeysPem
      ? { trustedApproverPublicKeysPem: options.trustedApproverPublicKeysPem }
      : {}),
    ...(options.usedNonces ? { usedNonces: options.usedNonces } : {}),
  });
  if (decision.allowed) {
    return {
      allowed: true,
      gated: true,
      action: classification.action,
      target,
      reason: "approval_verified",
      ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
    };
  }
  return {
    allowed: false,
    gated: true,
    action: classification.action,
    target,
    reason: decision.reason,
  };
}

/** Closed git allowlist: read-only git is allowed; tag/push require approval. */
export function checkGitAllowlist(
  args: readonly string[],
  options: ReleaseAllowlistOptions,
): ReleaseAllowlistDecision {
  return checkClassifiedCommand(classifyGitCommand(args), options);
}

/** Closed release command allowlist: publish/deploy/git tag/push require approval. */
export function checkReleaseCommandAllowlist(
  argv: readonly string[],
  options: ReleaseAllowlistOptions,
): ReleaseAllowlistDecision {
  return checkClassifiedCommand(classifyReleaseCommand(argv), options);
}
