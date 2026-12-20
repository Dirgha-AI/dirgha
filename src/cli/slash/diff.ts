/**
 * /diff — read-only diff review surface.
 *
 * Scopes: working (default), branch, last-turn.
 * Layout: auto (split when width permits), unified, split.
 * Options: --base <ref>, --wrap / --no-wrap, --width N, --height N.
 *
 * This command never writes files or mutates git state; collection is
 * delegated to the read-only collector in src/diff/collect.ts.
 */

import {
  collectBranchDiff,
  collectWorkingDiff,
  renderDiffView,
  snapshotFromPatch,
  type DiffLayout,
  type DiffScope,
  type DiffSnapshot,
} from '../../diff/index.js';
import type { SlashCommand } from './types.js';

export interface ParsedDiffArgs {
  scope: DiffScope;
  layout: DiffLayout;
  base?: string;
  wordWrap: boolean;
  width?: number;
  height?: number;
}

export type DiffArgsResult =
  | { ok: true; value: ParsedDiffArgs }
  | { ok: false; error: string };

const USAGE =
  'Usage: /diff [working|branch|last-turn] [auto|unified|split] [--base <ref>] [--wrap|--no-wrap] [--width N] [--height N]';

function normalizeScope(raw: string): DiffScope | undefined {
  switch (raw.toLowerCase()) {
    case 'working':
    case 'work':
    case 'working-tree':
    case 'wt':
      return 'working';
    case 'branch':
    case 'base':
      return 'branch';
    case 'last-turn':
    case 'last':
    case 'turn':
      return 'last-turn';
    default:
      return undefined;
  }
}

function normalizeLayout(raw: string): DiffLayout | undefined {
  switch (raw.toLowerCase()) {
    case 'auto':
      return 'auto';
    case 'unified':
      return 'unified';
    case 'split':
      return 'split';
    default:
      return undefined;
  }
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n > 0 ? n : undefined;
}

export function parseDiffArgs(args: string[]): DiffArgsResult {
  let scope: DiffScope | undefined;
  let layout: DiffLayout | undefined;
  let base: string | undefined;
  let wordWrap = true;
  let width: number | undefined;
  let height: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--wrap') {
      wordWrap = true;
      continue;
    }
    if (arg === '--no-wrap') {
      wordWrap = false;
      continue;
    }
    if (arg === '--base' || arg === '--base-branch') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        return { ok: false, error: `Missing value for ${arg}.\n${USAGE}` };
      }
      base = next;
      i++;
      continue;
    }
    if (arg.startsWith('--base=')) {
      const value = arg.slice('--base='.length);
      if (!value) return { ok: false, error: `Missing value for --base.\n${USAGE}` };
      base = value;
      continue;
    }
    if (arg === '--width' || arg === '--height') {
      const next = args[i + 1];
      const n = parsePositiveInt(next);
      if (n === undefined) {
        return { ok: false, error: `Invalid value for ${arg}.\n${USAGE}` };
      }
      if (arg === '--width') width = n;
      else height = n;
      i++;
      continue;
    }
    if (arg.startsWith('--width=') || arg.startsWith('--height=')) {
      const eq = arg.indexOf('=');
      const key = arg.slice(0, eq);
      const n = parsePositiveInt(arg.slice(eq + 1));
      if (n === undefined) {
        return { ok: false, error: `Invalid value for ${key}.\n${USAGE}` };
      }
      if (key === '--width') width = n;
      else height = n;
      continue;
    }
    if (arg === '--scope' || arg === '--layout') {
      const next = args[i + 1];
      if (!next) return { ok: false, error: `Missing value for ${arg}.\n${USAGE}` };
      if (arg === '--scope') {
        const parsedScope = normalizeScope(next);
        if (!parsedScope) {
          return { ok: false, error: `Unknown scope "${next}".\n${USAGE}` };
        }
        scope = parsedScope;
      } else {
        const parsedLayout = normalizeLayout(next);
        if (!parsedLayout) {
          return { ok: false, error: `Unknown layout "${next}".\n${USAGE}` };
        }
        layout = parsedLayout;
      }
      i++;
      continue;
    }
    if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown option "${arg}".\n${USAGE}` };
    }
    if (!scope) {
      const parsedScope = normalizeScope(arg);
      if (parsedScope) {
        scope = parsedScope;
        continue;
      }
    }
    if (!layout) {
      const parsedLayout = normalizeLayout(arg);
      if (parsedLayout) {
        layout = parsedLayout;
        continue;
      }
    }
    return { ok: false, error: `Unexpected argument "${arg}".\n${USAGE}` };
  }

  return {
    ok: true,
    value: {
      scope: scope ?? 'working',
      layout: layout ?? 'auto',
      base,
      wordWrap,
      width,
      height,
    },
  };
}

export interface DiffCommandOptions {
  cwd?: string;
  width?: number;
  height?: number;
  getLastTurnDiff?: () => string | null | undefined;
}

function lastTurnSnapshot(patch: string | null | undefined): DiffSnapshot {
  if (!patch || patch.trim().length === 0) {
    return {
      scope: 'last-turn',
      files: [],
      emptyReason:
        'No last-turn diff available (no file edits recorded in the previous turn).',
    };
  }
  return snapshotFromPatch(patch, 'last-turn');
}

export async function runDiffCommand(
  args: string[],
  opts: DiffCommandOptions = {},
): Promise<string> {
  const parsed = parseDiffArgs(args);
  if (!parsed.ok) return parsed.error;
  const { scope, layout, base, wordWrap } = parsed.value;

  const cwd = opts.cwd ?? process.cwd();
  const width =
    parsed.value.width ?? opts.width ?? process.stdout.columns ?? 80;
  const height =
    parsed.value.height ?? opts.height ?? process.stdout.rows ?? 24;

  let snapshot: DiffSnapshot;
  if (scope === 'working') {
    snapshot = await collectWorkingDiff(cwd);
  } else if (scope === 'branch') {
    snapshot = await collectBranchDiff(cwd, base);
  } else {
    snapshot = lastTurnSnapshot(opts.getLastTurnDiff?.());
  }

  return renderDiffView(snapshot, { width, height, layout, wordWrap });
}

export const diffCommand: SlashCommand = {
  name: 'diff',
  description:
    'Review diffs (working|branch|last-turn; unified|split; read-only)',
  aliases: ['diffs'],
  async execute(args, ctx) {
    return runDiffCommand(args, {
      cwd: ctx.getCwd?.(),
      getLastTurnDiff: ctx.getLastTurnDiff,
    });
  },
};
