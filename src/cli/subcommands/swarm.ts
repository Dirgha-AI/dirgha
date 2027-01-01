/**
 * `dirgha swarm validate|plan|run|status|verify` — the TypeScript front door
 * to the Python DAG control plane's `dag swarm` commands.
 *
 * Forwards each verb to `dag_ctl --state-dir <dir> --json swarm ...` (see
 * src/swarm/bridge.ts) and formats the JSON result. The backend call is
 * injectable so tests drive the whole path without Python.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { join, resolve } from 'node:path';
import { stderr, stdout } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import {
  SwarmBridge,
  SwarmCommandError,
  type SwarmExec,
  type SwarmPlanResult,
  type SwarmRunOptions,
  type SwarmRunResult,
  type SwarmStatusResult,
  type SwarmValidateResult,
  type SwarmVerifyResult,
} from '../../swarm/index.js';

const HELP = `Usage: dirgha swarm <validate|plan|run|status|verify> [options]

Validate, plan and run a SwarmSpec v1 swarm through the DAG control plane.

Commands:
  validate <spec>         Validate a SwarmSpec v1 YAML document
  plan <spec>             Compute waves, route ceilings, budgets and concurrency
  run <spec>              Run a SwarmSpec end to end with worker subprocesses
  status --root <id>      Summarise run state, node counts, active leases and receipts
  verify --dir <path>     Verify an exported attempt-receipt bundle offline

Options:
  --state-dir <dir>       Control-plane state directory (default: $DIRGHA_DAG_STATE_DIR,
                          else .dirgha/swarm under the current directory)
  --json                  Machine-readable output
  --help, -h              Show this help

Run options:
  --adapter <local|shared-host>  Worker adapter (default shared-host)
  --workers <n>           Number of worker subprocesses (default 1 local, 2 shared-host)
  --workdir <dir>         Worker worktree root (default <state-dir>/work)
  --repo <dir>            Git repository to create worker worktrees from
  --ttl-s <n>             Lease TTL in seconds (default 30)
  --timeout-s <n>         Overall run timeout in seconds (default 120)

Environment:
  DIRGHA_DAG_BIN          Path to a \`dag\` executable instead of \`python3 -m dag_ctl\`
  DIRGHA_DAG_STATE_DIR    Default state directory

Requires Python >= 3.11 with pyyaml and jsonschema (pip install -e packages/orchestrator).
Exit codes: 0 success, 1 backend or verification failure, 2 usage error.
`;

export interface SwarmCliDeps {
  /** Injectable backend exec for tests; defaults to python3 -m dag_ctl. */
  exec?: SwarmExec;
  env?: NodeJS.ProcessEnv;
}

function usage(message: string): number {
  stderr.write(`${message}\n`);
  return 2;
}

function resolveStateDir(flags: Record<string, string | boolean>, env: NodeJS.ProcessEnv, cwd: string): string {
  const flag = flags['state-dir'];
  if (typeof flag === 'string' && flag.trim() !== '') return resolve(cwd, flag.trim());
  const fromEnv = env.DIRGHA_DAG_STATE_DIR?.trim();
  return fromEnv ? resolve(cwd, fromEnv) : join(cwd, '.dirgha', 'swarm');
}

function parseRunOptions(flags: Record<string, string | boolean>): { options: SwarmRunOptions } | { error: string } {
  const options: SwarmRunOptions = {};
  if (flags.adapter !== undefined) {
    if (flags.adapter !== 'local' && flags.adapter !== 'shared-host') {
      return { error: '--adapter must be local or shared-host.' };
    }
    options.adapter = flags.adapter;
  }
  if (typeof flags.workers === 'string') {
    if (!/^\d+$/.test(flags.workers) || Number(flags.workers) < 1) return { error: '--workers must be an integer >= 1.' };
    options.workers = Number(flags.workers);
  }
  if (typeof flags.workdir === 'string') options.workdir = flags.workdir;
  if (typeof flags.repo === 'string') options.repo = flags.repo;
  if (typeof flags['ttl-s'] === 'string') {
    if (!/^\d+$/.test(flags['ttl-s']) || Number(flags['ttl-s']) < 1) return { error: '--ttl-s must be an integer >= 1.' };
    options.ttlS = Number(flags['ttl-s']);
  }
  if (typeof flags['timeout-s'] === 'string') {
    const timeout = Number(flags['timeout-s']);
    if (!Number.isFinite(timeout) || timeout <= 0) return { error: '--timeout-s must be a positive number.' };
    options.timeoutS = timeout;
  }
  return { options };
}

