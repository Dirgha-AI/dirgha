import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import { evidenceLedgerPath } from '../../../evidence/ledger.js';

function captureOutput(): { stdout: string; stderr: string; clear(): void; restore(): void } {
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
    clear: () => {
      out.length = 0;
      err.length = 0;
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

function lastJson(text: string): unknown {
  return JSON.parse(text);
}

describe('dirgha work decide / decisions', () => {
  let dir: string;
  let output: ReturnType<typeof captureOutput>;
  let privateKeyPath: string;
  let publicKeyPath: string;
  const sub = createWorkSubcommand();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-work-decide-'));
    output = captureOutput();
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    privateKeyPath = join(dir, 'private.pem');
    publicKeyPath = join(dir, 'public.pem');
    await writeFile(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 'utf8');
    await writeFile(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'utf8');
    const created = await sub.run(['new', '--title', 'Fix parser edge case', '--description', 'Crash on empty input'], { cwd: dir });
    expect(created).toBe(0);
  });

  afterEach(async () => {
    output.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it('records a signed decision receipt and lists it', async () => {
    output.clear();
    const code = await sub.run(
      [
        'decide',
        'local-1',
        '--decision',
        'allow',
        '--reason-code',
        'triage.accept',
        '--rationale',
        'Clear reproduction and acceptance criteria.',
        '--actor',
        'salik',
        '--key',
        privateKeyPath,
        '--key-id',
        'test-key',
        '--json',
      ],
      { cwd: dir },
    );
    expect(code).toBe(0);
    const recorded = lastJson(output.stdout) as {
      receipt: { schema: string; decision: string; signature: { alg: string; kid: string } };
      summary: { workItemId: string; decision: string; reasonCode: string; actor: string; keyId: string };
      key_source: string;
    };
    expect(recorded.key_source).toBe('explicit');
    expect(recorded.receipt.schema).toBe('dirgha.decision-receipt/1');
    expect(recorded.receipt.decision).toBe('ALLOW');
    expect(recorded.receipt.signature).toMatchObject({ alg: 'Ed25519', kid: 'test-key' });
    expect(recorded.summary).toMatchObject({
      workItemId: 'local:local-1',
      decision: 'ALLOW',
      reasonCode: 'triage.accept',
      actor: 'salik',
      keyId: 'test-key',
    });

    output.clear();
    const listed = await sub.run(['decisions', '--json'], { cwd: dir });
    expect(listed).toBe(0);
    const decisions = lastJson(output.stdout) as { decisions: Array<{ workItemId: string; decision: string }> };
    expect(decisions.decisions).toHaveLength(1);
    expect(decisions.decisions[0]).toMatchObject({ workItemId: 'local:local-1', decision: 'ALLOW' });

    output.clear();
    const byBare = await sub.run(['decisions', '--item', 'local-1', '--json'], { cwd: dir });
    expect(byBare).toBe(0);
    expect((lastJson(output.stdout) as { decisions: unknown[] }).decisions).toHaveLength(1);

    output.clear();
    const duplicate = await sub.run(
      [
        'decide',
        'local-1',
        '--decision',
        'allow',
        '--reason-code',
        'triage.accept',
        '--key',
        privateKeyPath,
        '--key-id',
        'test-key',
      ],
      { cwd: dir },
    );
    expect(duplicate).toBe(1);
    expect(output.stderr).toContain('receipt already exists');
  });

  it('verifies receipts offline and fails closed on tampering', async () => {
    output.clear();
    const decideCode = await sub.run(
      [
        'decide',
        'local-1',
        '--decision',
        'escalate',
        '--reason-code',
        'priority.needs-owner',
        '--rationale',
        'Conflicts with the release freeze.',
        '--key',
        privateKeyPath,
        '--key-id',
        'test-key',
        '--json',
      ],
      { cwd: dir },
    );
    expect(decideCode, output.stderr).toBe(0);
    output.clear();
    const verified = await sub.run(
      ['decisions', '--item', 'local:local-1', '--decision', 'escalate', '--verify', '--public-key', publicKeyPath, '--json'],
      { cwd: dir },
    );
    expect(verified).toBe(0);
    const ok = lastJson(output.stdout) as { verification: { ok: boolean; verified: number; failures: unknown[] } };
    expect(ok.verification).toEqual({ ok: true, verified: 1, failures: [] });

    const ledgerPath = evidenceLedgerPath(dir);
    const ledgerText = await readFile(ledgerPath, 'utf8');
    expect(ledgerText).toContain('"decision":"ESCALATE"');
    await writeFile(ledgerPath, ledgerText.replace('"decision":"ESCALATE"', '"decision":"ALLOW"'), 'utf8');

    output.clear();
    const tampered = await sub.run(['decisions', '--verify', '--public-key', publicKeyPath, '--json'], { cwd: dir });
    expect(tampered).toBe(1);
    const bad = lastJson(output.stdout) as { verification: { ok: boolean; verified: number; failures: Array<{ index: number }> } };
    expect(bad.verification.ok).toBe(false);
    expect(bad.verification.verified).toBe(0);
    expect(bad.verification.failures).toHaveLength(1);
    expect(bad.verification.failures[0].index).toBe(0);
  });

  it('rejects invalid decisions and missing reason codes', async () => {
    const badDecision = await sub.run(
      ['decide', 'local-1', '--decision', 'maybe', '--reason-code', 'triage.accept', '--key', privateKeyPath, '--key-id', 'k'],
      { cwd: dir },
    );
    expect(badDecision).toBe(1);
    expect(output.stderr).toContain('--decision');
    output.clear();

    const noReason = await sub.run(
      ['decide', 'local-1', '--decision', 'allow', '--key', privateKeyPath, '--key-id', 'k'],
      { cwd: dir },
    );
    expect(noReason).toBe(1);
    expect(output.stderr).toContain('--reason-code');
    output.clear();

    const badFilter = await sub.run(['decisions', '--decision', 'nope'], { cwd: dir });
    expect(badFilter).toBe(1);
    expect(output.stderr).toContain('--decision must be one of');
  });
});
