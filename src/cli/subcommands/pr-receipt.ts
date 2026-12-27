/**
 * `dirgha pr receipt` — signed, offline-verifiable PR receipts and dossiers.
 *
 * Subcommands:
 *   dirgha pr receipt create --artifact <review.json> [--work-item <ref>]
 *                            [--repo <owner/name>] [--head-sha <sha>]
 *                            [--reviewer <name>] [--model <name>]
 *                            [--provider <name>] [--cost-usd <n>]
 *                            [--key <private.pem> --key-id <id>]
 *                            [--out <receipt.json>] [--dry-run] [--json]
 *   dirgha pr receipt verify --receipt <receipt.json> [--key <public.pem>]
 *                            [--key-id <id>] [--artifact <review.json>] [--json]
 *   dirgha pr receipt dossier --review <receipt.json> --merge <receipt.json>
 *                             [--work-item <ref>] [--plan <plan.json>]
 *                             [--key <private.pem> --key-id <id>]
 *                             [--out <dossier.json>] [--dry-run] [--json]
 *
 * `create` and `dossier` are dry-run when no signing key is supplied: they
 * print the deterministic payload and its digest without signing.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { stdout, stderr } from 'node:process';
import {
  buildPrDossierPayload,
  buildPrMergeDecisionPayload,
  buildPrReviewReceiptPayload,
  signPrDossier,
  signPrMergeDecision,
  signPrReviewReceipt,
  verifyPrDossier,
  verifyPrMergeDecision,
  verifyPrReviewReceipt,
  type PrMergeDecisionPayload,
  type PrReviewReceiptPayload,
  type ReviewArtifact,
} from '../../pr/index.js';
import { payloadSha256 } from '../../receipts/index.js';
import { parseWorkItemRef } from '../../work/index.js';

const RECEIPT_HELP = `Usage: dirgha pr receipt <command> [options]

Commands:
  create --artifact <review.json> [--work-item <ref>] [--repo <owner/name>]
         [--head-sha <sha>] [--reviewer <name>] [--model <name>]
         [--provider <name>] [--cost-usd <n>] [--key <private.pem> --key-id <id>]
         [--out <receipt.json>] [--dry-run] [--json]
      Bind a review artifact (diff digest + findings) into a signed
      dirgha.receipt/v1 of kind pr.review. Without --key/--key-id the
      deterministic payload and its digest are printed (dry run).
  verify --receipt <receipt.json> [--key <public.pem>] [--key-id <id>]
         [--artifact <review.json>] [--json]
      Offline-verify a pr.review, pr.merge.decision or pr.dossier receipt.
      With --artifact, also checks the artifact digest binding.
  dossier --review <receipt.json> --merge <receipt.json> [--work-item <ref>]
          [--plan <plan.json>] [--key <private.pem> --key-id <id>]
          [--out <dossier.json>] [--dry-run] [--json]
      Link the work item, plan, review receipt and merge decision receipt
      into one signed pr.dossier receipt.

Options:
  --json            Machine-readable output.
  --help, -h        Show this help.
`;

function workItemRef(value: string | boolean | undefined) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = parseWorkItemRef(value);
  return { source: parsed.source ?? 'local', id: parsed.id, external_id: parsed.id };
}

async function readJson(path: string, label: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`Could not read ${label} '${path}': ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isReviewArtifact(value: unknown): value is ReviewArtifact {
  if (!value || typeof value !== 'object') return false;
  const artifact = value as Partial<ReviewArtifact>;
  return artifact.version === 1 && typeof artifact.diffSha256 === 'string' && Array.isArray(artifact.findings);
}

function printPayload(payload: unknown, flags: Record<string, string | boolean>, label: string): void {
  const digest = payloadSha256(payload as Record<string, unknown>);
  if (flags.json) {
    stdout.write(`${JSON.stringify({ dry_run: true, payload, payload_sha256: digest }, null, 2)}\n`);
  } else {
    stdout.write(`${label} payload (dry run; pass --key and --key-id to sign)\n`);
    stdout.write(`payload_sha256: ${digest}\n`);
  }
}

async function runCreate(flags: Record<string, string | boolean>): Promise<number> {
  if (typeof flags.artifact !== 'string') throw new Error('pr receipt create requires --artifact <review.json>.');
  const artifact = await readJson(flags.artifact, 'review artifact');
  if (!isReviewArtifact(artifact)) throw new Error('Review artifact must be a version-1 artifact with diffSha256 and findings.');
  const model = typeof flags.model === 'string' ? flags.model : undefined;
  const reviewerName = typeof flags.reviewer === 'string' ? flags.reviewer : model ?? 'human';
  const reviewerKind = typeof flags['reviewer-kind'] === 'string' ? flags['reviewer-kind'] : model ? 'model' : 'human';
  if (reviewerKind !== 'human' && reviewerKind !== 'model' && reviewerKind !== 'agent') {
    throw new Error("--reviewer-kind must be 'human', 'model' or 'agent'.");
  }
  const costUsd = typeof flags['cost-usd'] === 'string' ? Number(flags['cost-usd']) : undefined;
  if (costUsd !== undefined && (!Number.isFinite(costUsd) || costUsd < 0)) {
    throw new Error('--cost-usd must be a non-negative number.');
  }
  const payload = buildPrReviewReceiptPayload({
    artifact,
    workItem: workItemRef(flags['work-item']),
    repo: typeof flags.repo === 'string' ? flags.repo : undefined,
    headSha: typeof flags['head-sha'] === 'string' ? flags['head-sha'] : undefined,
    reviewer: {
      kind: reviewerKind,
      name: reviewerName,
      ...(model ? { model } : {}),
      ...(typeof flags.provider === 'string' ? { provider: flags.provider } : {}),
    },
    costUsd,
  });
  const keyPath = typeof flags.key === 'string' ? flags.key : undefined;
  const keyId = typeof flags['key-id'] === 'string' ? flags['key-id'] : undefined;
  if (!keyPath || !keyId || flags['dry-run'] === true) {
    printPayload(payload, flags, 'pr.review');
    return 0;
  }
  const privateKey = await readFile(keyPath, 'utf8');
  const receipt = signPrReviewReceipt(payload, privateKey, { keyId });
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  if (typeof flags.out === 'string') await writeFile(flags.out, text, 'utf8');
  if (flags.json) stdout.write(text);
  else {
    stdout.write(`Signed pr.review receipt (${receipt.key_id})\n`);
    stdout.write(`payload_sha256: ${receipt.payload_sha256}\n`);
    if (typeof flags.out === 'string') stdout.write(`Wrote ${flags.out}\n`);
  }
  return 0;
}

async function runVerify(flags: Record<string, string | boolean>): Promise<number> {
  const path = typeof flags.receipt === 'string' ? flags.receipt : undefined;
  if (!path) throw new Error('pr receipt verify requires --receipt <receipt.json>.');
  const receipt = await readJson(path, 'receipt');
  const options: Parameters<typeof verifyPrReviewReceipt>[1] = {};
  if (typeof flags.key === 'string') options.publicKey = await readFile(flags.key, 'utf8');
  if (typeof flags['key-id'] === 'string') options.keyId = flags['key-id'];
  if (typeof flags.artifact === 'string') {
    const artifact = await readJson(flags.artifact, 'review artifact');
    if (!isReviewArtifact(artifact)) throw new Error('Review artifact must be a version-1 artifact.');
    options.artifact = artifact;
  }
  const kind = (receipt as { kind?: string } | null)?.kind;
  const result =
    kind === 'pr.review'
      ? verifyPrReviewReceipt(receipt, options)
      : kind === 'pr.merge.decision'
        ? verifyPrMergeDecision(receipt, options)
        : kind === 'pr.dossier'
          ? verifyPrDossier(receipt, options)
          : verifyPrReviewReceipt(receipt, options);
  const output = {
    ok: result.ok,
    state: result.state,
    reason: result.reason,
    kind: result.kind,
    key_id: result.key_id,
    receipt_sha256: result.receipt_sha256,
    summary: result.kind_summary?.summary,
    errors: result.errors,
  };
  if (flags.json) stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  else stdout.write(`${result.ok ? 'verified' : 'failed'}: ${result.reason}${result.kind ? ` (${result.kind})` : ''}\n`);
  return result.ok ? 0 : 1;
}

async function runDossier(flags: Record<string, string | boolean>): Promise<number> {
  if (typeof flags.review !== 'string' || typeof flags.merge !== 'string') {
    throw new Error('pr receipt dossier requires --review <receipt.json> and --merge <receipt.json>.');
  }
  const reviewReceipt = (await readJson(flags.review, 'review receipt')) as {
    kind?: string;
    payload?: PrReviewReceiptPayload;
  };
  const mergeReceipt = (await readJson(flags.merge, 'merge decision receipt')) as {
    kind?: string;
    payload?: PrMergeDecisionPayload;
  };
  if (reviewReceipt.kind !== 'pr.review' || !reviewReceipt.payload) {
    throw new Error("--review must be a pr.review receipt.");
  }
  if (mergeReceipt.kind !== 'pr.merge.decision' || !mergeReceipt.payload) {
    throw new Error("--merge must be a pr.merge.decision receipt.");
  }
  const plan = typeof flags.plan === 'string' ? await readJson(flags.plan, 'plan') : undefined;
  const payload = buildPrDossierPayload({
    repo: mergeReceipt.payload.repo,
    pr: mergeReceipt.payload.pr,
    headSha: mergeReceipt.payload.head_sha,
    verdict: mergeReceipt.payload.verdict,
    workItem: workItemRef(flags['work-item']) ?? mergeReceipt.payload.work_item ?? reviewReceipt.payload.work_item,
    plan,
    reviewReceipt: reviewReceipt as never,
    mergeDecisionReceipt: mergeReceipt as never,
  });
  const keyPath = typeof flags.key === 'string' ? flags.key : undefined;
  const keyId = typeof flags['key-id'] === 'string' ? flags['key-id'] : undefined;
  if (!keyPath || !keyId || flags['dry-run'] === true) {
    stderr.write('warning: dossier inputs were not verified (dry run)\n');
    printPayload(payload, flags, 'pr.dossier');
    return 0;
  }
  const privateKey = await readFile(keyPath, 'utf8');
  const publicKey = createPublicKey(privateKey);
  const reviewCheck = verifyPrReviewReceipt(reviewReceipt, { publicKey });
  if (!reviewCheck.ok) {
    throw new Error(`Cannot sign dossier: review receipt failed verification (${reviewCheck.reason}).`);
  }
  const mergeCheck = verifyPrMergeDecision(mergeReceipt, { publicKey });
  if (!mergeCheck.ok) {
    throw new Error(`Cannot sign dossier: merge decision receipt failed verification (${mergeCheck.reason}).`);
  }
  const receipt = signPrDossier(payload, privateKey, { keyId });
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  if (typeof flags.out === 'string') await writeFile(flags.out, text, 'utf8');
  if (flags.json) stdout.write(text);
  else {
    stdout.write(`Signed pr.dossier receipt (${receipt.key_id})\n`);
    stdout.write(`payload_sha256: ${receipt.payload_sha256}\n`);
    if (typeof flags.out === 'string') stdout.write(`Wrote ${flags.out}\n`);
  }
  return 0;
}

export async function runPrReceipt(
  positionals: string[],
  flags: Record<string, string | boolean>,
  _cwd: string,
): Promise<number> {
  const sub = positionals[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    stdout.write(RECEIPT_HELP);
    return sub ? 0 : 1;
  }
  try {
    if (sub === 'create') return await runCreate(flags);
    if (sub === 'verify') return await runVerify(flags);
    if (sub === 'dossier') return await runDossier(flags);
    stderr.write(`Unknown pr receipt command '${sub}'. Run 'dirgha pr receipt --help'.\n`);
    return 1;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
