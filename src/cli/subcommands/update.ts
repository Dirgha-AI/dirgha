/**
 * `dirgha update` — check for + install package updates.
 *
 *   dirgha update --check                Print current + latest version, no install
 *   dirgha update [--yes]                Check, prompt, then `npm i -g @dirgha/code@latest`
 *   dirgha update --packages             Re-clone every installed user-skill pack
 *   dirgha update --self [--yes]         Update binary only (skip packs)
 *
 * Always confirms before mutating state unless `--yes` is passed.
 * Audit-logs the upgrade so users can see what changed when.
 *
 * Initial implementation seeded by a hy3 dogfood run; ported here so the
 * subcommand surface lives where the rest of `dirgha *` verbs live.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, type Dirent } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stdout, stderr, stdin } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { appendAudit } from '../../audit/writer.js';
import { style, defaultTheme } from '../../tui/theme.js';
import type { Subcommand } from './index.js';

export const PKG = '@dirgha/code';

/**
 * True when this process is the standalone single-file executable (Node SEA)
 * rather than an npm install. `dirgha update --self` cannot replace that file
 * through npm, so it prints the release asset to download instead.
 */
export function isStandaloneExecutable(): boolean {
  try {
    const req = createRequire(import.meta.url);
    const sea = req('node:sea') as { isSea?: () => boolean };
    return typeof sea.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}

/** Release asset name for the standalone executable on this platform. */
export function standaloneAssetName(
  version: string,
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return `dirgha-${version}-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`;
}

/** Release download URL for the standalone executable of `version`. */
export function standaloneReleaseUrl(
  version: string,
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return `https://github.com/Dirgha-AI/dirgha/releases/download/v${version}/${standaloneAssetName(version, platform, arch)}`;
}

interface VersionCheck {
  current: string;
  latest: string | null;
  outdated: boolean;
  error?: string;
}

export async function checkLatestVersion(opts: {
  pkg?: string;
  tag?: string;
  currentVersion: string;
  fetchImpl?: typeof fetch;
}): Promise<VersionCheck> {
  const pkg = opts.pkg ?? PKG;
  const tag = opts.tag && opts.tag.length > 0 ? opts.tag : 'latest';
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const resp = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/${encodeURIComponent(tag)}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json() as { version?: string };
    const latest = typeof data.version === 'string' ? data.version : null;
    if (!latest) throw new Error('registry response had no version field');
    return { current: opts.currentVersion, latest, outdated: compareSemver(opts.currentVersion, latest) === -1 };
  } catch (err) {
    return { current: opts.currentVersion, latest: null, outdated: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Compare two semver-shaped strings. Returns -1 / 0 / 1 like a string
 * comparator. Numeric segments compare numerically (so `1.10.0` > `1.9.9`);
 * pre-release suffixes sort below the bare release (`1.0.0-rc.1` < `1.0.0`).
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const split = (s: string): Array<{ num: number; pre?: string }> =>
    s.split('.').map(p => {
      const [num, pre] = p.split('-', 2);
      return { num: Number.parseInt(num, 10) || 0, pre };
    });
  const aP = split(a);
  const bP = split(b);
  const len = Math.max(aP.length, bP.length);
  for (let i = 0; i < len; i++) {
    const ap = aP[i] ?? { num: 0 };
    const bp = bP[i] ?? { num: 0 };
    if (ap.num < bp.num) return -1;
    if (ap.num > bp.num) return 1;
    if (ap.pre === undefined && bp.pre === undefined) continue;
    if (ap.pre === undefined) return 1;   // bare release > pre-release
    if (bp.pre === undefined) return -1;
    if (ap.pre < bp.pre) return -1;
    if (ap.pre > bp.pre) return 1;
  }
  return 0;
}

export const UPGRADE_TARGET_RE = /^(?:latest|next|beta|alpha|dev|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** Normalize an upgrade target (`v1.2.3` → `1.2.3`); returns null when invalid. */
export function normalizeUpgradeTarget(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return 'latest';
  const normalized = raw.trim().replace(/^v(?=\d)/, '');
  return UPGRADE_TARGET_RE.test(normalized) ? normalized : null;
}

/** npm spec installed for a target (`@dirgha/code@1.2.3` or `@dirgha/code@latest`). */
export function upgradeSpec(target: string): string {
  return `${PKG}@${target}`;
}

export interface InstalledPack { name: string; path: string; version?: string }

export function listInstalledPacks(opts: { baseDir?: string } = {}): InstalledPack[] {
  const baseDir = opts.baseDir ?? join(homedir(), '.dirgha');
  const skillsDir = join(baseDir, 'skills');
  const out: InstalledPack[] = [];
  let entries: Dirent[] = [];
  try { entries = readdirSync(skillsDir, { withFileTypes: true }) as Dirent[]; } catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = String(entry.name);
    const dir = join(skillsDir, name);
    const skillMd = join(dir, 'SKILL.md');
    try { if (!statSync(skillMd).isFile()) continue; } catch { continue; }
    let version: string | undefined;
    try {
      const text = readFileSync(skillMd, 'utf8');
      const fm = /^---\s*\n([\s\S]*?)\n---/.exec(text);
      if (fm) {
        const v = /^version\s*:\s*(.+)$/m.exec(fm[1]);
        if (v) version = v[1].trim();
      }
    } catch { /* skip */ }
    out.push({ name, path: dir, ...(version !== undefined ? { version } : {}) });
  }
  return out;
}

function parseFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

async function confirm(question: string): Promise<boolean> {
  if (!stdin.isTTY) return false;
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally { rl.close(); }
}

function readOwnVersion(): string {
  // Read the package.json that ships next to the compiled CLI. Falls back
  // to "0.0.0-dev" when running from sources without a built tree.
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const candidate of [join(here, '..', '..', '..', 'package.json'), join(here, '..', '..', 'package.json')]) {
      try {
        const txt = readFileSync(candidate, 'utf8');
        const v = JSON.parse(txt).version;
        if (typeof v === 'string') return v;
      } catch { /* try next */ }
    }
  } catch { /* */ }
  return '0.0.0-dev';
}

