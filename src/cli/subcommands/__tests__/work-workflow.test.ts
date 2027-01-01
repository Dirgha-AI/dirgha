import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import { createLocalProvider } from '../../../work/index.js';
import { buildPrMergeDecisionPayload, signPrMergeDecision } from '../../../pr/receipt.js';

const SHA = 'a'.repeat(40);

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

describe('dirgha work workflow state-machine CLI', () => {
  let directory: string;
  let itemId: string;
  let keyFile: string;
  let pubFile: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-workflow-cli-'));
    const provider = createLocalProvider({ cwd: directory });
    const created = await provider.create({
      title: 'Fix parser',
      description: 'Trailing commas break.\n\n## Acceptance criteria\n- trailing commas parse\n',
      status: 'triage',
    });
    itemId = created.id;
    const pair = generateKeyPairSync('ed25519');
    keyFile = join(directory, 'private.pem');
    pubFile = join(directory, 'public.pem');
    await writeFile(keyFile, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 'utf8');
    await writeFile(pubFile, pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const cap = captureOutput();
    try {
      const cmd = createWorkSubcommand();
      const code = await cmd.run(args, { cwd: directory });
      return { code, stdout: cap.stdout, stderr: cap.stderr };
    } finally {
      cap.restore();
    }
  }

  it('prints the state machine with states, actors and required receipts', async () => {
    const result = await run(['states', '--json']);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      states: string[];
      transitions: Array<{ event: string; receipt: string; actors: string[] }>;
    };
    expect(parsed.states).toEqual(['triage', 'planned', 'in_progress', 'in_review', 'done', 'canceled']);
    expect(parsed.transitions.some((entry) => entry.event === 'merge' && entry.receipt === 'required')).toBe(true);
    expect(parsed.transitions.find((entry) => entry.event === 'start')?.actors).toContain('dag');
  });

  it('evaluates a transition dry-run, then applies it with a signed receipt', async () => {
    const dry = await run([
      'transition',
      itemId,
      '--event',
      'accept',
      '--actor-kind',
      'dag',
      '--actor',
      'workflow-scheduler',
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--json',
    ]);
    expect(dry.code).toBe(0);
    const dryJson = JSON.parse(dry.stdout) as { applied: boolean; dry_run: boolean; evaluation: { allowed: boolean; to: string } };
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.applied).toBe(false);
    expect(dryJson.evaluation.to).toBe('planned');

    const applied = await run([
      'transition',
      itemId,
      '--event',
      'accept',
      '--actor-kind',
      'dag',
      '--actor',
      'workflow-scheduler',
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--apply',
      '--json',
    ]);
    expect(applied.code).toBe(0);
    const appliedJson = JSON.parse(applied.stdout) as {
      applied: boolean;
      state: string;
      receipt: { payload_sha256: string; kind: string };
      receipt_file: string;
    };
    expect(appliedJson.applied).toBe(true);
    expect(appliedJson.state).toBe('planned');
    expect(appliedJson.receipt.kind).toBe('work.transition');
    const stored = JSON.parse(await readFile(appliedJson.receipt_file, 'utf8')) as { payload_sha256: string };
    expect(stored.payload_sha256).toBe(appliedJson.receipt.payload_sha256);

    const start = await run([
      'transition',
      itemId,
      '--event',
      'start',
      '--actor-kind',
      'agent',
      '--actor',
      'maker-1',
      '--run-id',
      'run-1',
      '--branch',
      'fix-parser',
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--apply',
      '--json',
    ]);
    expect(start.code).toBe(0);
    expect((JSON.parse(start.stdout) as { state: string }).state).toBe('in_progress');

    const submit = await run([
      'transition',
      itemId,
      '--event',
      'submit',
      '--actor-kind',
      'agent',
      '--actor',
      'maker-1',
      '--pr',
      '12',
      '--repo',
      'Dirgha-AI/dirgha',
      '--head-sha',
      SHA,
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--apply',
      '--json',
    ]);
    expect(submit.code).toBe(0);
    expect((JSON.parse(submit.stdout) as { state: string }).state).toBe('in_review');

    const refused = await run([
      'transition',
      itemId,
      '--event',
      'merge',
      '--actor-kind',
      'dag',
      '--actor',
      'workflow-scheduler',
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--apply',
      '--json',
    ]);
    expect(refused.code).toBe(1);
    const refusedJson = JSON.parse(refused.stdout) as { evaluation: { allowed: boolean; code: string } };
    expect(refusedJson.evaluation.allowed).toBe(false);
    expect(refusedJson.evaluation.code).toBe('guard_failed');
  });

  it('satisfies the merge guard from a signed pr.merge.decision receipt', async () => {
    await run(['transition', itemId, '--event', 'accept', '--actor-kind', 'human', '--actor', 'salik', '--key', keyFile, '--key-id', 'k1', '--apply']);
    await run(['transition', itemId, '--event', 'start', '--actor-kind', 'agent', '--actor', 'maker-1', '--run-id', 'run-1', '--key', keyFile, '--key-id', 'k1', '--apply']);
    await run([
      'transition', itemId, '--event', 'submit', '--actor-kind', 'agent', '--actor', 'maker-1',
      '--pr', '12', '--repo', 'Dirgha-AI/dirgha', '--head-sha', SHA, '--key', keyFile, '--key-id', 'k1', '--apply',
    ]);
    await run([
      'review', itemId, '--verdict', 'approve', '--reviewer', 'reviewer-1', '--head-sha', SHA,
      '--key', keyFile, '--key-id', 'k1', '--apply',
    ]);

    const writeReceipt = async (headSha: string, name: string): Promise<string> => {
      const receipt = signPrMergeDecision(
        buildPrMergeDecisionPayload({
          repo: 'Dirgha-AI/dirgha',
          pr: 12,
          headSha,
          base: 'main',
          verdict: 'allow',
          gates: [{ id: 'ci-fast', status: 'pass', detail: 'green at head' }],
        }),
        await readFile(keyFile, 'utf8'),
        { keyId: 'k1' },
      );
      const path = join(directory, name);
      await writeFile(path, JSON.stringify(receipt), 'utf8');
      return path;
    };

    const wrongHead = await writeReceipt('b'.repeat(40), 'wrong-head.json');
    const refused = await run([
      'transition', itemId, '--event', 'merge', '--actor-kind', 'dag', '--actor', 'workflow-scheduler',
      '--merge-decision', wrongHead, '--public-key', pubFile, '--key', keyFile, '--key-id', 'k1', '--apply', '--json',
    ]);
    expect(refused.code).toBe(1);
    const refusedJson = JSON.parse(refused.stdout) as { evaluation: { allowed: boolean; guards: Array<{ id: string; passed: boolean }> } };
    expect(refusedJson.evaluation.allowed).toBe(false);
    expect(refusedJson.evaluation.guards.find((guard) => guard.id === 'merge_decision_allow')?.passed).toBe(false);

    const allow = await writeReceipt(SHA, 'allow.json');
    const merged = await run([
      'transition', itemId, '--event', 'merge', '--actor-kind', 'dag', '--actor', 'workflow-scheduler',
      '--merge-decision', allow, '--public-key', pubFile, '--key', keyFile, '--key-id', 'k1', '--apply', '--json',
    ]);
    expect(merged.code, merged.stderr).toBe(0);
    const mergedJson = JSON.parse(merged.stdout) as {
      applied: boolean;
      state: string;
      receipt: { kind: string };
      entry: { merge_decision: { verdict: string; head_sha: string; receipt_sha256: string } };
    };
    expect(mergedJson.applied).toBe(true);
    expect(mergedJson.state).toBe('done');
    expect(mergedJson.receipt.kind).toBe('work.transition');
    expect(mergedJson.entry.merge_decision).toMatchObject({ verdict: 'allow', head_sha: SHA });
    expect(mergedJson.entry.merge_decision.receipt_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a tampered merge-decision receipt', async () => {
    const receipt = signPrMergeDecision(
      buildPrMergeDecisionPayload({
        repo: 'Dirgha-AI/dirgha', pr: 12, headSha: SHA, base: 'main', verdict: 'allow',
        gates: [{ id: 'ci-fast', status: 'pass', detail: 'green' }],
      }),
      await readFile(keyFile, 'utf8'),
      { keyId: 'k1' },
    );
    const tampered = join(directory, 'tampered.json');
    receipt.payload.verdict = 'refuse';
    await writeFile(tampered, JSON.stringify(receipt), 'utf8');
    const result = await run([
      'transition', itemId, '--event', 'merge', '--actor-kind', 'dag', '--actor', 'workflow-scheduler',
      '--merge-decision', tampered, '--public-key', pubFile, '--key', keyFile, '--key-id', 'k1',
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--merge-decision receipt failed verification');
  });

  it('records a signed review and verifies the whole journal offline', async () => {
    await run(['transition', itemId, '--event', 'accept', '--actor-kind', 'human', '--actor', 'salik', '--key', keyFile, '--key-id', 'k1', '--apply']);
    await run(['transition', itemId, '--event', 'start', '--actor-kind', 'agent', '--actor', 'maker-1', '--run-id', 'run-1', '--key', keyFile, '--key-id', 'k1', '--apply']);
    await run([
      'transition',
      itemId,
      '--event',
      'submit',
      '--actor-kind',
      'agent',
      '--actor',
      'maker-1',
      '--pr',
      '12',
      '--repo',
      'Dirgha-AI/dirgha',
      '--head-sha',
      SHA,
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--apply',
    ]);

    const review = await run([
      'review',
      itemId,
      '--verdict',
      'approve',
      '--reviewer',
      'reviewer-1',
      '--head-sha',
      SHA,
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--apply',
      '--json',
    ]);
    expect(review.code).toBe(0);
    expect((JSON.parse(review.stdout) as { recorded: boolean }).recorded).toBe(true);

    const history = await run(['history', itemId, '--verify', '--public-key', pubFile, '--json']);
    expect(history.code).toBe(0);
    const parsed = JSON.parse(history.stdout) as {
      state: string;
      tracker_status: string;
      verification: { ok: boolean; verified: number };
      journal: { entries: unknown[] };
    };
    expect(parsed.state).toBe('in_review');
    expect(parsed.tracker_status).toBe('in_review');
    expect(parsed.verification.ok).toBe(true);
    expect(parsed.verification.verified).toBe(4);
    expect(parsed.journal.entries).toHaveLength(4);
  });

  it('refuses an unknown event and a review on an item that is not in review', async () => {
    const badEvent = await run([
      'transition',
      itemId,
      '--event',
      'teleport',
      '--actor-kind',
      'human',
      '--actor',
      'salik',
      '--key',
      keyFile,
      '--key-id',
      'k1',
    ]);
    expect(badEvent.code).toBe(1);
    expect(badEvent.stderr).toContain('--event');

    const badReview = await run([
      'review',
      itemId,
      '--verdict',
      'approve',
      '--reviewer',
      'reviewer-1',
      '--key',
      keyFile,
      '--key-id',
      'k1',
      '--apply',
    ]);
    expect(badReview.code).toBe(1);
    expect(badReview.stderr).toContain('in_review');
  });
});
