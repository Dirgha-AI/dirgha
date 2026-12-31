import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { swarmSubcommand, runSwarmCli } from '../swarm.js';
import { resolveSwarmInvocation, type SwarmExec } from '../../../swarm/index.js';
import { capture } from './capture-stdio.js';

const SPEC = 'swarm.yaml';

function recordingExec(response: (argv: string[]) => { code: number; stdout: string; stderr: string }) {
  const calls: string[][] = [];
  const exec: SwarmExec = async (argv) => {
    calls.push(argv);
    return response(argv);
  };
  return { exec, calls };
}

const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' });

const VALIDATED = {
  valid: true,
  schema: 'dirgha.swarm/v1',
  id: 'swarm-demo',
  root_dag_id: 'root-demo',
  spec_sha256: 'sha256:abc',
  node_count: 3,
};

describe('dirgha swarm CLI bridge', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-swarm-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('resolves the backend invocation from the environment', () => {
    const fromPython = resolveSwarmInvocation({ PATH: '/usr/bin' });
    expect(fromPython.command).toBe(process.platform === 'win32' ? 'python' : 'python3');
    expect(fromPython.prefix).toEqual(['-m', 'dag_ctl']);
    expect(fromPython.env.PYTHONPATH).toContain(resolve('packages/orchestrator/src'));
    const fromBin = resolveSwarmInvocation({ DIRGHA_DAG_BIN: '/opt/dag/bin/dag' });
    expect([fromBin.command, fromBin.prefix]).toEqual(['/opt/dag/bin/dag', []]);
  });

  it('prints help and rejects unknown commands and flags with exit 2', async () => {
    for (const argv of [['--help'], []]) {
      const result = await capture(() => swarmSubcommand.run(argv, { cwd: dir }));
      expect(result.code).toBe(0);
      expect(result.out).toMatch(/Usage: dirgha swarm <validate\|plan\|run\|status\|verify>/);
    }
    expect((await capture(() => runSwarmCli(['explode'], { cwd: dir }))).err).toMatch(/Unknown swarm command 'explode'/);
    const flag = await capture(() => runSwarmCli(['validate', SPEC, '--bogus'], { cwd: dir }));
    expect(flag.code).toBe(2);
    expect(flag.err).toMatch(/Unknown flag\(s\): --bogus/);
  });

  it('validates a spec and honours --state-dir, --json and the env default', async () => {
    const { exec, calls } = recordingExec(() => ok(VALIDATED));
    const human = await capture(() => runSwarmCli(['validate', SPEC], { cwd: dir }, { exec }));
    expect(human.code).toBe(0);
    expect(calls[0]).toEqual(['--state-dir', join(dir, '.dirgha', 'swarm'), '--json', 'swarm', 'validate', SPEC]);
    expect(human.out).toContain('Valid dirgha.swarm/v1: swarm-demo');
    expect(human.out).toContain('3 node(s)');

    const json = await capture(() => runSwarmCli(['validate', SPEC, '--json', '--state-dir', 'state'], { cwd: dir }, { exec }));
    expect(JSON.parse(json.out)).toEqual(VALIDATED);
    expect(calls[1]!.slice(0, 2)).toEqual(['--state-dir', join(dir, 'state')]);

    const fromEnv = recordingExec(() => ok(VALIDATED));
    await capture(() =>
      runSwarmCli(['validate', SPEC], { cwd: dir }, { exec: fromEnv.exec, env: { DIRGHA_DAG_STATE_DIR: join(dir, 'env-state') } }),
    );
    expect(fromEnv.calls[0]!.slice(0, 2)).toEqual(['--state-dir', join(dir, 'env-state')]);
  });

  it('plans a spec with waves, ceilings and budget', async () => {
    const plan = {
      schema: 'dirgha.swarm-plan/v1',
      spec_sha256: 'sha256:abc',
      id: 'swarm-demo',
      root_dag_id: 'root-demo',
      adapter: 'shared-host',
      node_count: 3,
      waves: [['n01', 'n02'], ['n03']],
      expected_calls: 4,
      expected_tokens: 2500,
      cost_ceiling_usd: 0.5,
      concurrency: 2,
      within_budget: true,
    };
    const { exec, calls } = recordingExec(() => ok(plan));
    const result = await capture(() => runSwarmCli(['plan', SPEC], { cwd: dir }, { exec }));
    expect(result.code).toBe(0);
    expect(calls[0]!.slice(-3)).toEqual(['swarm', 'plan', SPEC]);
    expect(result.out).toContain('wave 1: n01, n02');
    expect(result.out).toContain('wave 2: n03');
    expect(result.out).toContain('concurrency 2');
    expect(result.out).toContain('budget: within');
  });

  it('runs a spec with adapter, worker and timeout options', async () => {
    const run = {
      run_id: 'run-1',
      root_dag_id: 'root-demo',
      state: 'completed',
      nodes: { total: 3, done: 3 },
      reassigned: ['n02'],
      orphans: [],
      receipt_count: 5,
      workers: 2,
    };
    const { exec, calls } = recordingExec(() => ok(run));
    const result = await capture(() =>
      runSwarmCli(
        ['run', SPEC, '--adapter', 'local', '--workers', '2', '--workdir', 'work', '--repo', 'repo-dir', '--ttl-s', '45', '--timeout-s', '7.5'],
        { cwd: dir },
        { exec },
      ),
    );
    expect(result.code).toBe(0);
    expect(calls[0]!.slice(3)).toEqual([
      'swarm', 'run', SPEC, '--adapter', 'local', '--workers', '2', '--workdir', 'work',
      '--repo', 'repo-dir', '--ttl-s', '45', '--timeout-s', '7.5',
    ]);
    expect(result.out).toContain('Run run-1 (root-demo) completed, total=3 done=3, 5 receipt(s), 2 worker(s)');
    expect(result.out).toContain('reassigned: n02');
  });

  it('rejects invalid run options and missing arguments before calling the backend', async () => {
    const { exec, calls } = recordingExec(() => ok({}));
    const cases: Array<[string[], RegExp]> = [
      [['run', SPEC, '--adapter', 'cloud'], /--adapter must be local or shared-host/],
      [['run', SPEC, '--workers', '0'], /--workers must be an integer >= 1/],
      [['run', SPEC, '--ttl-s', 'x'], /--ttl-s must be an integer >= 1/],
      [['run', SPEC, '--timeout-s', '0'], /--timeout-s must be a positive number/],
      [['run'], /swarm run requires a spec path/],
      [['validate'], /swarm validate requires a spec path/],
      [['plan'], /swarm plan requires a spec path/],
      [['status'], /swarm status requires --root/],
      [['verify'], /swarm verify requires --dir/],
    ];
    for (const [argv, expected] of cases) {
      const result = await capture(() => runSwarmCli(argv, { cwd: dir }, { exec }));
      expect(result.code).toBe(2);
      expect(result.err).toMatch(expected);
    }
    expect(calls).toEqual([]);
  });

  it('summarises status and active leases', async () => {
    const status = {
      run_id: 'run-1',
      root_dag_id: 'root-demo',
      state: 'running',
      nodes: { total: 3, done: 1, running: 1 },
      active_leases: [{ lease_id: 'lease-1', node_id: 'n02', worker: 'w1', expires_at_ms: 1700000000000 }],
      receipt_count: 2,
    };
    const { exec, calls } = recordingExec(() => ok(status));
    const result = await capture(() => runSwarmCli(['status', '--root', 'root-demo'], { cwd: dir }, { exec }));
    expect(result.code).toBe(0);
    expect(calls[0]!.slice(3)).toEqual(['swarm', 'store', 'status', '--root', 'root-demo']);
    expect(result.out).toContain('Run run-1 (root-demo) running');
    expect(result.out).toContain('active leases: 1');
    expect(result.out).toContain('lease-1 node n02 worker w1');
  });

  it('verifies an export bundle offline', async () => {
    const { exec, calls } = recordingExec(() =>
      ok({ verified: true, root_dag_id: 'root-demo', receipt_count: 4, message_count: 2, head_sha256: 'sha256:head' }),
    );
    const result = await capture(() => runSwarmCli(['verify', '--dir', 'bundle'], { cwd: dir }, { exec }));
    expect(result.code).toBe(0);
    expect(calls[0]!.slice(3)).toEqual(['swarm', 'verify', '--dir', 'bundle']);
    expect(result.out).toContain('Verified export bundle for root-demo: 4 receipt(s), 2 message(s)');
  });

  it('surfaces backend validation details and fails closed on non-JSON output', async () => {
    const validation = recordingExec(() => ({
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'validation_error', message: 'swarm spec failed validation (1 error(s))', details: { errors: [{ path: '$.nodes[0].role', message: 'unknown role' }] } },
      }),
      stderr: '',
    }));
    const failed = await capture(() => runSwarmCli(['validate', SPEC], { cwd: dir }, { exec: validation.exec }));
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('validation_error: swarm spec failed validation');
    expect(failed.err).toContain('$.nodes[0].role: unknown role');

    const nonJson: SwarmExec = async () => ({ code: 1, stdout: 'not json', stderr: 'ModuleNotFoundError: yaml' });
    const bad = await capture(() => runSwarmCli(['validate', SPEC], { cwd: dir }, { exec: nonJson }));
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('swarm_bad_output');
    expect(bad.err).toContain('ModuleNotFoundError');
  });
});

