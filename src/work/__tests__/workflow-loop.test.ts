import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyPrMergeDecision } from '../../pr/receipt.js';
import { createLocalProvider } from '../local-provider.js';
import { driveWorkflow } from '../workflow-loop.js';
import type { ForgePullRequest, WorkflowForge } from '../workflow-forge.js';
import type { WorkflowSigningKey } from '../workflow-engine.js';
import { foldWorkflowJournal, readWorkflowJournal } from '../workflow-journal.js';
import { verifyWorkTransitionReceipt, verifyWorkReviewReceipt } from '../workflow-receipt.js';
import type { CanonicalReceipt } from '../../receipts/schema.js';

const SHA = 'a'.repeat(40);
const REPO = 'Dirgha-AI/dirgha';
const PR_NUMBER = 12;

function keyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function fakeForge(pr: ForgePullRequest): WorkflowForge {
  return {
    kind: 'fake',
    async readPullRequest(repo, number) {
      return { ...pr, repo, number };
    },
  };
}

describe('workflow loop (work item → run → PR → review → merge receipt → done)', () => {
  let dir: string;
  let provider: ReturnType<typeof createLocalProvider>;
  let key: WorkflowSigningKey;
  let publicKey: string;
  let itemId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-workflow-loop-'));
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

  it('drives one item from triage to done with a signed receipt on every step', async () => {
    const openPr: ForgePullRequest = { repo: REPO, number: PR_NUMBER, state: 'open', head_sha: SHA, base: 'main' };
    const first = await driveWorkflow({
      provider,
      cwd: dir,
      itemId,
      key,
      runId: 'run-1',
      branch: 'fix-parser',
      dag: { node: 'node-7', run: 'dag-run-3' },
      forge: fakeForge(openPr),
      pullRequest: { repo: REPO, number: PR_NUMBER },
    });
    expect(first.error).toBeUndefined();
    expect(first.state).toBe('in_review');
    expect(first.steps.map((step) => step.event)).toEqual(['accept', 'start', 'submit']);
    expect((await provider.get(itemId)).status).toBe('in_review');

    const mergedPr: ForgePullRequest = { ...openPr, state: 'merged' };
    const second = await driveWorkflow({
      provider,
      cwd: dir,
      itemId,
      key,
      runId: 'run-1',
      forge: fakeForge(mergedPr),
      reviewer: { actor: { kind: 'agent', name: 'reviewer-1', model: 'kimi' }, verdict: 'approve' },
      complete: true,
      approver: 'workflow-scheduler',
    });
    expect(second.error).toBeUndefined();
    expect(second.state).toBe('done');
    expect(second.steps.map((step) => step.event)).toEqual(['review', 'merge']);
    expect((await provider.get(itemId)).status).toBe('done');

    const mergeReceipt = second.merge_decision_receipt!;
    expect(verifyPrMergeDecision(mergeReceipt, { publicKey }).ok).toBe(true);
    const mergePayload = mergeReceipt.payload as {
      schema: string;
      verdict: string;
      head_sha: string;
      work_item?: { id: string };
    };
    expect(mergePayload.schema).toBe('dirgha.pr.merge-decision/v1');
    expect(mergePayload.verdict).toBe('allow');
    expect(mergePayload.head_sha).toBe(SHA);
    expect(mergePayload.work_item?.id).toBe(itemId);

    const projection = foldWorkflowJournal(await readWorkflowJournal(dir), itemId);
    expect(projection.state).toBe('done');
    expect(projection.run?.dag_node).toBe('node-7');
    expect(projection.run?.dag_run).toBe('dag-run-3');
    expect(projection.pr?.number).toBe(PR_NUMBER);
    expect(projection.reviews[0]?.verdict).toBe('approve');
    expect(projection.merge_decision?.receipt_sha256).toBe(mergeReceipt.payload_sha256);
    expect(projection.entries.map((entry) => entry.event)).toEqual([
      'accept',
      'start',
      'submit',
      'review',
      'merge',
    ]);
    for (const entry of projection.entries) {
      expect(entry.receipt?.payload_sha256).toBeTruthy();
    }
    const transitionEntries = projection.entries.filter((entry) => entry.event !== 'review');
    for (const entry of transitionEntries) {
      const file = entry.receipt!.file!;
      const receipt = JSON.parse(await readFile(file, 'utf8')) as CanonicalReceipt;
      expect(verifyWorkTransitionReceipt(receipt, { publicKey }).ok).toBe(true);
    }
    const reviewEntry = projection.entries.find((entry) => entry.event === 'review')!;
    const reviewReceipt = JSON.parse(await readFile(reviewEntry.receipt!.file!, 'utf8')) as CanonicalReceipt;
    expect(verifyWorkReviewReceipt(reviewReceipt, { publicKey }).ok).toBe(true);
    expect(reviewReceipt.payload_sha256).toBe(reviewEntry.receipt!.payload_sha256);
  });

  it('refuses to complete a merge when the only approval is the run maker', async () => {
    const openPr: ForgePullRequest = { repo: REPO, number: PR_NUMBER, state: 'open', head_sha: SHA };
    await driveWorkflow({
      provider,
      cwd: dir,
      itemId,
      key,
      runId: 'run-1',
      forge: fakeForge(openPr),
      pullRequest: { repo: REPO, number: PR_NUMBER },
    });
    const merged = await driveWorkflow({
      provider,
      cwd: dir,
      itemId,
      key,
      runId: 'run-1',
      forge: fakeForge({ ...openPr, state: 'merged' }),
      reviewer: { actor: { kind: 'agent', name: 'run:run-1' }, verdict: 'approve' },
      complete: true,
    });
    expect(merged.state).toBe('in_review');
    expect(merged.error).toMatch(/self-review/);
    expect((await provider.get(itemId)).status).toBe('in_review');
  });

  it('stops in review when the forge has not merged the pull request yet', async () => {
    const openPr: ForgePullRequest = { repo: REPO, number: PR_NUMBER, state: 'open', head_sha: SHA };
    await driveWorkflow({
      provider,
      cwd: dir,
      itemId,
      key,
      runId: 'run-1',
      forge: fakeForge(openPr),
      pullRequest: { repo: REPO, number: PR_NUMBER },
      reviewer: { actor: { kind: 'human', name: 'salik' }, verdict: 'approve' },
      complete: true,
    });
    const stillOpen = await driveWorkflow({
      provider,
      cwd: dir,
      itemId,
      key,
      runId: 'run-1',
      forge: fakeForge(openPr),
      complete: true,
    });
    expect(stillOpen.error).toMatch(/not merged/);
    expect(stillOpen.state).toBe('in_review');
  });
});