async function runUpgradePackages(yes: boolean): Promise<number> {
  const packs = listInstalledPacks();
  if (packs.length === 0) {
    stdout.write(style(defaultTheme.muted, '(no installed packs to update)\n'));
    return 0;
  }
  stdout.write(style(defaultTheme.accent, `Will refresh ${packs.length} pack${packs.length === 1 ? '' : 's'}:\n`));
  for (const p of packs) stdout.write(`  ${p.name}${p.version ? `  (${p.version})` : ''}\n`);
  if (!yes && !await confirm('Pull latest from each pack\'s git origin?')) {
    stdout.write(style(defaultTheme.muted, 'aborted.\n'));
    return 0;
  }
  let okCount = 0;
  for (const p of packs) {
    // Fetch then reset --hard so diverged branches (forced pushes, rebases)
    // always update cleanly. `pull --ff-only` aborts when branches diverge.
    const fetch = spawnSync('git', ['-C', p.path, 'fetch', 'origin', '--depth=1'], { stdio: 'inherit' });
    const branch = spawnSync('git', ['-C', p.path, 'rev-parse', '--abbrev-ref', 'FETCH_HEAD'], { encoding: 'utf8' });
    const remote = (branch.stdout?.trim() || 'origin/main');
    const reset = fetch.status === 0
      ? spawnSync('git', ['-C', p.path, 'reset', '--hard', remote], { stdio: 'inherit' })
      : { status: fetch.status };
    if (reset.status === 0) okCount++;
    else stderr.write(style(defaultTheme.danger, `✗ ${p.name}: git pull failed (exit ${reset.status})\n`));
  }
  void appendAudit({ kind: 'update', summary: `packs ${okCount}/${packs.length} updated`, target: 'packs', updated: okCount, total: packs.length });
  stdout.write(style(defaultTheme.success, `✓ refreshed ${okCount}/${packs.length} packs\n`));
  return 0;
}