function pythonBackendAvailable(): boolean {
  const env = resolveSwarmInvocation().env;
  const probe = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import yaml, jsonschema'], { env, timeout: 10_000 });
  return probe.status === 0;
}

describe.skipIf(!pythonBackendAvailable())('dirgha swarm CLI bridge (live Python backend)', () => {
  const fixture = resolve('packages/orchestrator/fixtures/swarm-spec-v1.example.yaml');

  it('validates and plans the example SwarmSpec end to end', async () => {
    const validated = await capture(() => swarmSubcommand.run(['validate', fixture, '--json'], { cwd: tmpdir() }));
    expect(validated.code, validated.err).toBe(0);
    expect(JSON.parse(validated.out)).toMatchObject({ valid: true, schema: 'dirgha.swarm/v1', id: 'swarm-demo', node_count: 3 });

    const planned = await capture(() => swarmSubcommand.run(['plan', fixture, '--json'], { cwd: tmpdir() }));
    expect(planned.code, planned.err).toBe(0);
    const plan = JSON.parse(planned.out);
    expect(plan).toMatchObject({ schema: 'dirgha.swarm-plan/v1', within_budget: true, node_count: 3 });
    expect(plan.waves).toEqual([['n01'], ['n02'], ['n03']]);
  });

  it('reports an invalid spec with exit 1 and the backend code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dirgha-swarm-bad-'));
    try {
      const bad = join(dir, 'bad.yaml');
      await writeFile(bad, 'schema: dirgha.swarm/v1\nid: bad\nnodes: []\n');
      const result = await capture(() => swarmSubcommand.run(['validate', bad], { cwd: dir }));
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/validation_error/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
