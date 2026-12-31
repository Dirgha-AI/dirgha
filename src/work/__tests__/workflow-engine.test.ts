import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyPrMergeDecision } from '../../pr/receipt.js';
import { createLocalProvider } from '../local-provider.js';
import {
  applyWorkflowTransition,
  recordWorkflowReview,
  signWorkflowMergeDecision,
  type WorkflowSigningKey,
} from '../workflow-engine.js';
import { foldWorkflowJournal, readWorkflowJournal } from '../workflow-journal.js';
import {
  verifyWorkReviewReceipt,
  verifyWorkTransitionReceipt,
} from '../workflow-receipt.js';
import type { WorkflowActor } from '../state-machine.js';
import type { CanonicalReceipt } from '../../receipts/schema.js';

const SHA = 'a'.repeat(40);

function keyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const HUMAN: WorkflowActor = { kind: 'human', name: 'salik' };
const MAKER: WorkflowActor = { kind: 'agent', name: 'maker-1' };
const REVIEWER: WorkflowActor = { kind: 'agent', name: 'reviewer-1' };
const SCHEDULER: WorkflowActor = { kind: 'dag', name: 'workflow-scheduler' };
const RUN = { id: 'run-1', actor: MAKER };
const PR = { repo: 'Dirgha-AI/dirgha', number: 12, head_sha: SHA };

