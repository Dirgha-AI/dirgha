/**
 * `dirgha hooks list|test` — inspect (and optionally test-run) the shell
 * lifecycle hooks defined in config.
 *
 * Event catalogue: the `hooks` object on `DirghaConfig` (cli/config.ts),
 * bridged into the agent loop by `buildAgentHooksFromConfig`
 * (hooks/config-bridge.ts). Recognised events are therefore
 * `before_turn`, `after_turn`, `before_tool_call`, `after_tool_call`.
 * This is deliberately NOT the `HookEvent` catalogue in hooks/registry.ts
 * (session_start, turn_start, …): that is an in-process registry with no
 * shell commands and no config surface.
 *
 * Effective config: resolved the same way `loadConfig` (cli/config.ts)
 * resolves it — user config (`~/.dirgha/config.json`) overlaid per-event
 * by project config (`<cwd>/.dirgha/config.json`) — with the same trust
 * gate: project `hooks` are stripped unless the project root is listed in
 * `~/.dirgha/trusted-projects.json`. Two deliberate differences from
 * `loadConfig`, both because this is a read-only inspector: it never
 * prompts to trust the project (so it never writes the trust store) and it
 * reports the disabled state on stdout (or in `--json`) instead of only on
 * stderr. Paths are computed from `homedir()` at call time, like
 * `loadConfig`'s user-config path.
 *
 * Execution: only `test --execute` spawns, and it mirrors
 * config-bridge.ts's `runHook` exactly (it is module-private there, so the
 * logic is copied with this note rather than imported): whitespace-split
 * `spawn(bin, args, { shell: false, env: safeEnvironment() })`, JSON
 * payload on stdin, 10s timeout → SIGTERM → exit 124. Because there is no
 * shell, commands get no redirection/quoting — `echo hi >> f` passes
 * `>>` and `f` as literal arguments. Unlike the bridge, `test` runs every
 * configured entry for the event (matcher filtering needs a real tool
 * call, which a test does not have) and reports all exit codes instead of
 * stopping at the first failure.
 *
 * Exit codes: 0 ok · 1 a tested hook command exited non-zero · 2 usage
 * error. `--help` is handled before any config read: zero side effects.
 */

import { spawn } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stderr, stdout } from 'node:process';
import { style, defaultTheme } from '../../tui/theme.js';
import { safeEnvironment } from '../../utils/env.js';
import type { Subcommand } from './index.js';

/** Config `hooks` events, in catalogue order (see header). */
export const HOOK_EVENTS = [
  'before_turn',
  'after_turn',
  'before_tool_call',
  'after_tool_call',
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

export interface HookCommandEntry {
  command: string;
  matcher?: string;
}

const HOOK_TIMEOUT_MS = 10_000; // config-bridge.ts runHook default

const EVENTS_LINE = HOOK_EVENTS.join(' · ');

export const HOOKS_USAGE = [
  'usage: dirgha hooks list [--json]',
  '       dirgha hooks test <event> [--execute] [--json]',
  '',
  'Lifecycle hooks are shell commands defined in the "hooks" object of',
  '~/.dirgha/config.json (project .dirgha/config.json hooks only load when',
  'the project is trusted).',
  '',
  'subcommands:',
  '  list            Show effective hooks (never executes anything)',
  '  test <event>    Show the commands for one event (nothing runs without --execute)',
  '',
  'options:',
  '  --execute       test only: actually run the commands (same invocation as the agent loop)',
  '  --json          Machine-readable output (one JSON object)',
  '  -h, --help      Show this help',
  '',
  `events: ${EVENTS_LINE}`,
  'exit codes: 0 ok · 1 a tested hook command exited non-zero · 2 usage error',
].join('\n');

export const HOOKS_LIST_USAGE = [
  'usage: dirgha hooks list [--json]',
  '',
  'Show the effective lifecycle hooks (user config overlaid by trusted',
  'project config), one entry per event. Never executes any hook command.',
  '',
  '  --json          Machine-readable: {hooks, events, projectHooksDisabledDueToTrust}',
  '  -h, --help      Show this help',
  '',
  `events: ${EVENTS_LINE}`,
].join('\n');

export const HOOKS_TEST_USAGE = [
  'usage: dirgha hooks test <event> [--execute] [--json]',
  '',
  'Without --execute, report the commands that would run for <event> and run',
  'nothing. With --execute, run them through the same spawn path the agent',
  'loop uses and report each exit code.',
  '',
  '  --execute       Run the commands (the only flag that spawns anything)',
  '  --json          Machine-readable: {event, dryRun, executed, commands, results, projectHooksDisabledDueToTrust}',
  '  -h, --help      Show this help',
  '',
  `events: ${EVENTS_LINE}`,
  'exit codes: 0 ok · 1 a hook command exited non-zero · 2 usage error',
].join('\n');

// ---------------------------------------------------------------------------
// Effective config resolution (mirrors cli/config.ts loadConfig + trust gate)
// ---------------------------------------------------------------------------

interface EffectiveHooks {
  /** Non-empty (and empty-array) event → entries, catalogue keys first. */
  hooks: Record<string, HookCommandEntry[]>;
  /** Per-event origin for display: project config wins when trusted. */
  sources: Record<string, 'user' | 'project'>;
  projectHooksDisabledDueToTrust: boolean;
  userConfigPath: string;
  projectConfigPath: string;
}

/** Same malformed-JSON policy/message as config.ts's readJson. */
async function readJsonPartial(path: string): Promise<Record<string, unknown>> {
  const text = await readFile(path, 'utf8').catch(() => undefined);
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    stderr.write(`[dirgha] Warning: ${path} contains malformed JSON — using defaults.\n`);
    return {};
  }
}

