#!/usr/bin/env node
// Input validation and dry-run receipt for the `dirgha-issue-to-pr` composite
// action (W1-07 first slice). Node stdlib only.
//
// Usage (inside the action):
//   node scripts/ci/issue-to-pr-action.mjs --receipt <path>
//
// Environment (from action inputs): INPUT_ISSUE_NUMBER, INPUT_REPO,
// INPUT_BASE, INPUT_DRY_RUN (default "true"), INPUT_DELIVERY_ID,
// INPUT_ISSUE_TITLE, INPUT_ISSUE_BODY, INPUT_ISSUE_STATE, INPUT_HEAD_REPO,
// INPUT_BASE_REPO, GITHUB_EVENT_NAME, GITHUB_TOKEN, GITHUB_REPOSITORY,
// GITHUB_WORKSPACE. Never prints a token value.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ACTION_SCHEMA = "dirgha.issue-to-pr-action.v1";
const ISSUE_NUMBER_RE = /^[1-9][0-9]{0,9}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BASE_RE = /^(?!-)[A-Za-z0-9._\/-]{1,100}$/;
const DELIVERY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const MAX_TITLE = 300;
const MAX_BODY = 65536;

export class ActionInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "ActionInputError";
  }
}

/** Validate and normalize the action's inputs. Throws ActionInputError. */
export function validateActionInputs(env) {
  const errors = [];
  const issueNumber = String(env.INPUT_ISSUE_NUMBER ?? "").trim();
  if (!ISSUE_NUMBER_RE.test(issueNumber)) errors.push("issue-number must be a positive integer");

  const repo = String(env.INPUT_REPO ?? env.GITHUB_REPOSITORY ?? "").trim();
  if (!REPO_RE.test(repo)) errors.push("repo must be owner/name");

  const base = String(env.INPUT_BASE ?? "main").trim();
  if (!BASE_RE.test(base)) errors.push("base must be a safe branch name");

  const dryRunRaw = String(env.INPUT_DRY_RUN ?? "true").trim().toLowerCase();
  if (!["true", "false", "1", "0"].includes(dryRunRaw)) errors.push("dry-run must be true or false");
  const dryRun = dryRunRaw === "true" || dryRunRaw === "1";

  const deliveryId = String(
    env.INPUT_DELIVERY_ID ?? env.GITHUB_RUN_ID ?? "",
  ).trim();
  if (!DELIVERY_RE.test(deliveryId)) errors.push("delivery-id is missing or has an invalid format");

  const issueTitle = String(env.INPUT_ISSUE_TITLE ?? "");
  if (issueTitle.length > MAX_TITLE) errors.push(`issue title exceeds ${MAX_TITLE} characters`);
  if (CONTROL_RE.test(issueTitle)) errors.push("issue title contains control characters");
  const issueBody = String(env.INPUT_ISSUE_BODY ?? "");
  if (issueBody.length > MAX_BODY) errors.push(`issue body exceeds ${MAX_BODY} characters`);
  if (CONTROL_RE.test(issueBody)) errors.push("issue body contains control characters");

  const issueState = String(env.INPUT_ISSUE_STATE ?? "open").trim().toLowerCase();
  if (!["open", "closed"].includes(issueState)) errors.push("issue-state must be open or closed");
  if (issueState === "closed") errors.push("issue is closed or stale");

  if (String(env.GITHUB_EVENT_NAME ?? "") === "pull_request") {
    const headRepo = String(env.INPUT_HEAD_REPO ?? "").trim();
    const baseRepo = String(env.INPUT_BASE_REPO ?? env.GITHUB_REPOSITORY ?? "").trim();
    if (headRepo !== "" && baseRepo !== "" && headRepo !== baseRepo) {
      errors.push("fork pull requests cannot run this action");
    }
  }

  const baseHead = String(env.INPUT_BASE_HEAD ?? "").trim();
  if (baseHead !== "" && baseHead !== base) {
    errors.push(`base/head mismatch: base is "${base}" but event base is "${baseHead}"`);
  }

  if (!dryRun && !String(env.GITHUB_TOKEN ?? "").trim()) {
    errors.push("GITHUB_TOKEN is required when dry-run is false");
  }

  if (errors.length > 0) throw new ActionInputError(errors.join("; "));

  return {
    issueNumber: Number.parseInt(issueNumber, 10),
    repo,
    base,
    dryRun,
    deliveryId,
    issueTitle,
    issueBody,
    issueState,
  };
}

/** Build the exact argv for `dirgha pr from-issue` (no shell interpolation). */
export function buildFromIssueArgs(input) {
  const args = ["pr", "from-issue", String(input.issueNumber), "--base", input.base];
  if (!input.dryRun) args.push("--apply");
  return args;
}

function receiptPathFrom(argv, env) {
  const idx = argv.indexOf("--receipt");
  if (idx >= 0 && argv[idx + 1]) return resolve(argv[idx + 1]);
  return resolve(env.GITHUB_WORKSPACE ?? process.cwd(), "dirgha-action-receipt.json");
}

function readDeliveries(path) {
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed.filter((d) => typeof d === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Run the action body. Returns the receipt object. Duplicate deliveries are
 * skipped (idempotent) and recorded as `skipped: "duplicate-delivery"`.
 */
export function runAction(env, argv = []) {
  const input = validateActionInputs(env);
  const workspace = resolve(env.GITHUB_WORKSPACE ?? process.cwd());
  const deliveryFile = resolve(workspace, ".dirgha-action", "deliveries.json");
  const delivered = readDeliveries(deliveryFile);
  const receiptFile = receiptPathFrom(argv, env);
  const bodyDigest = createHash("sha256").update(input.issueBody).digest("hex");
  const command = ["dirgha", ...buildFromIssueArgs(input)];

  let receipt;
  if (delivered.includes(input.deliveryId)) {
    receipt = {
      schema: ACTION_SCHEMA,
      action: "dirgha-issue-to-pr",
      status: "skipped",
      skipped: "duplicate-delivery",
      deliveryId: input.deliveryId,
      issueNumber: input.issueNumber,
      repo: input.repo,
      base: input.base,
      dryRun: input.dryRun,
      command,
    };
  } else {
    mkdirSync(dirname(deliveryFile), { recursive: true });
    writeFileSync(
      deliveryFile,
      JSON.stringify([...delivered, input.deliveryId], null, 2) + "\n",
      "utf8",
    );
    receipt = {
      schema: ACTION_SCHEMA,
      action: "dirgha-issue-to-pr",
      status: input.dryRun ? "dry-run" : "ready",
      deliveryId: input.deliveryId,
      issueNumber: input.issueNumber,
      repo: input.repo,
      base: input.base,
      dryRun: input.dryRun,
      issueBodyDigest: bodyDigest,
      command,
    };
  }
  mkdirSync(dirname(receiptFile), { recursive: true });
  writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  return receipt;
}

function main() {
  try {
    const receipt = runAction(process.env, process.argv.slice(2));
    process.stdout.write(JSON.stringify(receipt) + "\n");
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`issue-to-pr-action: ${message}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
