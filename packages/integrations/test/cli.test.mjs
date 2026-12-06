import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'src', 'cli.mjs');
const KEY = '99'.repeat(32);

async function runCli(args, { file, env = {} } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      DIRGHA_INTEGRATIONS_KEY: KEY,
      DIRGHA_INTEGRATIONS_DATA: file,
      ...env,
    },
  });
  return result;
}

describe('cli', () => {
  test('providers, search, connect (secret via env) and connections list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dirgha-cli-test-'));
    const file = join(dir, 'store.json');

    const providers = await runCli(['providers'], { file });
    assert.equal(providers.status, 0, providers.stderr);
    assert.equal(JSON.parse(providers.stdout).length, 15);

    const search = await runCli(['search', 'send', 'email'], { file });
    assert.equal(search.status, 0, search.stderr);
    assert.ok(JSON.parse(search.stdout).some((r) => r.providerId === 'gmail'));

    const connect = await runCli(['connect', 'github', 'cli-test'], {
      file,
      env: { DIRGHA_INTEGRATION_SECRET: 'cli-secret-value' },
    });
    assert.equal(connect.status, 0, connect.stderr);
    assert.equal(connect.stdout.includes('cli-secret-value'), false);

    const list = await runCli(['connections'], { file });
    assert.equal(list.status, 0, list.stderr);
    const connections = JSON.parse(list.stdout);
    assert.equal(connections.length, 1);
    assert.equal(connections[0].hasCredential, true);
    assert.equal(JSON.stringify(connections).includes('cli-secret-value'), false);
  });

  test('connect without the secret env fails closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dirgha-cli-test-'));
    const result = await runCli(['connect', 'github', 'x'], { file: join(dir, 's.json') });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DIRGHA_INTEGRATION_SECRET/);
  });
});
