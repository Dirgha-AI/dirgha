/**
 * workflow-tools.ts — Linear-parity workflow tools exposed over MCP stdio.
 *
 * `dirgha mcp serve` serves these alongside the built-in coding tools so an
 * MCP host can work the local issue -> PR loop: list/show/create/update local
 * work items under `.dirgha/work/items.json`, record signed work decision
 * receipts with the workspace audit key, verify receipt files offline, and
 * evaluate the deterministic merge gate read-only (it never merges).
 *
 * Every tool validates its arguments, returns JSON text content and fails
 * closed with an `isError: true` result instead of throwing out of the handler.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { EvidenceLedger, evidenceLedgerPath } from "../evidence/index.js";
import { getOrCreateAuditKeyPair } from "../gateway/audit/audit-keypair.js";
import { execCommandRunner, type CommandRunner } from "../git/runner.js";
import {
  evaluateMergeGate,
  type MergeGateInput,
  type PolicyDecision,
  type PrCheck,
  type PrFile,
  type PrReview,
  type RiskTier,
} from "../merge/index.js";
import type { Decision } from "../modules/decisions.js";
import type { ReviewArtifact } from "../pr/types.js";
import {
  CHAIN_ENTRY_SCHEMA,
  toPublicKeyObject,
  verifyAnyReceipt,
  verifyLedger,
  type ReceiptVerification,
  type ReceiptVerifyOptions,
} from "../receipts/index.js";
import {
  recordWorkDecision,
  WORK_DECISION_VALUES,
  workDecisionSummary,
  type WorkDecisionKey,
} from "../work/decisions.js";
import { createLocalProvider, WORK_ITEM_STATUSES } from "../work/local-provider.js";
import type {
  WorkItemListOptions,
  WorkItemStatus,
  WorkItemUpdateInput,
} from "../work/types.js";
import type { McpToolCallResult } from "./client.js";
import type { McpServerTool } from "./server.js";

export const WORKFLOW_MCP_TOOL_NAMES = [
  "dirgha_work_list",
  "dirgha_work_show",
  "dirgha_work_new",
  "dirgha_work_update",
  "dirgha_work_comment",
  "dirgha_work_decide",
  "dirgha_receipt_verify",
  "dirgha_merge_check",
] as const;

export interface WorkflowMcpToolOptions {
  /** Workspace directory the tools read and write (default `process.cwd()`). */
  cwd?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Injectable `gh` runner for `dirgha_merge_check` (tests). */
  runner?: CommandRunner;
  /** Actor recorded on comments and decision receipts (default `dirgha`). */
  actor?: string;
  /** Explicit decision signing key (tests); defaults to the workspace audit key. */
  auditKey?: WorkDecisionKey;
}

class ToolFailure extends Error {
  constructor(
    message: string,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = "ToolFailure";
  }
}

function asArgs(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Tool arguments must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Argument '${key}' is required and must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`Argument '${key}' must be a string.`);
  return value;
}

function optionalNonEmptyString(args: Record<string, unknown>, key: string): string | undefined {
  const value = optionalString(args, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`Argument '${key}' must be a non-empty string.`);
  return trimmed;
}

function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  bounds: { min?: number; max?: number } = {},
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`Argument '${key}' must be an integer.`);
  }
  if (bounds.min !== undefined && value < bounds.min) {
    throw new Error(`Argument '${key}' must be >= ${bounds.min}.`);
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new Error(`Argument '${key}' must be <= ${bounds.max}.`);
  }
  return value;
}

function optionalStringList(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string")) {
    return value.map((entry) => entry.trim()).filter(Boolean);
  }
  throw new Error(`Argument '${key}' must be an array of strings.`);
}

function asWorkStatus(value: string, key = "status"): WorkItemStatus {
  const normalized = value.trim() as WorkItemStatus;
  if (!WORK_ITEM_STATUSES.includes(normalized)) {
    throw new Error(`Argument '${key}' must be one of ${WORK_ITEM_STATUSES.join(", ")}.`);
  }
  return normalized;
}

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;

