import { describe, expect, it } from 'vitest';
import { classifyRiskPath, formatRiskSummary, scorePrRisk } from '../risk.js';

describe('deterministic PR risk score', () => {
  it('classifies sensitive paths as high risk', () => {
    for (const path of [
      'src/auth/session.ts',
      'src/payments/checkout.ts',
      'src/billing/invoice.ts',
      'src/config/secret-store.ts',
      'src/privacy/pii-export.ts',
      'db/migrations/0042_users.sql',
      '.github/workflows/ci.yml',
      'deploy/helm/values.yaml',
      'src/safety/policy.ts',
      'app_server/gate.py',
      'crates/dirgha-run/src/gate.rs',
      'crates/lokahi-gate/src/lib.rs',
      'src/merge/gate.ts',
    ]) {
      const rule = classifyRiskPath(path);
      expect(rule.tier, path).toBe('high');
      expect(rule.weight, path).toBeGreaterThanOrEqual(20);
    }
  });

  it('keeps tests, docs and plain code cheap', () => {
    expect(classifyRiskPath('docs/auth.md').id).toBe('tests-docs');
    expect(classifyRiskPath('src/auth/__tests__/login.test.ts').id).toBe('tests-docs');
    expect(classifyRiskPath('src/widgets/button.ts').id).toBe('code');
  });

  it('scores a low-risk change as low with no path reasons for plain code only', () => {
    const risk = scorePrRisk({ files: [{ path: 'src/widgets/button.ts', additions: 10, deletions: 2 }] });
    expect(risk.tier).toBe('low');
    expect(risk.score).toBe(2);
    expect(risk.reasons).toHaveLength(0);
  });

  it('bumps medium risk for api contracts and config, and sums weights', () => {
    const risk = scorePrRisk({
      files: [
        { path: 'packages/control-plane/src/http/contract.ts' },
        { path: 'package.json' },
      ],
    });
    expect(risk.tier).toBe('medium');
    expect(risk.score).toBe(25);
    expect(risk.reasons.map((reason) => reason.id)).toEqual(['config', 'api-contract']);
  });

  it('recognizes TypeScript, ESLint and Vitest config files as medium risk', () => {
    for (const path of [
      'tsconfig.json',
      'packages/lab-sdk/tsconfig.build.json',
      'eslint.config.mjs',
      '.eslintrc.json',
      'vitest.config.ts',
      'packages/lab-sdk/vitest.workspace.ts',
      'packages/lab-sdk/vitest.workspace.json',
    ]) {
      expect(classifyRiskPath(path).id, path).toBe('config');
    }

    const risk = scorePrRisk({ files: [{ path: 'tsconfig.json' }] });
    expect(risk).toMatchObject({ tier: 'medium', score: 10 });
    expect(classifyRiskPath('fixtures/sample-package.json').id).toBe('code');
    expect(classifyRiskPath('fixtures/my-tsconfig.json').id).toBe('code');
  });

  it('accumulates high-risk paths to very_high at the score threshold', () => {
    const risk = scorePrRisk({
      files: [{ path: 'src/auth/session.ts' }, { path: 'src/payments/charge.ts' }, { path: 'src/pii/export.ts' }],
    });
    expect(risk.tier).toBe('very_high');
    expect(risk.score).toBe(85);
  });

  it('applies label rules and is independent of input order', () => {
    const files = [{ path: 'src/auth/session.ts' }, { path: 'docs/note.md' }];
    const a = scorePrRisk({ files, labels: ['security', 'chore'] });
    const b = scorePrRisk({ files: [...files].reverse(), labels: ['chore', 'security'] });
    expect(a).toEqual(b);
    expect(a.tier).toBe('high');
    expect(a.reasons.some((reason) => reason.kind === 'label' && reason.id === 'label-security')).toBe(true);

    const labelled = scorePrRisk({ files: [{ path: 'src/widgets/button.ts' }], labels: ['risk:high'] });
    expect(labelled.tier).toBe('high');
    expect(labelled.score).toBe(32);
  });

  it('counts diff size into the score without forcing high risk', () => {
    const medium = scorePrRisk({ files: [{ path: 'src/widgets/a.ts', additions: 250, deletions: 200 }] });
    expect(medium.reasons.some((reason) => reason.id === 'size-l')).toBe(true);
    expect(medium.tier).toBe('medium');
    const large = scorePrRisk({ files: [{ path: 'src/widgets/a.ts', additions: 500, deletions: 400 }] });
    expect(large.reasons.some((reason) => reason.id === 'size-xl')).toBe(true);
    expect(large.tier).toBe('medium');
  });

  it('renders a readable summary', () => {
    const risk = scorePrRisk({ files: [{ path: 'src/auth/session.ts' }] });
    expect(formatRiskSummary(risk)).toContain('high (score 30)');
    expect(formatRiskSummary(risk)).toContain('auth:src/auth/session.ts');
  });
});
