import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvidenceLedger } from '../../evidence/ledger.js';
import {
  WORK_DECISION_POLICY_KIND,
  buildWorkDecisionReceiptInput,
  isWorkDecisionReceipt,
  listWorkDecisions,
  recordWorkDecision,
  verifyWorkDecisionReceipt,
  verifyWorkDecisions,
  workDecisionActionDigest,
  workDecisionSummary,
  type WorkDecisionInput,
} from '../decisions.js';

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const BASE: WorkDecisionInput = {
  actionId: 'triage:local-1:2026-12-27',
  workItemId: 'local-1',
  decision: 'ALLOW',
  reasonCode: 'triage.accept',
  rationale: 'Reproducible crash with a clear acceptance criterion.',
  proposedAction: 'Move local-1 to in_progress and assign to Dirgha',
  actor: 'salik',
  issuedAt: '2026-12-27T13:00:00.000Z',
};

describe('work decision receipt input', () => {
  it('digests the proposed action deterministically with JCS + SHA-256', () => {
    const digest = workDecisionActionDigest(BASE);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(workDecisionActionDigest({ ...BASE })).toBe(digest);
    expect(workDecisionActionDigest({ ...BASE, proposedAction: 'Defer local-1' })).not.toBe(digest);
    expect(workDecisionActionDigest({ ...BASE, workItemId: 'local-2' })).not.toBe(digest);
  });

  it('builds a canonical receipt input with the work.decision policy block', () => {
    const input = buildWorkDecisionReceiptInput(BASE);
    expect(input.actionId).toBe(BASE.actionId);
    expect(input.actionDigest).toBe(workDecisionActionDigest(BASE));
    expect(input.decision).toBe('ALLOW');
    expect(input.reasonCode).toBe('triage.accept');
    expect(input.issuer).toBeUndefined();
    expect(input.policy).toEqual({
      kind: WORK_DECISION_POLICY_KIND,
      workItemId: 'local-1',
      actor: 'salik',
      rationale: BASE.rationale,
      proposedAction: BASE.proposedAction,
    });
    expect(input.approvals).toEqual([]);
    expect(input.obligations).toEqual([]);
    expect(input.evidenceRefs).toEqual([]);
  });

  it('merges extra policy fields and defaults the actor to dirgha', () => {
    const input = buildWorkDecisionReceiptInput({
      ...BASE,
      actor: undefined,
      rationale: undefined,
      policy: { team: 'ENG', priority: 2 },
    });
    expect(input.policy).toEqual({
      team: 'ENG',
      priority: 2,
      kind: WORK_DECISION_POLICY_KIND,
      workItemId: 'local-1',
      actor: 'dirgha',
      proposedAction: BASE.proposedAction,
    });
  });

  it('rejects missing identifiers, empty reason codes and unknown decisions', () => {
    expect(() => buildWorkDecisionReceiptInput({ ...BASE, actionId: ' ' })).toThrow(/actionId/);
    expect(() => buildWorkDecisionReceiptInput({ ...BASE, workItemId: '' })).toThrow(/workItemId/);
    expect(() => buildWorkDecisionReceiptInput({ ...BASE, reasonCode: '' })).toThrow(/reasonCode/);
    expect(() =>
      buildWorkDecisionReceiptInput({ ...BASE, decision: 'MAYBE' as unknown as WorkDecisionInput['decision'] }),
    ).toThrow(/ALLOW, DENY, INDETERMINATE, ESCALATE/);
  });
});