function normalizeEntries(raw: unknown): HookCommandEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: HookCommandEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.command !== 'string') continue;
    const entry: HookCommandEntry = { command: rec.command };
    if (typeof rec.matcher === 'string') entry.matcher = rec.matcher;
    out.push(entry);
  }
  return out;
}

/**
 * Normalise a raw `hooks` value to event → entries. Keys whose value is an
 * array are kept even when empty (config.ts merge replaces per-event, so
 * an explicit empty project array shadows the user's entries for that
 * event); malformed entries are dropped.
 */
function normalizeHooks(raw: unknown): Record<string, HookCommandEntry[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, HookCommandEntry[]> = {};
  for (const [event, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(value)) out[event] = normalizeEntries(value);
  }
  return out;
}

/** Mirror of config.ts readTrustStore, at call-time homedir(). */
async function readTrustStore(home: string): Promise<Set<string>> {
  try {
    const raw: unknown = JSON.parse(
      await readFile(join(home, '.dirgha', 'trusted-projects.json'), 'utf8'),
    );
    if (Array.isArray(raw)) return new Set(raw.map(String));
  } catch {
    /* missing/malformed trust store = trust nobody */
  }
  return new Set();
}

/** Mirror of config.ts resolveProjectRoot. */
async function resolveProjectRoot(cwd: string): Promise<string> {
  try {
    return await readlink(cwd);
  } catch {
    return cwd;
  }
}

async function resolveEffectiveHooks(cwd: string): Promise<EffectiveHooks> {
  const home = homedir();
  const userConfigPath = join(home, '.dirgha', 'config.json');
  const projectConfigPath = join(cwd, '.dirgha', 'config.json');
  const [userPartial, projectPartial] = await Promise.all([
    readJsonPartial(userConfigPath),
    readJsonPartial(projectConfigPath),
  ]);

  // Same gate as loadConfig: project `hooks` (any value !== undefined)
  // loads only for a trusted project root; otherwise it is stripped.
  const projectHooksPresent = projectPartial.hooks !== undefined;
  let projectHooksDisabledDueToTrust = false;
  if (projectHooksPresent) {
    const root = await resolveProjectRoot(cwd);
    const trusted = await readTrustStore(home);
    projectHooksDisabledDueToTrust = !trusted.has(root);
  }

  const userHooks = normalizeHooks(userPartial.hooks);
  const projectHooks =
    projectHooksPresent && !projectHooksDisabledDueToTrust
      ? normalizeHooks(projectPartial.hooks)
      : {};

  // Per-event overlay, mirroring merge()'s object spread for `hooks`.
  const hooks: Record<string, HookCommandEntry[]> = { ...userHooks, ...projectHooks };
  const sources: Record<string, 'user' | 'project'> = {};
  for (const event of Object.keys(hooks)) {
    sources[event] = event in projectHooks ? 'project' : 'user';
  }

  return {
    hooks,
    sources,
    projectHooksDisabledDueToTrust,
    userConfigPath,
    projectConfigPath,
  };
}

