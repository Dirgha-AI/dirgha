import { mkdirSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyUninstallPlan,
  checkLatestVersion,
  normalizeUpgradeTarget,
  planUninstall,
  upgradeSpec,
} from '../update.js';

const roots: string[] = [];

function homeWithState(): string {
  const home = mkdtempSync(join(tmpdir(), 'dirgha-uninstall-'));
  roots.push(home);
  const root = join(home, '.dirgha');
  mkdirSync(join(root, 'sessions'), { recursive: true });
  writeFileSync(join(root, 'config.json'), '{}');
  writeFileSync(join(root, 'config.jsonc'), '{}');
  writeFileSync(join(root, 'sessions', 's1.json'), '{}');
  writeFileSync(join(root, 'env'), 'KEY=x');
  return home;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('upgrade target normalization', () => {
  it('defaults to latest and strips a leading v from versions', () => {
    expect(normalizeUpgradeTarget(undefined)).toBe('latest');
    expect(normalizeUpgradeTarget('')).toBe('latest');
    expect(normalizeUpgradeTarget('v1.2.3')).toBe('1.2.3');
    expect(normalizeUpgradeTarget('1.2.3-beta.1')).toBe('1.2.3-beta.1');
    expect(normalizeUpgradeTarget('next')).toBe('next');
  });

  it('rejects malformed targets', () => {
    expect(normalizeUpgradeTarget('../../evil')).toBeNull();
    expect(normalizeUpgradeTarget('1.2')).toBeNull();
    expect(normalizeUpgradeTarget('@scope/pkg')).toBeNull();
  });

  it('builds the npm spec for a target', () => {
    expect(upgradeSpec('1.2.3')).toBe('@dirgha/code@1.2.3');
    expect(upgradeSpec('latest')).toBe('@dirgha/code@latest');
  });

  it('queries a version tag and compares against the current version', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ version: '3.2.1' }), { status: 200 });
    }) as unknown as typeof fetch;
    const check = await checkLatestVersion({ currentVersion: '3.0.0', tag: '3.2.1', fetchImpl });
    expect(calls).toEqual(['https://registry.npmjs.org/%40dirgha%2Fcode/3.2.1']);
    expect(check).toMatchObject({ current: '3.0.0', latest: '3.2.1', outdated: true });
  });
});

describe('uninstall plan', () => {
  it('removes the whole data directory by default', () => {
    const home = homeWithState();
    const plan = planUninstall({ homeDir: home });
    expect(plan.removeRoot).toBe(true);
    applyUninstallPlan(plan);
    expect(existsSync(join(home, '.dirgha'))).toBe(false);
  });

  it('keeps config files and removes data with --keep-config', () => {
    const home = homeWithState();
    const plan = planUninstall({ homeDir: home, keepConfig: true });
    expect(plan.removeRoot).toBe(false);
    expect(plan.preserveEntries.sort()).toEqual(['config.json', 'config.jsonc']);
    applyUninstallPlan(plan);
    expect(readdirSync(join(home, '.dirgha')).sort()).toEqual(['config.json', 'config.jsonc']);
  });

  it('keeps everything with --keep-data', () => {
    const home = homeWithState();
    const plan = planUninstall({ homeDir: home, keepData: true });
    expect(plan.removeEntries).toEqual([]);
    applyUninstallPlan(plan);
    expect(readdirSync(join(home, '.dirgha')).sort()).toEqual(['config.json', 'config.jsonc', 'env', 'sessions']);
  });

  it('keeps everything when both keep flags are set', () => {
    const home = homeWithState();
    const plan = planUninstall({ homeDir: home, keepConfig: true, keepData: true });
    expect(plan.removeEntries).toEqual([]);
    expect(plan.removeRoot).toBe(false);
  });
});