describe('work decision ledger', () => {
  let dir: string;
  let ledger: EvidenceLedger;
  const keys = keyPair();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-work-decisions-'));
    ledger = new EvidenceLedger(join(dir, 'ledger.jsonl'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('records a signed receipt that verifies offline and detects tampering', async () => {
    const receipt = await recordWorkDecision(ledger, BASE, {
      privateKey: keys.privateKey,
      keyId: 'test-key',
    });
    expect(receipt.schema).toBe('dirgha.decision-receipt/1');
    expect(receipt.signature?.alg).toBe('Ed25519');
    expect(receipt.signature?.kid).toBe('test-key');
    expect(receipt.issuer).toMatch(/^key:sha256:[a-f0-9]{64}$/);
    expect(receipt.receiptId).toMatch(/^work-decision-[a-f0-9]{24}$/);
    expect(isWorkDecisionReceipt(receipt)).toBe(true);

    const verified = verifyWorkDecisionReceipt(receipt, keys.publicKey);
    expect(verified).toEqual({ ok: true, errors: [] });

    const tampered = { ...receipt, decision: 'DENY' as const };
    const failed = verifyWorkDecisionReceipt(tampered, keys.publicKey);
    expect(failed.ok).toBe(false);
    expect(failed.errors.length).toBeGreaterThan(0);

    const wrongKey = keyPair();
    expect(verifyWorkDecisionReceipt(receipt, wrongKey.publicKey).ok).toBe(false);
  });

  it('lists only work decisions and filters by item and decision', async () => {
    await recordWorkDecision(ledger, BASE, { privateKey: keys.privateKey, keyId: 'k' });
    await recordWorkDecision(
      ledger,
      { ...BASE, actionId: 'priority:local-1', decision: 'ESCALATE', reasonCode: 'priority.needs-owner' },
      { privateKey: keys.privateKey, keyId: 'k' },
    );
    await recordWorkDecision(
      ledger,
      { ...BASE, actionId: 'triage:local-2', workItemId: 'local-2', decision: 'DENY', reasonCode: 'triage.duplicate' },
      { privateKey: keys.privateKey, keyId: 'k' },
    );
    await ledger.append(
      {
        receiptId: 'policy-other-1',
        actionId: 'policy:other',
        actionDigest: `sha256:${'a'.repeat(64)}`,
        decision: 'ALLOW',
        reasonCode: 'policy.allow',
        policy: { kind: 'policy.check' },
      },
      keys.privateKey,
      'k',
    );

    const all = await listWorkDecisions(ledger);
    expect(all).toHaveLength(3);
    expect(all.every(isWorkDecisionReceipt)).toBe(true);

    const item1 = await listWorkDecisions(ledger, { workItemId: 'local-1' });
    expect(item1.map((receipt) => receipt.actionId)).toEqual(['triage:local-1:2026-12-27', 'priority:local-1']);

    const denied = await listWorkDecisions(ledger, { decision: 'DENY' });
    expect(denied.map((receipt) => receipt.actionId)).toEqual(['triage:local-2']);

    const combined = await listWorkDecisions(ledger, { workItemId: 'local-1', decision: 'ESCALATE' });
    expect(combined.map((receipt) => receipt.actionId)).toEqual(['priority:local-1']);
  });

  it('matches a bare item id through the recorded external id', async () => {
    await recordWorkDecision(
      ledger,
      { ...BASE, workItemId: 'local:local-1', workItemExternalId: 'local-1' },
      { privateKey: keys.privateKey, keyId: 'k' },
    );
    const byBare = await listWorkDecisions(ledger, { workItemId: 'local-1' });
    expect(byBare).toHaveLength(1);
    const byPrefixed = await listWorkDecisions(ledger, { workItemId: 'local:local-1' });
    expect(byPrefixed).toHaveLength(1);
    expect(workDecisionSummary(byBare[0]!).workItemExternalId).toBe('local-1');
  });

  it('summarises receipts for CLI output', async () => {
    const receipt = await recordWorkDecision(ledger, BASE, { privateKey: keys.privateKey, keyId: 'k' });
    expect(workDecisionSummary(receipt)).toMatchObject({
      actionId: BASE.actionId,
      workItemId: 'local-1',
      decision: 'ALLOW',
      reasonCode: 'triage.accept',
      rationale: BASE.rationale,
      proposedAction: BASE.proposedAction,
      actor: 'salik',
      issuedAt: BASE.issuedAt,
      keyId: 'k',
    });
  });

  it('verifies a batch and reports failures by index', async () => {
    const first = await recordWorkDecision(ledger, BASE, { privateKey: keys.privateKey, keyId: 'k' });
    const second = await recordWorkDecision(
      ledger,
      { ...BASE, actionId: 'triage:local-2', workItemId: 'local-2' },
      { privateKey: keys.privateKey, keyId: 'k' },
    );
    const ok = verifyWorkDecisions([first, second], keys.publicKey);
    expect(ok).toEqual({ ok: true, verified: 2, failures: [] });

    const tampered = { ...second, reasonCode: 'triage.rejected' };
    const bad = verifyWorkDecisions([first, tampered], keys.publicKey);
    expect(bad.ok).toBe(false);
    expect(bad.verified).toBe(1);
    expect(bad.failures).toHaveLength(1);
    expect(bad.failures[0].index).toBe(1);
    expect(bad.failures[0].receiptId).toBe(second.receiptId ?? null);
    expect(bad.failures[0].errors.length).toBeGreaterThan(0);
  });
});