/** Catalogue events first (in catalogue order), then any extra config keys. */
function orderedEvents(hooks: Record<string, HookCommandEntry[]>): string[] {
  const present = Object.keys(hooks).filter((e) => (hooks[e]?.length ?? 0) > 0);
  const catalogue = HOOK_EVENTS.filter((e) => present.includes(e));
  const extras = present.filter((e) => !(HOOK_EVENTS as readonly string[]).includes(e)).sort();
  return [...catalogue, ...extras];
}

function trustDisabledNote(eff: EffectiveHooks): string {
  return (
    `Note: project hooks in ${eff.projectConfigPath} are disabled — this project is not ` +
    'trusted (untrusted project mcpServers/hooks are stripped at load). Run dirgha ' +
    "interactively in this project and answer 'y' to trust it to enable them."
  );
}

function entryJson(entry: HookCommandEntry): HookCommandEntry {
  return entry.matcher !== undefined
    ? { command: entry.command, matcher: entry.matcher }
    : { command: entry.command };
}

// ---------------------------------------------------------------------------
// Argument parsing (pure)
// ---------------------------------------------------------------------------

export interface HooksArgs {
  subcommand?: 'list' | 'test';
  event?: string;
  json: boolean;
  execute: boolean;
  help: boolean;
  helpTopic?: 'list' | 'test';
  error?: string;
}

function parseBooleanFlag(
  token: string,
  name: string,
): { value: boolean } | { error: string } {
  const eq = token.indexOf('=');
  if (eq < 0) return { value: true };
  const raw = token.slice(eq + 1);
  if (raw === 'true' || raw === '1') return { value: true };
  if (raw === 'false' || raw === '0') return { value: false };
  return { error: `--${name} expects a boolean value (got "${raw}")` };
}