function defineTool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  run: ToolHandler,
): McpServerTool {
  return {
    name,
    description,
    inputSchema,
    handler: async (rawArgs: unknown): Promise<McpToolCallResult> => {
      try {
        const data = await run(asArgs(rawArgs));
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: false,
        };
      } catch (error) {
        const payload =
          error instanceof ToolFailure && error.payload !== undefined
            ? error.payload
            : { error: error instanceof Error ? error.message : String(error) };
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          isError: true,
        };
      }
    },
  };
}

const RISK_TIERS: readonly RiskTier[] = ["low", "medium", "high", "very_high"];

interface GhPrView {
  number?: number;
  title?: string;
  author?: { login?: string } | string;
  baseRefName?: string;
  headRefOid?: string;
  mergeable?: string;
  isDraft?: boolean;
  statusCheckRollup?: Array<Record<string, unknown>>;
  reviews?: Array<Record<string, unknown>>;
  files?: Array<Record<string, unknown>>;
}

function parseChecks(raw: GhPrView["statusCheckRollup"]): PrCheck[] {
  return (raw ?? []).map((entry) => {
    if (typeof entry.name === "string") {
      return {
        name: entry.name,
        status: typeof entry.status === "string" ? entry.status.toLowerCase() : "completed",
        conclusion: typeof entry.conclusion === "string" ? entry.conclusion.toLowerCase() : null,
      };
    }
    const state = typeof entry.state === "string" ? entry.state : "";
    return {
      name: typeof entry.context === "string" ? entry.context : "status",
      status: "completed",
      conclusion: state === "SUCCESS" ? "success" : state.toLowerCase() || null,
    };
  });
}

function parseReviews(raw: GhPrView["reviews"]): PrReview[] {
  return (raw ?? []).map((entry) => {
    const author =
      typeof entry.author === "string"
        ? entry.author
        : entry.author &&
            typeof entry.author === "object" &&
            typeof (entry.author as { login?: string }).login === "string"
          ? (entry.author as { login: string }).login
          : "unknown";
    const commit =
      entry.commit && typeof entry.commit === "object"
        ? (entry.commit as { oid?: string }).oid
        : undefined;
    return {
      author,
      state: typeof entry.state === "string" ? entry.state : "PENDING",
      ...(commit ? { commitId: commit } : typeof entry.commitId === "string" ? { commitId: entry.commitId } : {}),
      ...(typeof entry.submittedAt === "string" ? { submittedAt: entry.submittedAt } : {}),
    };
  });
}

function parseFiles(raw: GhPrView["files"]): PrFile[] {
  return (raw ?? [])
    .filter((entry) => typeof entry.path === "string")
    .map((entry) => ({
      path: entry.path as string,
      ...(typeof entry.additions === "number" ? { additions: entry.additions } : {}),
      ...(typeof entry.deletions === "number" ? { deletions: entry.deletions } : {}),
    }));
}

function isReviewArtifact(value: unknown): value is ReviewArtifact {
  if (!value || typeof value !== "object") return false;
  const artifact = value as Partial<ReviewArtifact>;
  return artifact.version === 1 && Array.isArray(artifact.findings) && typeof artifact.diffSha256 === "string";
}

async function readWorkspaceAuditPublicKey(cwd: string): Promise<KeyObject | undefined> {
  try {
    const raw = (await readFile(join(cwd, "data", "keys", "lokahi_ed25519.pub"), "utf8")).trim();
    if (!/^[a-f0-9]{64}$/i.test(raw)) return undefined;
    return toPublicKeyObject(Buffer.from(raw, "hex"));
  } catch {
    return undefined;
  }
}

function parseReceiptInput(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("input is empty");
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const records: unknown[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim()) continue;
      records.push(JSON.parse(line) as unknown);
    }
    return records;
  }
}

function aggregateReceipts(
  results: ReceiptVerification[],
): ReceiptVerification & { verified: number; total: number; results: ReceiptVerification[] } {
  const total = results.length;
  const verified = results.filter((result) => result.state === "verified").length;
  if (total === 0) {
    return {
      ok: false,
      reason: "no_records",
      format: "receipt-list",
      trust: "untrusted",
      state: "failed",
      verified: 0,
      total: 0,
      results,
    };
  }
  const failed = results.find((result) => result.state === "failed");
  if (failed) {
    return {
      ok: false,
      reason: failed.reason,
      format: "receipt-list",
      trust: "untrusted",
      state: "failed",
      verified,
      total,
      results,
    };
  }
  const unchecked = results.find((result) => result.state === "legacy-unchecked");
  if (unchecked) {
    return {
      ok: false,
      reason: unchecked.reason,
      format: "receipt-list",
      trust: "chain-only",
      state: "legacy-unchecked",
      legacy_unchecked: true,
      verified,
      total,
      results,
    };
  }
  return {
    ok: true,
    reason: "ok",
    format: "receipt-list",
    trust: "ed25519-verified",
    state: "verified",
    verified,
    total,
    results,
  };
}