describe('workflow engine', () => {
  let dir: string;
  let provider: ReturnType<typeof createLocalProvider>;
  let key: WorkflowSigningKey;
  let publicKey: string;
  let itemId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-workflow-'));
    provider = createLocalProvider({ cwd: dir });
    const pair = keyPair();
    key = { privateKey: pair.privateKey, keyId: 'test-key' };
    publicKey = pair.publicKey;
    const created = await provider.create({
      title: 'Fix parser',
      description: 'Trailing commas break.\n\n## Acceptance criteria\n- trailing commas parse\n',
      status: 'triage',
    });
    itemId = created.id;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('dry-runs a transition without writing a receipt, journal entry or tracker state', async () => {
    const result = await applyWorkflowTransition({
      provider,
      cwd: dir,
      itemId,
      event: 'accept',
      actor: SCHEDULER,
      key,
    });
    expect(result.dry_run).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.evaluation.allowed).toBe(true);
    expect(result.evaluation.to).toBe('planned');
    expect((await provider.get(itemId)).status).toBe('triage');
    expect(await readWorkflowJournal(dir)).toEqual([]);
  });

  it('writes a chained signed receipt and mirrors the state into the connector on every transition', async () => {
    const accept = await applyWorkflowTransition({
      provider,
      cwd: dir,
      itemId,
      event: 'accept',
      actor: SCHEDULER,
      key,
      apply: true,
    });
    expect(accept.applied).toBe(true);
    expect((await provider.get(itemId)).status).toBe('planned');
    expect(accept.receipt).toBeDefined();
    expect(accept.receipt_file).toBeDefined();
    expect(verifyWorkTransitionReceipt(accept.receipt, { publicKey }).ok).toBe(true);

    const start = await applyWorkflowTransition({
      provider,
      cwd: dir,
      itemId,
      event: 'start',
      actor: MAKER,
      run: RUN,
      key,
      apply: true,
    });
    expect(start.applied).toBe(true);
    expect((await provider.get(itemId)).status).toBe('in_progress');
    expect((start.receipt!.payload as { previous_receipt_sha256?: string }).previous_receipt_sha256).toBe(
      accept.receipt!.payload_sha256,
    );

    const submit = await applyWorkflowTransition({
      provider,
      cwd: dir,
      itemId,
      event: 'submit',
      actor: MAKER,
      pr: PR,
      key,
      apply: true,
    });
    expect(submit.applied).toBe(true);
    expect((await provider.get(itemId)).status).toBe('in_review');

    const review = await recordWorkflowReview({
      provider,
      cwd: dir,
      itemId,
      reviewer: REVIEWER,
      verdict: 'approve',
      headSha: SHA,
      key,
      apply: true,
    });
    expect(review.recorded).toBe(true);
    expect(verifyWorkReviewReceipt(review.receipt, { publicKey }).ok).toBe(true);

    const mergeReceipt = signWorkflowMergeDecision({
      workItem: { id: itemId, source: 'local', external_id: 'local-1' },
      repo: PR.repo,
      pr: PR.number,
      headSha: PR.head_sha,
      base: 'main',
      verdict: 'allow',
      gates: [
        { id: 'review.approved', status: 'pass', detail: 'reviewer-1 approved' },
        { id: 'ci', status: 'pass', detail: 'exact head green' },
      ],
      approver: 'workflow-scheduler',
      key,
    });
    expect(verifyPrMergeDecision(mergeReceipt, { publicKey }).ok).toBe(true);

    const merge = await applyWorkflowTransition({
      provider,
      cwd: dir,
      itemId,
      event: 'merge',
      actor: SCHEDULER,
      mergeDecision: {
        verdict: 'allow',
        head_sha: SHA,
        repo: PR.repo,
        pr: PR.number,
        receipt_sha256: mergeReceipt.payload_sha256,
      },
      key,
      apply: true,
    });
    expect(merge.applied).toBe(true);
    expect(merge.evaluation.to).toBe('done');
    expect((await provider.get(itemId)).status).toBe('done');

    const projection = foldWorkflowJournal(await readWorkflowJournal(dir), itemId);
    expect(projection.state).toBe('done');
    expect(projection.run?.id).toBe('run-1');
    expect(projection.pr?.number).toBe(12);
    expect(projection.reviews).toHaveLength(1);
    expect(projection.merge_decision?.receipt_sha256).toBe(mergeReceipt.payload_sha256);
    expect(projection.entries).toHaveLength(5);
    expect(projection.last_receipt_sha256).toBe(merge.receipt!.payload_sha256);

    const stored: CanonicalReceipt = JSON.parse(await readFile(merge.receipt_file!, 'utf8')) as CanonicalReceipt;
    expect(stored.payload_sha256).toBe(merge.receipt!.payload_sha256);
    expect(verifyWorkTransitionReceipt(stored, { publicKey }).ok).toBe(true);
  });

  it('refuses merge on a self-review and writes nothing', async () => {
    await applyWorkflowTransition({ provider, cwd: dir, itemId, event: 'accept', actor: HUMAN, key, apply: true });
    await applyWorkflowTransition({ provider, cwd: dir, itemId, event: 'start', actor: MAKER, run: RUN, key, apply: true });
    await applyWorkflowTransition({ provider, cwd: dir, itemId, event: 'submit', actor: MAKER, pr: PR, key, apply: true });
    await recordWorkflowReview({
      provider,
      cwd: dir,
      itemId,
      reviewer: MAKER,
      verdict: 'approve',
      headSha: SHA,
      key,
      apply: true,
    });
    const refused = await applyWorkflowTransition({
      provider,
      cwd: dir,
      itemId,
      event: 'merge',
      actor: SCHEDULER,
      mergeDecision: { verdict: 'allow', head_sha: SHA, repo: PR.repo, pr: PR.number },
      key,
      apply: true,
    });
    expect(refused.applied).toBe(false);
    expect(refused.evaluation.code).toBe('guard_failed');
    expect(refused.evaluation.guards.find((guard) => guard.id === 'reviewer_independent')?.passed).toBe(false);
    expect((await provider.get(itemId)).status).toBe('in_review');
  });

  it('rejects a tampered receipt and a receipt with the wrong payload schema', async () => {
    const accepted = await applyWorkflowTransition({
      provider,
      cwd: dir,
      itemId,
      event: 'accept',
      actor: HUMAN,
      key,
      apply: true,
    });
    const receipt = accepted.receipt!;
    const tampered = {
      ...receipt,
      payload: { ...receipt.payload, to: 'done' },
    };
    expect(verifyWorkTransitionReceipt(tampered, { publicKey }).ok).toBe(false);

    const reviewLike = { ...accepted.receipt!, kind: 'work.transition' };
    expect(verifyWorkReviewReceipt(reviewLike, { publicKey }).ok).toBe(false);
  });
});