async function runUpgradeSelf(yes: boolean, target?: string): Promise<number> {
  const current = readOwnVersion();
  const check = await checkLatestVersion({
    currentVersion: current,
    ...(target !== undefined ? { tag: target } : {}),
  });
  if (check.error) {
    stderr.write(style(defaultTheme.danger, `✗ could not reach the npm registry: ${check.error}\n`));
    return 1;
  }
  if (target === undefined && !check.outdated) {
    stdout.write(style(defaultTheme.success, `✓ already on the latest (${current})\n`));
    return 0;
  }
  if (target !== undefined && check.latest !== null && compareSemver(current, check.latest) === 0) {
    stdout.write(style(defaultTheme.success, `✓ already on ${target} (${current})\n`));
    return 0;
  }
  stdout.write(style(defaultTheme.accent, `Update available: ${current} → ${check.latest}\n`));
  if (isStandaloneExecutable()) {
    stdout.write(
      `This is the standalone dirgha executable. Download the new release asset and replace this file:\n  ${standaloneReleaseUrl(check.latest ?? current)}\n`,
    );
    return 0;
  }
  const spec = upgradeSpec(target ?? 'latest');
  if (!yes && !await confirm(`Run \`npm i -g ${spec}\`?`)) {
    stdout.write(style(defaultTheme.muted, 'aborted.\n'));
    return 0;
  }
  void appendAudit({ kind: 'update', summary: `self ${current} → ${check.latest}`, target: target ?? 'self', from: current, to: check.latest ?? '?' });
  try {
    // Clean up stale npm staging dirs (`.code-*`) left by previous failed
    // global installs. npm renames the live dir to a temp name before placing
    // the new version; if that temp name already exists it throws ENOTEMPTY.
    try {
      const isWin = process.platform === 'win32';
      const npmBin = isWin ? 'npm.cmd' : 'npm';
      // T-74 (accept): argv is the literal ['root', '-g']; only the binary is
      // platform-selected. `shell` exists solely to spawn npm.cmd on Windows.
      const globalRoot = execFileSync(npmBin, ['root', '-g'], { encoding: 'utf8', shell: isWin }).trim();
      const pkgScope = globalRoot + '/@dirgha';
      const stale = readdirSync(pkgScope).filter(d => /^\.code-/.test(d));
      for (const d of stale) {
        rmSync(`${pkgScope}/${d}`, { recursive: true, force: true });
      }
    } catch { /* best-effort; failing here is fine */ }

    // T-74 (accept): Windows: npm is npm.cmd (no PATHEXT in execFile).
    // shell:true is safe because PKG is a hard-coded constant matching
    // /^@[a-z0-9-]+\/[a-z0-9-]+$/, not user input (CVE-2024-27980). Pinned by
    // child-process-shell-budget.test.ts.
    const isWin = process.platform === 'win32';
    const npmBin = isWin ? 'npm.cmd' : 'npm';
    execFileSync(npmBin, ['i', '-g', spec], { stdio: 'inherit', shell: isWin });
    stdout.write(style(defaultTheme.success, `✓ ${PKG} upgraded to ${check.latest}\n`));
    // Return (don't process.exit) so the caller drains async handles:
    // a forced exit here raced handle teardown and tripped the Windows
    // libuv UV_HANDLE_CLOSING assertion. The new binary takes over on
    // next launch.
    return 0;
  } catch (err) {
    stderr.write(style(defaultTheme.danger, `✗ npm install failed: ${err instanceof Error ? err.message : String(err)}\n`));
    return 1;
  }
}

export const upgradeSubcommand: Subcommand = {
  name: 'upgrade',
  description: 'Upgrade dirgha to the latest release or a specific version',
  async run(argv): Promise<number> {
    if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
      stdout.write('usage: dirgha upgrade [target] [--check] [--yes]\n');
      return 0;
    }
    const yes = parseFlag(argv, 'yes');
    const checkOnly = parseFlag(argv, 'check');
    const positional = argv.filter((arg) => !arg.startsWith('-'));
    const target = normalizeUpgradeTarget(positional[0]);
    if (target === null) {
      stderr.write(style(defaultTheme.danger, `error: invalid upgrade target "${positional[0] ?? ''}" (use latest or a semver version)\n`));
      return 2;
    }
    if (checkOnly) {
      const current = readOwnVersion();
      const check = await checkLatestVersion({ currentVersion: current, ...(target !== 'latest' ? { tag: target } : {}) });
      const status = check.error
        ? style(defaultTheme.danger, `error: ${check.error}`)
        : compareSemver(current, check.latest ?? current) === 0
          ? style(defaultTheme.success, 'up to date')
          : style(defaultTheme.accent, `upgrade available: ${check.latest}`);
      stdout.write(`${PKG.padEnd(20)} ${current.padEnd(10)} ${status}\n`);
      return check.error ? 1 : 0;
    }
    return runUpgradeSelf(yes, target);
  },
};

export interface UninstallOptions {
  homeDir?: string;
  keepConfig?: boolean;
  keepData?: boolean;
}

export interface UninstallPlan {
  root: string;
  exists: boolean;
  removeRoot: boolean;
  removeEntries: string[];
  preserveEntries: string[];
}

const UNINSTALL_CONFIG_FILES = new Set(['config.json', 'config.jsonc']);

export function planUninstall(opts: UninstallOptions = {}): UninstallPlan {
  const root = join(opts.homeDir ?? homedir(), '.dirgha');
  let entries: string[] = [];
  try { entries = readdirSync(root); } catch { entries = []; }
  const exists = existsSync(root);
  if (opts.keepData) {
    return { root, exists, removeRoot: false, removeEntries: [], preserveEntries: entries };
  }
  if (!opts.keepConfig) {
    return { root, exists, removeRoot: true, removeEntries: entries, preserveEntries: [] };
  }
  const preserveEntries = entries.filter((name) => UNINSTALL_CONFIG_FILES.has(name));
  const removeEntries = entries.filter((name) => !UNINSTALL_CONFIG_FILES.has(name));
  return { root, exists, removeRoot: false, removeEntries, preserveEntries };
}