/** Pure argv parser for the hooks tail. Never throws. Help wins over errors. */
export function parseHooksArgs(argv: string[]): HooksArgs {
  const out: HooksArgs = { json: false, execute: false, help: false };
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    out.help = true;
    if (argv[0] === 'list') out.helpTopic = 'list';
    else if (argv[0] === 'test') out.helpTopic = 'test';
    return out;
  }

  const sub = argv[0];
  if (sub === undefined) {
    return { ...out, error: 'missing subcommand (expected list or test)' };
  }
  if (sub !== 'list' && sub !== 'test') {
    return { ...out, error: `unknown subcommand "${sub}" (expected list or test)` };
  }
  out.subcommand = sub;

  const positionals: string[] = [];
  let endOfFlags = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '--json' || arg.startsWith('--json=')) {
      const parsed = parseBooleanFlag(arg, 'json');
      if ('error' in parsed) return { ...out, error: parsed.error };
      out.json = parsed.value;
      continue;
    }
    if (arg === '--execute' || arg.startsWith('--execute=')) {
      if (sub !== 'test') {
        return { ...out, error: '--execute is only valid for `dirgha hooks test`' };
      }
      const parsed = parseBooleanFlag(arg, 'execute');
      if ('error' in parsed) return { ...out, error: parsed.error };
      out.execute = parsed.value;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      return { ...out, error: `unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  if (sub === 'list') {
    if (positionals.length > 0) {
      return { ...out, error: `unexpected argument "${positionals[0]}" (list takes no arguments)` };
    }
    return out;
  }

  // sub === 'test'
  if (positionals.length === 0) {
    return { ...out, error: `missing <event> (valid events: ${HOOK_EVENTS.join(', ')})` };
  }
  if (positionals.length > 1) {
    return { ...out, error: `expected exactly one <event>, got ${positionals.length}` };
  }
  const event = positionals[0];
  if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
    return {
      ...out,
      error: `unknown event "${event}" (valid events: ${HOOK_EVENTS.join(', ')})`,
    };
  }
  out.event = event;
  return out;
}

function usageFor(args: HooksArgs): string {
  if (args.helpTopic === 'list') return HOOKS_LIST_USAGE;
  if (args.helpTopic === 'test') return HOOKS_TEST_USAGE;
  if (args.subcommand === 'list') return HOOKS_LIST_USAGE;
  if (args.subcommand === 'test') return HOOKS_TEST_USAGE;
  return HOOKS_USAGE;
}

// ---------------------------------------------------------------------------
// Execution (mirrors hooks/config-bridge.ts runHook — see header)
// ---------------------------------------------------------------------------

interface HookRunResult {
  exit: number;
  stdout: string;
  stderr: string;
}

/** Synthetic stand-in payload per event, same shape the bridge sends. */
function testPayload(event: HookEventName): unknown {
  switch (event) {
    case 'before_turn':
      return { event, turnIndex: 0, messages: [] };
    case 'after_turn':
      return { event, turnIndex: 0, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 } };
    case 'before_tool_call':
      return { event, call: { id: 'dirgha-hooks-test', name: '', input: {} } };
    case 'after_tool_call':
      return {
        event,
        call: { id: 'dirgha-hooks-test', name: '', input: {} },
        result: { content: '', isError: false },
      };
  }
}

async function runHookCommand(
  entry: HookCommandEntry,
  payload: unknown,
  timeoutMs = HOOK_TIMEOUT_MS,
): Promise<HookRunResult> {
  return new Promise((resolve) => {
    const [bin, ...rest] = entry.command.split(/\s+/);
    const child = spawn(bin, rest, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: safeEnvironment(),
    });
    let out = '';
    let err = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString('utf8');
    });
    child.on('error', () => {
      /* spawn failure handled by close handler (mirrors config-bridge) */
    });
    child.stdin.on('error', () => {
      /* swallow EPIPE: hook commands may not read stdin */
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exit: killed ? 124 : (code ?? 1), stdout: out, stderr: err });
    });
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch {
      /* swallow */
    }
  });
}

// ---------------------------------------------------------------------------
// Subcommand
// ---------------------------------------------------------------------------

async function runList(json: boolean, cwd: string): Promise<number> {
  const eff = await resolveEffectiveHooks(cwd);
  const events = orderedEvents(eff.hooks);

  if (json) {
    const hooks: Record<string, HookCommandEntry[]> = {};
    for (const event of events) hooks[event] = eff.hooks[event].map(entryJson);
    stdout.write(
      `${JSON.stringify({
        hooks,
        events: [...HOOK_EVENTS],
        projectHooksDisabledDueToTrust: eff.projectHooksDisabledDueToTrust,
      })}\n`,
    );
    return 0;
  }

  if (events.length === 0) {
    stdout.write(`${style(defaultTheme.muted, 'No hooks configured.')}\n`);
    stdout.write(
      `Hooks are shell commands defined in the "hooks" object of ${eff.userConfigPath}` +
        ` (and, when the project is trusted, ${eff.projectConfigPath}):\n`,
    );
    stdout.write(
      `  "hooks": { "before_turn": [{ "command": "…" }], "after_tool_call": [{ "command": "…" }] }\n`,
    );
    stdout.write(`Recognised events: ${EVENTS_LINE}\n`);
  } else {
    stdout.write(`${style(defaultTheme.accent, 'Hooks')}\n`);
    for (const event of events) {
      stdout.write(`${style(defaultTheme.accent, event)}:\n`);
      for (const entry of eff.hooks[event]) {
        const matcher = entry.matcher !== undefined ? `  (matcher: ${entry.matcher})` : '';
        const source = style(defaultTheme.muted, `  [${eff.sources[event] ?? 'user'}]`);
        stdout.write(`  - ${entry.command}${matcher}${source}\n`);
      }
    }
    stdout.write(`\n${style(defaultTheme.muted, `user config:    ${eff.userConfigPath}`)}\n`);
    stdout.write(`${style(defaultTheme.muted, `project config: ${eff.projectConfigPath}`)}\n`);
  }

  if (eff.projectHooksDisabledDueToTrust) {
    stdout.write(`${style(defaultTheme.warning, trustDisabledNote(eff))}\n`);
  }
  return 0;
}

function formatCaptured(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const capped = trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}…` : trimmed;
  return capped
    .split('\n')
    .map((line) => `    ${line}\n`)
    .join('');
}

async function runTest(args: HooksArgs, cwd: string): Promise<number> {
  const event = args.event as HookEventName;
  const eff = await resolveEffectiveHooks(cwd);
  const entries = (eff.hooks[event] ?? []).map(entryJson);

  if (!args.execute) {
    if (args.json) {
      stdout.write(
        `${JSON.stringify({
          event,
          dryRun: true,
          executed: false,
          commands: entries,
          results: [],
          projectHooksDisabledDueToTrust: eff.projectHooksDisabledDueToTrust,
        })}\n`,
      );
      return 0;
    }
    if (entries.length === 0) {
      stdout.write(`${style(defaultTheme.muted, `No hooks configured for ${event}.`)}\n`);
      stdout.write(
        `Define one in the "hooks" object of ${eff.userConfigPath} ` +
          `(events: ${EVENTS_LINE}).\n`,
      );
    } else {
      stdout.write(
        `${style(defaultTheme.accent, `Dry run for ${event}`)} — ${entries.length} command(s) would run (nothing executed; pass --execute to run):\n`,
      );
      for (const entry of entries) {
        const matcher = entry.matcher !== undefined ? `  (matcher: ${entry.matcher})` : '';
        stdout.write(`  - ${entry.command}${matcher}\n`);
      }
    }
    if (eff.projectHooksDisabledDueToTrust) {
      stdout.write(`${style(defaultTheme.warning, trustDisabledNote(eff))}\n`);
    }
    return 0;
  }

  const results: Array<HookCommandEntry & HookRunResult> = [];
  for (const entry of entries) {
    const result = await runHookCommand(entry, testPayload(event));
    results.push({ ...entry, ...result });
  }
  const failed = results.some((r) => r.exit !== 0);

  if (args.json) {
    stdout.write(
      `${JSON.stringify({
        event,
        dryRun: false,
        executed: true,
        commands: entries,
        results,
        projectHooksDisabledDueToTrust: eff.projectHooksDisabledDueToTrust,
      })}\n`,
    );
    return failed ? 1 : 0;
  }

  if (results.length === 0) {
    stdout.write(`${style(defaultTheme.muted, `No hooks configured for ${event} — nothing to run.`)}\n`);
  } else {
    stdout.write(`${style(defaultTheme.accent, `Test ${event}`)} — ${results.length} command(s):\n`);
    for (const result of results) {
      const mark = result.exit === 0 ? style(defaultTheme.success, '✓') : style(defaultTheme.danger, '✗');
      stdout.write(`  ${mark} ${result.command} — exit ${result.exit}\n`);
      stdout.write(formatCaptured(result.stdout));
      stdout.write(formatCaptured(result.stderr));
    }
  }
  if (eff.projectHooksDisabledDueToTrust) {
    stdout.write(`${style(defaultTheme.warning, trustDisabledNote(eff))}\n`);
  }
  return failed ? 1 : 0;
}

export const hooksSubcommand: Subcommand = {
  name: 'hooks',
  description: 'Inspect and test lifecycle hooks from config (list shows, test previews/runs one event)',
  async run(argv, ctx): Promise<number> {
    // Help first (T-333 pattern): zero side effects — no config read,
    // no spawn, no writes before this point.
    const args = parseHooksArgs(argv);
    if (args.help) {
      stdout.write(`${usageFor(args)}\n`);
      return 0;
    }
    if (args.error) {
      stderr.write(`dirgha hooks: ${args.error}\n${usageFor(args)}\n`);
      return 2;
    }
    if (args.subcommand === 'list') {
      return runList(args.json, ctx.cwd);
    }
    return runTest(args, ctx.cwd);
  },
};