/**
 * Build the workflow MCP tools. They operate on the local work provider in
 * `cwd`, the workspace audit key/evidence ledger, and the read-only merge gate.
 */
export function createWorkflowMcpTools(options: WorkflowMcpToolOptions = {}): McpServerTool[] {
  const cwd = resolve(options.cwd ?? process.cwd());
  const runner = options.runner ?? execCommandRunner;
  const provider = createLocalProvider({
    cwd,
    ...(options.now ? { now: options.now } : {}),
    ...(options.actor ? { actor: options.actor } : {}),
  });

  async function gh(args: string[]): Promise<string> {
    const result = await runner("gh", args, { cwd });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(
        `gh ${args.slice(0, 2).join(" ")} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
      );
    }
    return result.stdout;
  }

  const workList = defineTool(
    "dirgha_work_list",
    "List local work items from .dirgha/work/items.json in the workspace, with optional status, label, assignee, project and limit filters.",
    {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [...WORK_ITEM_STATUSES],
          description: "Filter by work item status.",
        },
        label: { type: "string", description: "Filter by a single label." },
        assignee: { type: "string", description: "Filter by assignee." },
        project: { type: "string", description: "Filter by project name." },
        limit: { type: "integer", minimum: 0, description: "Maximum number of items to return." },
      },
    },
    async (args) => {
      const listOptions: WorkItemListOptions = {};
      const statusRaw = optionalNonEmptyString(args, "status");
      if (statusRaw !== undefined) listOptions.status = asWorkStatus(statusRaw);
      const label = optionalNonEmptyString(args, "label");
      if (label !== undefined) listOptions.label = label;
      const assignee = optionalNonEmptyString(args, "assignee");
      if (assignee !== undefined) listOptions.assignee = assignee;
      const project = optionalNonEmptyString(args, "project");
      if (project !== undefined) listOptions.project = project;
      const limit = optionalInteger(args, "limit", { min: 0 });
      if (limit !== undefined) listOptions.limit = limit;
      const items = await provider.list(listOptions);
      return { count: items.length, items };
    },
  );

  const workShow = defineTool(
    "dirgha_work_show",
    "Show one local work item by id, including its comments and relations.",
    {
      type: "object",
      properties: {
        id: { type: "string", description: "Work item id (for example local-1 or local:local-1)." },
      },
      required: ["id"],
    },
    async (args) => {
      const id = requiredString(args, "id");
      const item = await provider.get(id);
      return { item, comments: item.comments ?? [], relations: item.relations ?? [] };
    },
  );

  const workNew = defineTool(
    "dirgha_work_new",
    "Create a local work item in .dirgha/work/items.json.",
    {
      type: "object",
      properties: {
        title: { type: "string", description: "Work item title." },
        description: { type: "string", description: "Work item description." },
        priority: {
          type: "integer",
          minimum: 0,
          maximum: 4,
          description: "Linear priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low.",
        },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "Labels to attach.",
        },
      },
      required: ["title"],
    },
    async (args) => {
      const title = requiredString(args, "title");
      const description = optionalString(args, "description");
      const priority = optionalInteger(args, "priority", { min: 0, max: 4 });
      const labels = optionalStringList(args, "labels");
      const item = await provider.create({
        title,
        ...(description !== undefined ? { description } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(labels !== undefined ? { labels } : {}),
      });
      return { item };
    },
  );

  const workUpdate = defineTool(
    "dirgha_work_update",
    "Update a local work item's status, priority, assignee or labels, optionally appending a comment.",
    {
      type: "object",
      properties: {
        id: { type: "string", description: "Work item id." },
        status: { type: "string", enum: [...WORK_ITEM_STATUSES] },
        priority: { type: "integer", minimum: 0, maximum: 4 },
        assignee: { type: "string", description: "Assignee; an empty string unassigns." },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "Replacement label list.",
        },
        comment: { type: "string", description: "Optional comment to append." },
      },
      required: ["id"],
    },
    async (args) => {
      const id = requiredString(args, "id");
      const input: WorkItemUpdateInput = {};
      const statusRaw = optionalNonEmptyString(args, "status");
      if (statusRaw !== undefined) input.status = asWorkStatus(statusRaw);
      const priority = optionalInteger(args, "priority", { min: 0, max: 4 });
      if (priority !== undefined) input.priority = priority;
      const assignee = optionalString(args, "assignee");
      if (assignee !== undefined) input.assignee = assignee;
      const labels = optionalStringList(args, "labels");
      if (labels !== undefined) input.labels = labels;
      const comment = optionalString(args, "comment");
      if (comment !== undefined) {
        if (comment.trim().length === 0) {
          throw new Error("Argument 'comment' must be a non-empty string.");
        }
        input.comment = comment;
      }
      if (Object.keys(input).length === 0) {
        throw new Error("At least one of status, priority, assignee, labels or comment is required.");
      }
      const item = await provider.update(id, input);
      return { item };
    },
  );

  const workComment = defineTool(
    "dirgha_work_comment",
    "Append a comment to a local work item.",
    {
      type: "object",
      properties: {
        id: { type: "string", description: "Work item id." },
        comment: { type: "string", description: "Comment body to append." },
      },
      required: ["id", "comment"],
    },
    async (args) => {
      const id = requiredString(args, "id");
      const comment = requiredString(args, "comment");
      await provider.comment(id, comment);
      const item = await provider.get(id);
      return { item };
    },
  );

  const workDecide = defineTool(
    "dirgha_work_decide",
    "Record a signed work decision receipt (dirgha.decision-receipt/1) in the workspace evidence ledger using the workspace audit key.",
    {
      type: "object",
      properties: {
        item: { type: "string", description: "Work item id (for example local-1)." },
        decision: {
          type: "string",
          enum: WORK_DECISION_VALUES.map((value) => value.toLowerCase()),
          description: "Decision: allow, deny, indeterminate or escalate.",
        },
        reason_code: {
          type: "string",
          description: "Machine-readable reason code (for example triage.accept).",
        },
        rationale: { type: "string", description: "Optional human rationale." },
      },
      required: ["item", "decision", "reason_code"],
    },
    async (args) => {
      const ref = requiredString(args, "item");
      const decisionRaw = requiredString(args, "decision").toUpperCase();
      if (!WORK_DECISION_VALUES.includes(decisionRaw as Decision)) {
        throw new Error(
          `Argument 'decision' must be one of ${WORK_DECISION_VALUES.join(", ").toLowerCase()}.`,
        );
      }
      const reasonCode = requiredString(args, "reason_code");
      const rationale = optionalString(args, "rationale");
      const item = await provider.get(ref);
      let key: WorkDecisionKey;
      let keySource: "explicit" | "workspace-audit";
      if (options.auditKey) {
        key = options.auditKey;
        keySource = "explicit";
      } else {
        const keyPair = getOrCreateAuditKeyPair(cwd);
        key = {
          privateKey: keyPair.privateKey,
          keyId: `dirgha-cli:${keyPair.pubKeyHex.slice(0, 16)}`,
        };
        keySource = "workspace-audit";
      }
      const ledger = new EvidenceLedger(evidenceLedgerPath(cwd));
      const receipt = await recordWorkDecision(
        ledger,
        {
          actionId: `work.decision:${item.id}:${decisionRaw}:${reasonCode}`,
          workItemId: item.id,
          workItemExternalId: item.externalId,
          decision: decisionRaw as Decision,
          reasonCode,
          ...(rationale !== undefined && rationale.trim().length > 0 ? { rationale } : {}),
          proposedAction: item.title,
          actor: options.actor ?? "dirgha",
        },
        key,
      );
      return { receipt, summary: workDecisionSummary(receipt), key_source: keySource };
    },
  );

  const receiptVerify = defineTool(
    "dirgha_receipt_verify",
    "Verify a receipt JSON (or JSONL ledger) file offline, reusing the same verifiers as `dirgha receipt verify`. Defaults to the workspace audit public key when present.",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the receipt file, relative to the workspace cwd.",
        },
        public_key: {
          type: "string",
          description:
            "Optional path to a pinned Ed25519 public key (PEM), relative to the workspace cwd.",
        },
      },
      required: ["path"],
    },
    async (args) => {
      const pathArg = requiredString(args, "path");
      const filePath = resolve(cwd, pathArg);
      const text = await readFile(filePath, "utf8").catch((error: unknown) => {
        throw new Error(
          `Could not read receipt file '${filePath}': ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      const verifyOptions: ReceiptVerifyOptions = {};
      const keyArg = optionalNonEmptyString(args, "public_key");
      if (keyArg !== undefined) {
        const keyPath = resolve(cwd, keyArg);
        const keyText = await readFile(keyPath, "utf8").catch((error: unknown) => {
          throw new Error(
            `Could not read public key file '${keyPath}': ${error instanceof Error ? error.message : String(error)}`,
          );
        });
        verifyOptions.publicKey = keyText;
      } else {
        const workspaceKey = await readWorkspaceAuditPublicKey(cwd);
        if (workspaceKey) verifyOptions.publicKey = workspaceKey;
      }
      let parsed: unknown;
      try {
        parsed = parseReceiptInput(text);
      } catch (error) {
        throw new Error(
          `Receipt file '${filePath}' is not valid JSON or JSONL: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const records = Array.isArray(parsed) ? parsed : [parsed];
      if (
        records.length > 0 &&
        records.every((entry) => isRecord(entry) && entry.schema === CHAIN_ENTRY_SCHEMA)
      ) {
        const ledgerResult = verifyLedger(records, verifyOptions);
        if (!(ledgerResult.ok && ledgerResult.state === "verified")) {
          throw new ToolFailure(
            `Receipt ledger verification failed: ${ledgerResult.errors[0] ?? ledgerResult.state}`,
            ledgerResult,
          );
        }
        return ledgerResult;
      }
      const result: ReceiptVerification = Array.isArray(parsed)
        ? aggregateReceipts(records.map((record) => verifyAnyReceipt(record, verifyOptions)))
        : verifyAnyReceipt(parsed, verifyOptions);
      if (!(result.ok && result.state === "verified")) {
        throw new ToolFailure(`Receipt verification failed: ${result.reason}`, result);
      }
      return result;
    },
  );

  const mergeCheck = defineTool(
    "dirgha_merge_check",
    "Evaluate the deterministic merge gate for a pull request read-only (dry-run). Never merges and refuses apply; uses the gh CLI.",
    {
      type: "object",
      properties: {
        pr: { type: "integer", minimum: 1, description: "Pull request number." },
        repo: {
          type: "string",
          description: "Repository owner/name (default: gh repo view in the workspace).",
        },
        reviewer: {
          type: "string",
          description: "Independent reviewer name (must differ from the PR author).",
        },
        model: { type: "string", description: "Reviewer model, recorded in the evaluation." },
        risk: { type: "string", enum: [...RISK_TIERS], description: "Risk tier (default medium)." },
        policy: {
          type: "string",
          enum: ["allow", "refuse", "escalate"],
          description: "Optional Dirgha Guard policy verdict.",
        },
        policy_reason: { type: "string", description: "Optional policy reason." },
        review: {
          type: "string",
          description:
            "Optional path to a version-1 review artifact JSON, relative to the workspace cwd.",
        },
        diff: {
          type: "string",
          description:
            "Optional path to a diff text file, relative to the workspace cwd (default: gh pr diff).",
        },
        changelog: {
          type: "string",
          description: "Changelog path that must be touched (default CHANGELOG.md).",
        },
        required_approvals: {
          type: "integer",
          minimum: 0,
          description: "Override the risk-tier approval default.",
        },
        apply: {
          type: "boolean",
          description: "Refused: this tool is read-only and never merges.",
        },
      },
      required: ["pr"],
    },
    async (args) => {
      if (args.apply !== undefined) {
        if (typeof args.apply !== "boolean") throw new Error("Argument 'apply' must be a boolean.");
        if (args.apply) {
          throw new Error("dirgha_merge_check is read-only and never merges; apply is refused.");
        }
      }
      const pr = optionalInteger(args, "pr", { min: 1 });
      if (pr === undefined) throw new Error("Argument 'pr' is required and must be an integer.");
      const repoFlag = optionalNonEmptyString(args, "repo");
      const riskRaw = optionalString(args, "risk") ?? "medium";
      if (!RISK_TIERS.includes(riskRaw as RiskTier)) {
        throw new Error(`Argument 'risk' must be one of ${RISK_TIERS.join(", ")}.`);
      }
      const policyRaw = optionalString(args, "policy");
      let policyDecision: PolicyDecision | undefined;
      if (policyRaw !== undefined) {
        if (policyRaw !== "allow" && policyRaw !== "refuse" && policyRaw !== "escalate") {
          throw new Error("Argument 'policy' must be allow, refuse or escalate.");
        }
        const policyReason = optionalNonEmptyString(args, "policy_reason");
        policyDecision = {
          verdict: policyRaw,
          ...(policyReason !== undefined ? { reason: policyReason } : {}),
        };
      }
      const reviewerName = optionalNonEmptyString(args, "reviewer");
      const model = optionalNonEmptyString(args, "model");
      const requiredApprovals = optionalInteger(args, "required_approvals", { min: 0 });
      const changelog = optionalNonEmptyString(args, "changelog");
      const reviewArg = optionalNonEmptyString(args, "review");
      const diffArg = optionalNonEmptyString(args, "diff");

      let repo = repoFlag;
      if (!repo) {
        try {
          repo = (
            await gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])
          ).trim();
        } catch {
          repo = "unknown/unknown";
        }
      }
      const repoArgs = repoFlag ? ["--repo", repoFlag] : [];
      const viewRaw = await gh([
        "pr",
        "view",
        String(pr),
        ...repoArgs,
        "--json",
        "number,title,author,baseRefName,headRefOid,mergeable,isDraft,statusCheckRollup,reviews,files",
      ]);
      let view: GhPrView;
      try {
        view = JSON.parse(viewRaw) as GhPrView;
      } catch {
        throw new Error(`gh pr view returned non-JSON: ${viewRaw.slice(0, 200)}`);
      }
      const headSha = view.headRefOid ?? "";
      const base = view.baseRefName ?? "main";
      const author =
        typeof view.author === "string" ? view.author : view.author?.login ?? "unknown";

      let diffText: string;
      if (diffArg !== undefined) {
        diffText = await readFile(resolve(cwd, diffArg), "utf8");
      } else {
        diffText = await gh(["pr", "diff", String(pr), ...repoArgs]);
      }

      let reviewArtifact: ReviewArtifact | undefined;
      if (reviewArg !== undefined) {
        let parsedReview: unknown;
        try {
          parsedReview = JSON.parse(await readFile(resolve(cwd, reviewArg), "utf8")) as unknown;
        } catch (error) {
          throw new Error(
            `Could not read review artifact '${reviewArg}': ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!isReviewArtifact(parsedReview)) {
          throw new Error("Argument 'review' must point to a version-1 review artifact JSON file.");
        }
        reviewArtifact = parsedReview;
      }

      const input: MergeGateInput = {
        repo,
        pr,
        title: view.title,
        author,
        base,
        headSha,
        mergeable: view.mergeable ?? "UNKNOWN",
        isDraft: view.isDraft === true,
        checks: parseChecks(view.statusCheckRollup),
        reviews: parseReviews(view.reviews),
        files: parseFiles(view.files),
        diffText,
        reviewArtifact,
        ...(changelog !== undefined ? { changelogPath: changelog } : {}),
        ...(policyDecision !== undefined ? { policyDecision } : {}),
        ...(reviewerName !== undefined
          ? {
              independentReviewer: {
                name: reviewerName,
                ...(model !== undefined ? { model } : {}),
              },
            }
          : {}),
        riskTier: riskRaw as RiskTier,
        ...(requiredApprovals !== undefined ? { requiredApprovals } : {}),
      };
      const evaluation = evaluateMergeGate(input);
      return {
        dry_run: true,
        merged: false,
        repo,
        pr,
        head_sha: evaluation.headSha,
        verdict: evaluation.verdict,
        required_approvals: evaluation.requiredApprovals,
        gates: evaluation.gates,
        reasons: evaluation.reasons,
      };
    },
  );

  return [workList, workShow, workNew, workUpdate, workComment, workDecide, receiptVerify, mergeCheck];
}
