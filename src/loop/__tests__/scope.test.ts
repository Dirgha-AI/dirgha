import { describe, expect, it } from 'vitest';
import {
  classifyChanges,
  detectVersionBump,
  globsOverlap,
  isFounderGatePath,
  matchesGlob,
  parseScopeFromText,
  parseTicketScope,
  scopesOverlap,
} from '../scope.js';

describe('loop scope globs', () => {
  it('matches ** across directories and * within one segment', () => {
    expect(matchesGlob('src/work/agent.ts', 'src/work/**')).toBe(true);
    expect(matchesGlob('src/work/__tests__/a.test.ts', 'src/work/**')).toBe(true);
    expect(matchesGlob('src/pr/ship.ts', 'src/work/**')).toBe(false);
    expect(matchesGlob('docs/work-items.md', 'docs/*.md')).toBe(true);
    expect(matchesGlob('docs/sub/work-items.md', 'docs/*.md')).toBe(false);
    expect(matchesGlob('src/keys/keychain.ts', '**/keychain*')).toBe(true);
    expect(matchesGlob('keychain.ts', '**/keychain*')).toBe(true);
  });

  it('detects overlapping scopes conservatively', () => {
    expect(globsOverlap('src/work/**', 'src/work/agent.ts')).toBe(true);
    expect(globsOverlap('src/work/**', 'src/pr/**')).toBe(false);
    expect(globsOverlap('src/cli/subcommands/work.ts', 'src/cli/subcommands/loop.ts')).toBe(false);
    expect(globsOverlap('docs/*.md', 'docs/work-items.md')).toBe(true);
    expect(globsOverlap('**', 'src/anything.ts')).toBe(true);
    expect(scopesOverlap(['src/work/**'], ['src/pr/**', 'src/work/agent.ts'])).toBe(true);
    expect(scopesOverlap(['src/work/**'], ['src/pr/**'])).toBe(false);
    expect(scopesOverlap([], ['src/work/**'])).toBe(true);
  });

  it('flags founder-gate paths', () => {
    expect(isFounderGatePath('.github/workflows/publish.yml')).toBe(true);
    expect(isFounderGatePath('.github/workflows/ci-fast.yml')).toBe(true);
    expect(isFounderGatePath('.github/workflows/auto-merge.yml')).toBe(true);
    expect(isFounderGatePath('src/safety/policy.ts')).toBe(true);
    expect(isFounderGatePath('crates/lokahi-gate/src/lib.rs')).toBe(true);
    expect(isFounderGatePath('src/auth/keystore.ts')).toBe(true);
    expect(isFounderGatePath('src/security/builtin-secret-scanner.ts')).toBe(true);
    expect(isFounderGatePath('scripts/setup-auto-merge.sh')).toBe(true);
    expect(isFounderGatePath('src/merge/gate.ts')).toBe(true);
    expect(isFounderGatePath('src/work/agent.ts')).toBe(false);
    expect(isFounderGatePath('docs/work-items.md')).toBe(false);
    expect(isFounderGatePath('src/loop/scope.ts')).toBe(false);
  });

  it('detects version bumps in a diff', () => {
    const diff = [
      'diff --git a/package.json b/package.json',
      '--- a/package.json',
      '+++ b/package.json',
      '-  "version": "2.2.9",',
      '+  "version": "2.3.0",',
    ].join('\n');
    expect(detectVersionBump(diff)).toHaveLength(2);
    const cargo = ['diff --git a/Cargo.toml b/Cargo.toml', '-version = "0.1.0"', '+version = "0.2.0"'].join('\n');
    expect(detectVersionBump(cargo)).toHaveLength(2);
    const other = ['diff --git a/src/a.ts b/src/a.ts', '-const version = "1";', '+const version = "2";'].join('\n');
    expect(detectVersionBump(other)).toEqual([]);
  });

  it('classifies blast radius, tests and risk', () => {
    const small = classifyChanges([
      { path: 'src/work/agent.ts', additions: 10, deletions: 2 },
      { path: 'src/work/__tests__/agent.test.ts', additions: 20, deletions: 0 },
    ]);
    expect(small.founderGate).toBe(false);
    expect(small.risk).toBe('low');
    expect(small.testsChanged).toBe(true);
    expect(small.testsRequired).toBe(false);

    const missingTests = classifyChanges([{ path: 'src/work/agent.ts', additions: 5, deletions: 0 }]);
    expect(missingTests.testsRequired).toBe(true);

    const docsOnly = classifyChanges([{ path: 'docs/work-items.md', additions: 30, deletions: 0 }]);
    expect(docsOnly.logicChanged).toBe(false);
    expect(docsOnly.testsRequired).toBe(false);

    const big = classifyChanges(
      Array.from({ length: 16 }, (_, index) => ({ path: `src/file-${index}.ts`, additions: 10, deletions: 0 })),
    );
    expect(big.founderGate).toBe(true);
    expect(big.blastRadius.exceeds).toBe(true);
    expect(big.risk).toBe('high');

    const fixturesIgnored = classifyChanges([
      { path: 'fixtures/big.json', additions: 5000, deletions: 0 },
      { path: 'src/a.ts', additions: 5, deletions: 0 },
    ]);
    expect(fixturesIgnored.blastRadius.files).toBe(1);
    expect(fixturesIgnored.blastRadius.exceeds).toBe(false);
  });

  it('parses declared scope and ticket metadata', () => {
    const description = [
      'Fix the thing.',
      '',
      '## Scope',
      '- `src/cli/subcommands/work.ts`',
      '- src/cli/subcommands/__tests__/**',
      '',
      '## Acceptance criteria',
      '- works',
    ].join('\n');
    expect(parseScopeFromText(description)).toEqual([
      'src/cli/subcommands/work.ts',
      'src/cli/subcommands/__tests__/**',
    ]);
    const scope = parseTicketScope({
      labels: ['auto-merge', 'risk:low', 'scope:CHANGELOG.md'],
      description,
    });
    expect(scope.paths).toContain('CHANGELOG.md');
    expect(scope.paths).toContain('src/cli/subcommands/work.ts');
    expect(scope.risk).toBe('low');
    expect(scope.autoMerge).toBe(true);
    expect(scope.founderGate).toBe(false);

    const gated = parseTicketScope({ labels: ['auto-merge', 'founder-gate'], description });
    expect(gated.founderGate).toBe(true);
    expect(gated.autoMerge).toBe(false);
    expect(gated.risk).toBe('high');
  });
});
