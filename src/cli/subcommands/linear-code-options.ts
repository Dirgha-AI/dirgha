/**
 * Pure, lightweight option handling shared by linear-code and CLI startup.
 *
 * This module deliberately imports only the existing flag parser: inspecting
 * local profiles must not load the agent engine or provider configuration.
 * Licensed under the Apache License, Version 2.0.
 */
import { isValueFlagToken, parseFlags, type ParsedFlags, type ParseFlagOptions } from '../flags.js';

/** Linear-only classifications never enter the shared parser's defaults. */
export const LINEAR_CODE_PARSE_OPTIONS = {
  booleanFlags: new Set(['mcp', 'reprepare']),
  valueFlags: new Set(['config', 'environment', 'session-id']),
  shortValueFlags: new Set(['e', 'i', 's']),
} satisfies ParseFlagOptions;

const LINEAR_CODE_VALUE_SHORT_FLAGS: Readonly<Record<string, string>> = {
  i: 'issue', e: 'environment', s: 'session-id',
};
const SINGLE_USE_FLAGS = new Set([
  'config', 'issue', 'title', 'environment', 'session-id', 'worktree-root',
  'timeout-ms', 'model', 'm', 'max-turns',
]);

/** Local aliases do not change shared parser behaviour for other commands. */
export function normalizeLinearCodeArgv(argv: readonly string[]): string[] {
  let positionalOnly = false;
  return argv.map((token) => {
    if (token === '--') positionalOnly = true;
    if (positionalOnly) return token;
    const match = /^-([ies])(?:=(.*))?$/.exec(token);
    const flag = match?.[1];
    return flag ? `--${LINEAR_CODE_VALUE_SHORT_FLAGS[flag]}${match?.[2] === undefined ? '' : `=${match[2]}`}` : token;
  });
}

/** Parse Linear argv without changing the shared parser's default classifications. */
export function parseLinearCodeFlags(argv: readonly string[]): ParsedFlags {
  return parseFlags(normalizeLinearCodeArgv(argv), LINEAR_CODE_PARSE_OPTIONS);
}

/** The first parsed action, including options before it and after `--`. */
export function isLinearCodeListTail(argv: readonly string[]): boolean {
  return parseLinearCodeFlags(argv).positionals[0] === 'list';
}

/**
 * The shared parser is intentionally last-value-wins for boolean/general CLI
 * use. Linear Code's scalar options are instead single-use, so a duplicate is
 * always a usage error rather than silently selecting another repository.
 */
export function repeatedLinearCodeOption(argv: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const token of argv) {
    if (token === '--') break;
    const match = /^--([^=]+)/.exec(token);
    const name = match?.[1] ?? (token === '-m' ? 'm' : undefined);
    if (!name || !SINGLE_USE_FLAGS.has(name)) continue;
    if (seen.has(name)) return name;
    seen.add(name);
  }
  return undefined;
}

const LINEAR_CODE_BOOLEAN_FLAGS = new Set(['json', 'help', 'h', 'mcp', 'reprepare']);

/**
 * Forward the command's own pre-verb flags as well as its untouched raw tail.
 * Other global flags keep their existing main-startup behavior. In particular,
 * do not reconstruct positionals or normalize values: legacy prompts retain
 * their exact argv entries and option ordering.
 */
export function extractLinearCodeCliTail(argv: readonly string[]): string[] | undefined {
  const tail: string[] = [];
  let found = false;
  let literal = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (found) { tail.push(token); continue; }
    if (token === '--') { literal = true; continue; }
    if (token === 'linear-code') { found = true; continue; }
    if (!literal && token.startsWith('-')) {
      const long = /^--([^=]+)/.exec(token)?.[1];
      const short = /^-([^=]+)/.exec(token)?.[1];
      const name = long ?? short;
      if (name === undefined) continue;
      const next = argv[index + 1];
      const consumesValue = isValueFlagToken(token, LINEAR_CODE_PARSE_OPTIONS) && next !== undefined && !next.startsWith('-');
      const forwardsLinearShort = /^-[ies](?:=|$)/.test(token);
      const forwarded = SINGLE_USE_FLAGS.has(name) || LINEAR_CODE_BOOLEAN_FLAGS.has(name)
        || forwardsLinearShort
        || (consumesValue && LINEAR_CODE_PARSE_OPTIONS.shortValueFlags.has(name));
      if (forwarded) tail.push(token);
      if (consumesValue) {
        if (forwarded) tail.push(next);
        index++;
      }
      continue;
    }
    // main dispatches only when the first parsed positional is this verb.
    // A different positional before it therefore is not Linear Code syntax.
    return undefined;
  }
  return found ? tail : undefined;
}
