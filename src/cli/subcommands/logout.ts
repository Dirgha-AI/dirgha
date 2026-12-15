/**
 * `dirgha logout` — clear every credential store login writes.
 *
 * Login (all flows) can persist credentials in up to five places under
 * `~/.dirgha/`:
 *   - `credentials.json`   gateway device token (device-auth `saveToken`)
 *   - `keys.json`          BYOK provider keys (legacy single-slot store)
 *   - `keypool.json`       multi-key pool entries (auth/keypool)
 *   - `control-plane.json` control-plane URL + API token (login --url)
 *   - `auth.json`          legacy pre-credentials.json auth file
 *
 * Sign-out removes each present store, reports per-store
 * cleared/absent/failed, and exits non-zero if any store could not be
 * cleared — a partial sign-out must never read as success. Absent stores
 * are success (idempotent sign-out, like curl/gh conventions).
 */

import { readFile, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stdout } from 'node:process';
import { defaultTheme, style } from '../../tui/theme.js';
import type { Subcommand } from './index.js';

function dirghaPath(name: string): string {
  return join(homedir(), '.dirgha', name);
}

interface StoreSpec {
  label: string;
  path: string;
}

type StoreStatus = 'cleared' | 'absent' | 'failed';

async function clearStore(spec: StoreSpec): Promise<{ spec: StoreSpec; status: StoreStatus; error?: string }> {
  try {
    await stat(spec.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { spec, status: 'absent' };
    return { spec, status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
  try {
    await unlink(spec.path);
    return { spec, status: 'cleared' };
  } catch (err) {
    return { spec, status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

/** Drop legacy-store env names hydrated into this process (best effort). */
async function scrubEnvFromLegacyStore(): Promise<void> {
  try {
    const text = await readFile(dirghaPath('keys.json'), 'utf8');
    const store = JSON.parse(text) as Record<string, unknown>;
    for (const name of Object.keys(store)) delete process.env[name];
  } catch {
    // No readable legacy store — nothing hydrated from it in this process.
  }
}

export async function runLogout(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    stdout.write(
      'usage: dirgha logout\n' +
        '  Clear every stored credential (device token, BYOK keys + pool,\n' +
        '  control-plane sign-in) and report per store. Exits non-zero if\n' +
        '  any store could not be cleared.\n',
    );
    return 0;
  }

  await scrubEnvFromLegacyStore();

  const stores: StoreSpec[] = [
    { label: 'credentials.json (device token)', path: dirghaPath('credentials.json') },
    { label: 'keys.json (BYOK keys)', path: dirghaPath('keys.json') },
    { label: 'keypool.json (key pool)', path: dirghaPath('keypool.json') },
    { label: 'control-plane.json (control-plane sign-in)', path: dirghaPath('control-plane.json') },
    { label: 'auth.json (legacy auth)', path: dirghaPath('auth.json') },
  ];

  let failed = 0;
  for (const spec of stores) {
    const outcome = await clearStore(spec);
    if (outcome.status === 'cleared') {
      stdout.write(`${style(defaultTheme.success, '✓')} cleared ${spec.label}\n`);
    } else if (outcome.status === 'absent') {
      stdout.write(`${style(defaultTheme.muted, '–')} absent  ${spec.label}\n`);
    } else {
      failed += 1;
      stdout.write(`${style(defaultTheme.danger, '✗')} failed  ${spec.label}: ${outcome.error}\n`);
    }
  }

  if (failed > 0) {
    stdout.write(`${style(defaultTheme.danger, 'Sign-out incomplete:')} ${failed} store(s) could not be cleared.\n`);
    return 1;
  }
  stdout.write(`${style(defaultTheme.success, 'Signed out.')}\n`);
  return 0;
}

export const logoutSubcommand: Subcommand = {
  name: 'logout',
  description: 'Clear cached credentials',
  async run(argv) { return runLogout(argv); },
};