const nodeCounts = (nodes: Record<string, number>): string =>
  Object.entries(nodes)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${state}=${count}`)
    .join(' ');

function formatValid(result: SwarmValidateResult): string {
  return `Valid ${result.schema}: ${result.id} (root ${result.root_dag_id}, ${result.node_count} node(s), ${result.spec_sha256})\n`;
}

function formatPlan(result: SwarmPlanResult): string {
  const lines = [`Plan ${result.id} (${result.node_count} node(s), adapter ${result.adapter})`];
  result.waves.forEach((wave, index) => lines.push(`  wave ${index + 1}: ${wave.join(', ')}`));
  lines.push(
    `  expected calls ${result.expected_calls}, tokens ${result.expected_tokens}, cost ceiling $${result.cost_ceiling_usd}, concurrency ${result.concurrency}`,
    `  budget: ${result.within_budget ? 'within' : 'over'}`,
  );
  return `${lines.join('\n')}\n`;
}

function formatRun(result: SwarmRunResult): string {
  let line = `Run ${result.run_id} (${result.root_dag_id}) ${result.state}, ${nodeCounts(result.nodes)}, ${result.receipt_count} receipt(s), ${result.workers} worker(s)\n`;
  if (result.reassigned.length > 0) line += `  reassigned: ${result.reassigned.join(', ')}\n`;
  if (result.orphans.length > 0) line += `  orphans: ${result.orphans.join(', ')}\n`;
  if (result.timed_out) line += '  timed out\n';
  return line;
}

function formatStatus(result: SwarmStatusResult): string {
  const lines = [
    `Run ${result.run_id} (${result.root_dag_id}) ${result.state}`,
    `  nodes: ${nodeCounts(result.nodes)}`,
    `  active leases: ${result.active_leases.length}`,
    `  receipts: ${result.receipt_count}`,
  ];
  for (const lease of result.active_leases) {
    lines.push(`  - ${lease.lease_id} node ${lease.node_id} worker ${lease.worker} expires ${lease.expires_at_ms}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatVerify(result: SwarmVerifyResult): string {
  return `Verified export bundle for ${result.root_dag_id}: ${result.receipt_count} receipt(s), ${result.message_count} message(s), head ${result.head_sha256 ?? 'none'}\n`;
}

export async function runSwarmCli(argv: string[], ctx: SubcommandCtx, deps: SwarmCliDeps = {}): Promise<number> {
  const { flags, positionals, unknownFlags } = parseFlags(argv);
  const cwd = ctx?.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  if (flags.help === true || flags.h === true || positionals.length === 0 || positionals[0] === 'help') {
    stdout.write(HELP);
    return 0;
  }
  if (unknownFlags.length > 0) {
    return usage(`Unknown flag(s): ${unknownFlags.map((flag) => `--${flag}`).join(', ')}. Run 'dirgha swarm --help'.`);
  }
  const sub = positionals[0];
  const bridge = new SwarmBridge({
    stateDir: resolveStateDir(flags, env, cwd),
    ...(deps.exec ? { exec: deps.exec } : {}),
    env,
    cwd,
  });
  const spec = positionals[1];
  try {
    switch (sub) {
      case 'validate': {
        if (!spec) return usage('swarm validate requires a spec path.');
        const result = await bridge.validate(spec);
        stdout.write(flags.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatValid(result));
        return 0;
      }
      case 'plan': {
        if (!spec) return usage('swarm plan requires a spec path.');
        const result = await bridge.plan(spec);
        stdout.write(flags.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatPlan(result));
        return 0;
      }
      case 'run': {
        if (!spec) return usage('swarm run requires a spec path.');
        const parsed = parseRunOptions(flags);
        if ('error' in parsed) return usage(parsed.error);
        const result = await bridge.run(spec, parsed.options);
        stdout.write(flags.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatRun(result));
        return 0;
      }
      case 'status': {
        if (typeof flags.root !== 'string' || flags.root.trim() === '') {
          return usage('swarm status requires --root <root-dag-id>.');
        }
        const result = await bridge.status(flags.root.trim());
        stdout.write(flags.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatStatus(result));
        return 0;
      }
      case 'verify': {
        if (typeof flags.dir !== 'string' || flags.dir.trim() === '') {
          return usage('swarm verify requires --dir <export-dir>.');
        }
        const result = await bridge.verify(flags.dir.trim());
        stdout.write(flags.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatVerify(result));
        return 0;
      }
      default:
        return usage(`Unknown swarm command '${sub}'. Run 'dirgha swarm --help'.`);
    }
  } catch (error) {
    if (!(error instanceof SwarmCommandError)) throw error;
    stderr.write(`${error.code}: ${error.message}\n`);
    const details = error.details.errors;
    if (Array.isArray(details)) {
      for (const item of details) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as { path?: unknown; message?: unknown };
        stderr.write(`  - ${String(entry.path ?? '$')}: ${String(entry.message ?? '')}\n`);
      }
    }
    return 1;
  }
}

export const swarmSubcommand: Subcommand = {
  name: 'swarm',
  description: 'SwarmSpec v1 validate, plan, run, status and receipt-bundle verify (DAG control plane)',
  run: (argv: string[], ctx: SubcommandCtx): Promise<number> => runSwarmCli(argv, ctx),
};
