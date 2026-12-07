/**
 * `dirgha statusline` — one compact line for a shell prompt / tmux
 * status (mirrors Antigravity's `/statusline`):
 *
 *   dirgha · <model-short> · <profile> · today $<cost> · <n> sessions
 *
 * Read-only: model/profile come from `loadConfig`, today's spend from
 * cost's exported `todayCostUsd` (the same audit-log aggregation as
 * `dirgha cost today`), and the session count from
 * `~/.dirgha/sessions/*.jsonl` (the same method as `dirgha status`).
 * `--json` emits `{ model, profile, todayCostUsd, sessions }` with the
 * full configured model id (the human line shows the short form).
 */

import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stdout } from 'node:process';
import { loadConfig } from '../config.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { todayCostUsd } from './cost.js';
import type { Subcommand } from './index.js';

// Same method as status.ts's sessionCount().
async function sessionCount(): Promise<number> {
  const dir = join(homedir(), '.dirgha', 'sessions');
  const files = await readdir(dir).catch(() => [] as string[]);
  return files.filter(f => f.endsWith('.jsonl')).length;
}

function modelShort(model: string): string {
  const short = model.slice(model.lastIndexOf('/') + 1);
  return short || model;
}

const USAGE = [
  'usage: dirgha statusline [--json]',
  '  --json   Machine-readable output: {model, profile, todayCostUsd, sessions}',
  '  -h, --help  Show this help',
].join('\n');

export const statuslineSubcommand: Subcommand = {
  name: 'statusline',
  description: 'One-line status for shell prompts/tmux: model · profile · today spend · sessions',
  async run(argv, ctx): Promise<number> {
    // Help first (T-333 pattern): zero side effects — no config load,
    // no file reads, before anything that could prompt or mutate.
    if (argv.includes('--help') || argv.includes('-h')) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const json = argv.includes('--json');
    const config = await loadConfig(ctx.cwd);
    const [todayCost, sessions] = await Promise.all([todayCostUsd(), sessionCount()]);
    const model = config.model;
    const profile = config.profile ?? 'developer';

    if (json) {
      stdout.write(`${JSON.stringify({ model, profile, todayCostUsd: todayCost, sessions })}\n`);
      return 0;
    }
    const line = `dirgha · ${modelShort(model)} · ${profile} · today $${todayCost.toFixed(4)} · ${sessions} sessions`;
    stdout.write(`${style(defaultTheme.accent, line)}\n`);
    return 0;
  },
};