export function applyUninstallPlan(plan: UninstallPlan): void {
  if (!plan.exists) return;
  if (plan.removeRoot) {
    rmSync(plan.root, { recursive: true, force: true });
    return;
  }
  for (const name of plan.removeEntries) {
    rmSync(join(plan.root, name), { recursive: true, force: true });
  }
}

function parseUninstallArgs(argv: string[]): { dryRun: boolean; yes: boolean; keepConfig: boolean; keepData: boolean; error?: string } {
  const known = new Set(['--dry-run', '--keep-config', '--keep-data', '--yes', '--force']);
  const unknown = argv.find((arg) => arg.startsWith('-') && !known.has(arg));
  return {
    dryRun: parseFlag(argv, 'dry-run'),
    yes: parseFlag(argv, 'yes') || parseFlag(argv, 'force'),
    keepConfig: parseFlag(argv, 'keep-config'),
    keepData: parseFlag(argv, 'keep-data'),
    ...(unknown !== undefined ? { error: unknown } : {}),
  };
}

export const uninstallSubcommand: Subcommand = {
  name: 'uninstall',
  description: 'Uninstall dirgha and remove local state',
  async run(argv): Promise<number> {
    if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
      stdout.write('usage: dirgha uninstall [--dry-run] [--keep-config] [--keep-data] [--yes]\n');
      return 0;
    }
    const parsed = parseUninstallArgs(argv);
    if (parsed.error) {
      stderr.write(style(defaultTheme.danger, `error: unknown option ${parsed.error}\n`));
      return 2;
    }
    const plan = planUninstall({ keepConfig: parsed.keepConfig, keepData: parsed.keepData });
    const standalone = isStandaloneExecutable();
    stdout.write(style(defaultTheme.accent, 'Uninstall plan:\n'));
    stdout.write(standalone
      ? '  - remove the standalone dirgha executable manually\n'
      : `  - npm uninstall -g ${PKG}\n`);
    if (!plan.exists) {
      stdout.write(`  - ${plan.root} does not exist — nothing to remove\n`);
    } else if (plan.removeRoot) {
      stdout.write(`  - remove ${plan.root}\n`);
    } else if (parsed.keepData) {
      stdout.write(`  - keep ${plan.root} (--keep-data)\n`);
    } else {
      const preserved = plan.preserveEntries.length > 0 ? plan.preserveEntries.join(', ') : 'none present';
      const removed = plan.removeEntries.length > 0 ? plan.removeEntries.join(', ') : 'none';
      stdout.write(`  - keep config in ${plan.root}: ${preserved}\n`);
      stdout.write(`  - remove: ${removed}\n`);
    }
    if (parsed.dryRun) {
      stdout.write(style(defaultTheme.muted, 'dry run — nothing changed.\n'));
      return 0;
    }
    if (!parsed.yes && !await confirm('Uninstall dirgha?')) {
      stdout.write(style(defaultTheme.muted, 'aborted.\n'));
      return 0;
    }
    if (!standalone) {
      const isWin = process.platform === 'win32';
      const npmBin = isWin ? 'npm.cmd' : 'npm';
      try {
        execFileSync(npmBin, ['uninstall', '-g', PKG], { stdio: 'inherit', shell: isWin });
      } catch (err) {
        stderr.write(style(defaultTheme.danger, `✗ npm uninstall failed: ${err instanceof Error ? err.message : String(err)}\n`));
        return 1;
      }
    }
    applyUninstallPlan(plan);
    stdout.write(style(defaultTheme.success, `✓ uninstalled dirgha\n`));
    return 0;
  },
};

export const updateSubcommand: Subcommand = {
  name: 'update',
  description: 'Check + install dirgha and pack updates',
  async run(argv): Promise<number> {
    if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
      stdout.write('usage: dirgha update [--check] [--yes] [--packages] [--self]\n');
      return 0;
    }
    const yes = parseFlag(argv, 'yes');
    const checkOnly = parseFlag(argv, 'check');
    const onlyPacks = parseFlag(argv, 'packages');
    const onlySelf = parseFlag(argv, 'self');

    if (checkOnly) {
      const current = readOwnVersion();
      const check = await checkLatestVersion({ currentVersion: current });
      const status = check.error
        ? style(defaultTheme.danger, `error: ${check.error}`)
        : check.outdated
          ? style(defaultTheme.accent, `update available: ${check.latest}`)
          : style(defaultTheme.success, 'up to date');
      stdout.write(`${PKG.padEnd(20)} ${current.padEnd(10)} ${status}\n`);
      return 0;
    }

    if (onlyPacks) return runUpgradePackages(yes);
    if (onlySelf)  return runUpgradeSelf(yes);

    // Default: self + packs.
    const a = await runUpgradeSelf(yes);
    const b = await runUpgradePackages(yes);
    return a === 0 && b === 0 ? 0 : 1;
  },
};
