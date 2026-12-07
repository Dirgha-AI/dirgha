/**
 * `dirgha schedules receive` — the agent-side receiving end of the control
 * plane's schedule ticker (T-346 slice 4).
 *
 * Contract mirrored from the ticker (packages/control-plane
 * src/schedules/ticker.ts on ux12/schedules — mirrored here, not imported:
 * this package does not depend on the control-plane package):
 *   POST <DIRGHA_SCHEDULE_EXECUTOR_URL> with JSON body
 *   {scheduleId, workspaceId, name, cronExpr, command, dueAt}
 *   (`dueAt` = the occurrence that came due), and — when the control plane
 *   has DIRGHA_SCHEDULE_EXECUTOR_SECRET set — header
 *   `X-Dirgha-Schedule-Signature: sha256=<hex HMAC-SHA256 over the exact
 *   body bytes>`. The ticker POSTs to its configured URL as-is, so this
 *   receiver accepts POST on `/` and on `/execute`; other paths get 404.
 *   The ticker bounds each dispatch with its own timeout (default 10s,
 *   DIRGHA_SCHEDULE_EXECUTOR_TIMEOUT_MS). NOTE the race this creates: this
 *   receiver's execution timeout is also 10s, so a command killed at the
 *   receiver limit may reach the ticker just after its own abort. Set the
 *   ticker timeout above 10s if you need the response body of long
 *   commands; the outcome at the receiver (exit 124) is still recorded in
 *   the 200 response this receiver sends.
 *
 * Security order for every POST (nothing runs out of order):
 *   1. body size cap (64KiB retained; oversized -> 413)
 *   2. HMAC-SHA256 signature over the exact raw body, constant-time
 *      compare, BEFORE JSON parsing/gate/execution — but only when a
 *      secret is configured; missing/bad -> 401
 *   3. JSON parse + payload shape validation -> 400
 *   4. busy check: one execution at a time; concurrent POST -> 409
 *   5. Lokahi gate (below) -> 403 on deny / enforce-mode approval-required
 *   6. execution via the hooks bridge spawn pattern (below)
 *
 * Secret configuration: by default the receiver reads the same env name
 * the ticker signs with, DIRGHA_SCHEDULE_EXECUTOR_SECRET; `--secret-env
 * <NAME>` selects a different variable. An explicitly named variable that
 * is unset/blank is a startup failure (exit 1) — asking for signature
 * verification by name and silently downgrading to unsigned would be a
 * dishonest default. The one unsigned mode is the unnamed default: no
 * secret configured at all. That prints a loud stderr warning at startup
 * and then trusts loopback callers (the loopback trust assumption: any
 * local process can POST; the gate below is the remaining control). There
 * is deliberately no per-request unsigned marker — the startup warning is
 * the signal, and it names the env var to set.
 *
 * Gate: the same runtime permission path `dirgha browser` uses
 * (`evaluateBrowserGate` in browser.ts): `loadConfig` +
 * `resolveModulesConfig` + `createRuntimePermissionEngine(...).checkCall`
 * (src/safety/lokahi-runtime.ts) with a synthetic tool call
 * `{name:'shell', input:{command, scheduleId}}`. The runtime's
 * `extractToolIntent` shell branch maps that to
 * `{tool:'shell', action:'exec', target:<command>}` (S2-critical regex
 * included), so the gate evaluates the real stored command, and the
 * scheduleId rides along in the input for auditability without changing
 * the extracted intent (the browser selector precedent). It deliberately
 * does NOT use `createHeadlessPermissionEngine` (ask/verify): that engine
 * never returns requiresApproval and knows nothing of enforce/advisory
 * modes, which this receiver must distinguish.
 *
 * Gate outcomes:
 *   - `allowed:false` -> 403 `{outcome:"denied", reason}` (every mode;
 *     includes gate-evaluation failures and module-resolution errors —
 *     fail-closed, browser exit-3 precedent)
 *   - `requiresApproval` in enforce mode -> 403
 *     `{outcome:"approval-required", reason}`. The receiver is
 *     non-interactive: there is no approval bus on this path, so an
 *     unattended approval can never be granted here. Note that
 *     `DefaultPermissionEngine` marks every shell exec
 *     `requiresApproval:true`, so in enforce mode every schedule dispatch
 *     is blocked here — by an earlier specific deny where one exists, else
 *     as approval-required. That is the honest consequence of fail-closed
 *     enforce mode on a non-interactive receiver, not a bug.
 *   - `requiresApproval` in off/advisory modes -> proceed with a loud
 *     stderr note (browser precedent: in those modes the operator's own
 *     configured dispatch — executor URL + stored schedule command — is
 *     the standing instruction being executed, never a silent proceed)
 *
 * Execution (allowed only): mirrors hooks/config-bridge.ts `runHook` —
 * whitespace-split `spawn(bin, args, {shell:false, env:
 * safeEnvironment(), cwd})`, 10s timeout -> SIGTERM (a timed-out command
 * reports exitCode 124, the bridge's convention). There is no shell: no
 * quoting, redirection or operators — `node script.mjs` is the shape.
 * `cwd` is the receiver's own cwd (schedules carry no cwd today; the
 * payload has none). stdin is ignored. stdout/stderr are each captured
 * up to 8KiB; beyond that bytes are discarded and the response carries
 * `truncated:true`. There is no process-group kill (bridge precedent).
 *
 * Response contract — READ THIS before blaming the ticker: a command that
 * ran and exited non-zero is a COMPLETED dispatch, so the receiver
 * responds 200 `{outcome:"ran", exitCode, stdout, stderr, truncated}`
 * with the real exitCode. Only receiver-side failures are non-2xx
 * (400/401/403/404/405/409/413), which the ticker records as `failed`
 * (its claim-before-dispatch already stands — at-most-once per
 * occurrence, by the ticker's design). Reporting a ran-but-failed
 * command as HTTP 500 would conflate "the command failed" with "the
 * dispatch failed" and lie in the ticker's log.
 *
 * Binding: loopback (127.0.0.1) by default. A non-loopback `--host` is
 * refused (startup exit 1) unless DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE=1.
 * Why: this receiver executes stored shell commands for whoever can POST
 * with a valid signature — or anyone at all local when unsigned. Binding
 * beyond loopback widens that caller set to the network; the signature is
 * the only authentication, so remote binding is an explicit operator
 * opt-in, never a default.
 *
 * Shutdown: SIGINT/SIGTERM close the receiver (an in-flight command is
 * SIGTERMed so shutdown is not held hostage to the 10s execution timeout)
 * and the verb exits 0. `--help` is handled before any bind/env read:
 * zero side effects.
 *
 * CLI exit codes: 0 clean shutdown / help · 1 startup failure (port in
 * use, bad/refused host, explicit secret env unset) · 2 usage error.
 * Error JSON shape for non-gate failures is consistently `{error:"..."}`
 * on every status; gate failures use `{outcome, reason}` as above.
 */

import { spawn } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { stderr, stdout } from 'node:process';
import { loadConfig } from '../config.js';
import { resolveModulesConfig } from '../../safety/modules-config.js';
import { createRuntimePermissionEngine } from '../../safety/lokahi-runtime.js';
import type { PermissionDecision } from '../../tools/permission.js';
import { safeEnvironment } from '../../utils/env.js';
import type { Subcommand } from './index.js';

// ---------------------------------------------------------------------------
// Contract constants (mirror packages/control-plane ticker.ts — see header)
// ---------------------------------------------------------------------------

/** Header the ticker signs with; Node lower-cases incoming header names. */
export const SCHEDULE_SIGNATURE_HEADER = 'x-dirgha-schedule-signature';
export const SCHEDULE_SIGNATURE_HEADER_CANONICAL = 'X-Dirgha-Schedule-Signature';
/** Same env name the ticker reads its HMAC secret from (default here too). */
export const DEFAULT_SCHEDULE_RECEIVER_SECRET_ENV = 'DIRGHA_SCHEDULE_EXECUTOR_SECRET';
export const SCHEDULE_RECEIVER_ALLOW_REMOTE_ENV = 'DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE';

export const DEFAULT_SCHEDULE_RECEIVER_HOST = '127.0.0.1';
export const DEFAULT_SCHEDULE_RECEIVER_PORT = 8787;
/** Request bodies larger than this are rejected 413 (retained bytes). */
export const MAX_SCHEDULE_BODY_BYTES = 64 * 1024;
/** Per-stream stdout/stderr capture caps in the 200 response. */
export const MAX_SCHEDULE_CAPTURE_BYTES = 8 * 1024;
/** Execution timeout before SIGTERM (bridge runHook default; ticker default too). */
export const SCHEDULE_EXECUTION_TIMEOUT_MS = 10_000;

const ALLOWED_PATHS = new Set(['/', '/execute']);

/** Mirror of the ticker's ScheduleExecutionPayload (exact key set it sends). */
export interface ScheduleExecutionPayload {
  scheduleId: string;
  workspaceId: string;
  name: string;
  cronExpr: string;
  command: string;
  dueAt: string | null;
}

export const SCHEDULES_USAGE = [
  'usage: dirgha schedules receive [--port <n>] [--host <addr>] [--secret-env <NAME>] [--json]',
  '',
  'Receive schedule dispatches from the control-plane ticker and run each',
  'command locally — only through the Lokahi gate, only sequentially.',
  '',
  'subcommands:',
  '  receive         Listen for POST /execute (also POST /) schedule dispatches',
  '',
  '  -h, --help      Show this help (receive --help for the full contract)',
  'exit codes: 0 clean shutdown/help · 1 startup failure · 2 usage error',
].join('\n');

export const SCHEDULES_RECEIVE_USAGE = [
  'usage: dirgha schedules receive [--port <n>] [--host <addr>] [--secret-env <NAME>] [--json]',
  '',
  'POST contract (mirror of the control-plane ticker, exactly):',
  '  POST /execute or / (ticker URL is used as-is)   JSON {scheduleId, workspaceId,',
  '                                                  name, cronExpr, command, dueAt}',
  '  X-Dirgha-Schedule-Signature: sha256=<hex>       HMAC-SHA256 over the exact body',
  '                                                  bytes when a secret is configured',
  'Responses: 200 {outcome:"ran",exitCode,stdout,stderr,truncated} — a command that',
  'ran and exited non-zero is still 200 (completed dispatch; see exitCode).',
  'Receiver failures are non-2xx {error}: 400 malformed · 401 bad/missing signature',
  '· 403 {outcome:"denied"|"approval-required",reason} · 404 path · 405 method',
  '· 409 busy (one execution at a time) · 413 body over 64KiB.',
  '',
  'options:',
  '  --port <n>          Listen port (default 8787; 0 = ephemeral)',
  '  --host <addr>       Bind address (default 127.0.0.1 loopback only). A',
  '                      non-loopback host is refused unless env',
  '                      DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE=1: this receiver',
  '                      executes commands for whoever can POST validly, so',
  '                      network binding is an explicit opt-in, never default.',
  '  --secret-env <NAME> Env var holding the HMAC secret (default',
  '                      DIRGHA_SCHEDULE_EXECUTOR_SECRET — the same name the',
  '                      ticker signs with). Naming one that is unset refuses',
  '                      to start; only the unnamed default may run unsigned',
  '                      (loud startup warning; loopback callers are trusted).',
  '  --json              Startup line as one JSON object on stdout',
  '                      {url,host,port,secretConfigured}; diagnostics to stderr',
  '  -h, --help          Show this help (binds nothing)',
  '',
  'Execution: the stored command goes through the Lokahi runtime gate as a',
  'synthetic shell call first (deny -> 403 nothing runs; enforce-mode',
  'approval-required -> 403, this receiver cannot collect approvals). Allowed',
  'commands spawn whitespace-split with shell:false in the receiver cwd',
  'under safeEnvironment(), 10s timeout -> SIGTERM (exitCode 124), stdout/',
  'stderr captured to 8KiB each (truncated flag). No shell features.',
  'exit codes: 0 clean shutdown/help · 1 startup failure · 2 usage error',
].join('\n');

// ---------------------------------------------------------------------------
// Argument parsing (pure; hooks.ts verb patterns)
// ---------------------------------------------------------------------------

export interface SchedulesArgs {
  subcommand?: 'receive';
  /** Resolved port (default applied); 0 = ephemeral. */
  port: number;
  /** Explicit --host only; undefined = DEFAULT_SCHEDULE_RECEIVER_HOST. */
  host?: string;
  /** Explicit --secret-env value; undefined = default env name. */
  secretEnv?: string;
  secretEnvExplicit: boolean;
  json: boolean;
  help: boolean;
  helpTopic?: 'receive';
  error?: string;
}

/** Value for a `--name <value>` / `--name=<value>` flag (hooks.ts copy). */
function parseValueFlag(
  argv: string[],
  index: number,
  token: string,
  name: string,
): { value: string; nextIndex: number } | { error: string } {
  const eq = token.indexOf('=');
  if (eq >= 0) {
    const value = token.slice(eq + 1);
    if (value.length === 0) return { error: `--${name} requires a value` };
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.length === 0 || next.startsWith('-')) {
    return { error: `--${name} requires a value` };
  }
  return { value: next, nextIndex: index + 1 };
}

/** Boolean `--name[=true|false|1|0]` flag (hooks.ts copy). */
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

/** Pure argv parser for the schedules tail. Never throws. Help wins. */
export function parseSchedulesArgs(argv: string[]): SchedulesArgs {
  const out: SchedulesArgs = {
    port: DEFAULT_SCHEDULE_RECEIVER_PORT,
    secretEnvExplicit: false,
    json: false,
    help: false,
  };
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    out.help = true;
    if (argv[0] === 'receive') out.helpTopic = 'receive';
    return out;
  }

  const sub = argv[0];
  if (sub === undefined) {
    return { ...out, error: 'missing subcommand (expected receive)' };
  }
  if (sub !== 'receive') {
    return { ...out, error: `unknown subcommand "${sub}" (expected receive)` };
  }
  out.subcommand = 'receive';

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
    if (arg === '--port' || arg.startsWith('--port=')) {
      const parsed = parseValueFlag(argv, i, arg, 'port');
      if ('error' in parsed) return { ...out, error: parsed.error };
      const n = Number(parsed.value);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        return {
          ...out,
          error: `--port must be an integer between 0 and 65535 (got "${parsed.value}")`,
        };
      }
      out.port = n;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--host' || arg.startsWith('--host=')) {
      const parsed = parseValueFlag(argv, i, arg, 'host');
      if ('error' in parsed) return { ...out, error: parsed.error };
      out.host = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--secret-env' || arg.startsWith('--secret-env=')) {
      const parsed = parseValueFlag(argv, i, arg, 'secret-env');
      if ('error' in parsed) return { ...out, error: parsed.error };
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(parsed.value)) {
        return { ...out, error: `--secret-env must be an env var name (got "${parsed.value}")` };
      }
      out.secretEnv = parsed.value;
      out.secretEnvExplicit = true;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--json' || arg.startsWith('--json=')) {
      const parsed = parseBooleanFlag(arg, 'json');
      if ('error' in parsed) return { ...out, error: parsed.error };
      out.json = parsed.value;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      return { ...out, error: `unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  if (positionals.length > 0) {
    return {
      ...out,
      error: `unexpected argument "${positionals[0]}" (receive takes no arguments)`,
    };
  }
  return out;
}

function usageFor(args: SchedulesArgs): string {
  return args.helpTopic === 'receive' || args.subcommand === 'receive'
    ? SCHEDULES_RECEIVE_USAGE
    : SCHEDULES_USAGE;
}

// ---------------------------------------------------------------------------
// Secret / host resolution (pure helpers, exported for tests)
// ---------------------------------------------------------------------------

/**
 * Resolve the receiver HMAC secret from env. A trimmed-blank value counts
 * as unset (mirroring the ticker's envValue trim). An explicitly named
 * variable that is unset/blank is a startup error (fail-closed — see
 * header); the unnamed default simply yields `secret: null` (unsigned
 * loopback mode, warned loudly by the CLI layer).
 */
export function resolveScheduleReceiverSecret(
  secretEnvName: string,
  explicit: boolean,
  env: NodeJS.ProcessEnv,
): { secret: string | null; error?: string } {
  const raw = env[secretEnvName];
  const secret = raw !== undefined && raw.trim().length > 0 ? raw.trim() : null;
  if (secret !== null) return { secret };
  if (explicit) {
    return {
      secret: null,
      error:
        `--secret-env ${secretEnvName} was given but env ${secretEnvName} is unset/blank: ` +
        'refusing to start unsigned (fail-closed). Set it to the same secret the ' +
        'control-plane ticker signs with, or drop --secret-env to accept the ' +
        'unsigned loopback-trust default.',
    };
  }
  return { secret: null };
}

/** Loopback = `localhost`, `::1` (brackets tolerated), or 127.0.0.0/8. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  return isIP(h) === 4 && h.startsWith('127.');
}

/**
 * Startup refusal for a non-loopback bind without the explicit opt-in env.
 * Returns the refusal message, or null when binding may proceed.
 */
export function scheduleReceiverHostError(
  host: string,
  env: NodeJS.ProcessEnv,
): string | null {
  if (isLoopbackHost(host)) return null;
  if (env[SCHEDULE_RECEIVER_ALLOW_REMOTE_ENV] === '1') return null;
  return (
    `refusing to bind non-loopback host "${host}": this receiver executes ` +
    `stored shell commands for whoever can POST to it, and loopback is the ` +
    `safe default. To bind "${host}" anyway (signature becomes the only ` +
    `authentication — set a secret), restart with ${SCHEDULE_RECEIVER_ALLOW_REMOTE_ENV}=1.`
  );
}

/** Constant-time HMAC-SHA256 check of `sha256=<hex>` over the exact bytes. */
export function verifyScheduleSignature(
  secret: string,
  rawBody: Buffer,
  header: string | undefined,
): boolean {
  if (header === undefined) return false;
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/**
 * Validate a parsed JSON body against the ticker payload shape. Returns an
 * error string, or a normalized payload (missing optional string fields
 * default to '', missing dueAt to null; unknown fields ignored).
 */
export function validateSchedulePayload(
  value: unknown,
): { payload: ScheduleExecutionPayload } | { error: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { error: 'request body must be a JSON object (schedule execution payload)' };
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.scheduleId !== 'string' || rec.scheduleId.trim().length === 0) {
    return { error: 'payload.scheduleId must be a non-empty string' };
  }
  if (typeof rec.command !== 'string' || rec.command.trim().length === 0) {
    return { error: 'payload.command must be a non-empty string' };
  }
  for (const key of ['workspaceId', 'name', 'cronExpr'] as const) {
    if (rec[key] !== undefined && typeof rec[key] !== 'string') {
      return { error: `payload.${key} must be a string when present` };
    }
  }
  if (
    rec.dueAt !== undefined &&
    rec.dueAt !== null &&
    typeof rec.dueAt !== 'string'
  ) {
    return { error: 'payload.dueAt must be a string or null when present' };
  }
  return {
    payload: {
      scheduleId: rec.scheduleId,
      workspaceId: (rec.workspaceId as string | undefined) ?? '',
      name: (rec.name as string | undefined) ?? '',
      cronExpr: (rec.cronExpr as string | undefined) ?? '',
      command: rec.command,
      dueAt: (rec.dueAt as string | null | undefined) ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Lokahi gate (browser evaluateBrowserGate precedent — see header)
// ---------------------------------------------------------------------------

export type ScheduleGateDecision = PermissionDecision & { enforce: boolean };
export type ScheduleGate = (payload: ScheduleExecutionPayload) => Promise<ScheduleGateDecision>;

/**
 * Gate one schedule dispatch through the runtime permission engine with a
 * synthetic `shell` tool call. Modules resolve exactly as browser.ts does
 * (loadConfig + resolveModulesConfig, env DIRGHA_LOKAHI_* honored per
 * request — policy is re-read for every dispatch, never cached at startup).
 */
export async function evaluateScheduleGate(
  cwd: string,
  payload: ScheduleExecutionPayload,
  onAdvisory?: (message: string) => void,
): Promise<ScheduleGateDecision> {
  const note = onAdvisory ?? ((msg: string) => stderr.write(`${msg}\n`));
  const config = await loadConfig(cwd);
  const resolved = resolveModulesConfig({
    profile: config.profile,
    configured: config.modules,
    flags: {},
  });
  for (const warning of resolved.warnings) {
    note(`[dirgha] warning: ${warning}`);
  }
  const enforce = resolved.modules.lokahi.mode === 'enforce';
  if (resolved.errors.length > 0) {
    return {
      allowed: false,
      reason: resolved.errors.join('; '),
      requiresApproval: false,
      enforce,
    };
  }
  const engine = createRuntimePermissionEngine({
    cwd,
    modules: resolved.modules,
    onAdvisory: note,
  });
  return {
    ...engine.checkCall({
      id: `dirgha-schedules-receive-${payload.scheduleId}`,
      name: 'shell',
      input: { command: payload.command, scheduleId: payload.scheduleId },
    }),
    enforce,
  };
}

// ---------------------------------------------------------------------------
// Execution (config-bridge runHook spawn pattern — see header)
// ---------------------------------------------------------------------------

export interface ScheduleRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** Append up to `cap` bytes; returns bytes actually retained. */
function appendCapped(
  chunks: Buffer[],
  retained: number,
  chunk: Buffer,
  cap: number,
): number {
  if (retained >= cap) return 0;
  const slice = chunk.subarray(0, cap - retained);
  chunks.push(Buffer.from(slice));
  return slice.length;
}

/**
 * Run one allowed command: whitespace-split, shell:false,
 * safeEnvironment(), receiver cwd, timeout -> SIGTERM (exitCode 124,
 * bridge convention). Spawn failure reports 127 (shell convention for
 * "command not found"); a signal death without timeout reports its
 * (null) code as 1. `registerChild` lets the receiver SIGTERM the active
 * child on shutdown.
 */
export function runScheduleCommand(
  command: string,
  cwd: string,
  opts: {
    timeoutMs?: number;
    maxCaptureBytes?: number;
    registerChild?: (child: ReturnType<typeof spawn> | null) => void;
  } = {},
): Promise<ScheduleRunResult> {
  const timeoutMs = opts.timeoutMs ?? SCHEDULE_EXECUTION_TIMEOUT_MS;
  const cap = opts.maxCaptureBytes ?? MAX_SCHEDULE_CAPTURE_BYTES;
  return new Promise((resolve) => {
    const [bin, ...args] = command.trim().split(/\s+/);
    const child = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env: safeEnvironment(),
    });
    opts.registerChild?.(child);
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outRetained = 0;
    let errRetained = 0;
    let truncated = false;
    let timedOut = false;
    let spawnFailed = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      const kept = appendCapped(outChunks, outRetained, d, cap);
      outRetained += kept;
      if (kept < d.length) truncated = true;
    });
    child.stderr.on('data', (d: Buffer) => {
      const kept = appendCapped(errChunks, errRetained, d, cap);
      errRetained += kept;
      if (kept < d.length) truncated = true;
    });
    child.on('error', () => {
      /* spawn failure surfaces via close (mirrors config-bridge) */
      spawnFailed = true;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.registerChild?.(null);
      resolve({
        exitCode: timedOut ? 124 : typeof code === 'number' ? code : spawnFailed ? 127 : 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        truncated,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP receiver
// ---------------------------------------------------------------------------

export interface ScheduleReceiverOptions {
  cwd: string;
  /** Resolved secret value, or null/undefined for unsigned loopback mode. */
  secret?: string | null;
  /** Gate override (tests); default is evaluateScheduleGate (real Lokahi). */
  gate?: ScheduleGate;
  /** Execution timeout override (tests); default 10s. */
  timeoutMs?: number;
  /** Advisory/stderr notes; default writes to stderr. */
  onAdvisory?: (message: string) => void;
}

export interface ScheduleReceiver {
  listen(port: number, host: string): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  address(): { host: string; port: number } | null;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  } catch {
    /* socket already gone (shutdown race) — nothing to send to */
  }
}

interface ReadBodyResult {
  body: Buffer;
  overCap: boolean;
}

/**
 * Read the full body, retaining at most `cap` bytes. Beyond the cap bytes
 * are drained and discarded (memory stays bounded; the 413 is sent at end
 * of body so a well-formed client reliably receives it).
 */
function readBody(req: IncomingMessage, cap: number): Promise<ReadBodyResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let retained = 0;
    let overCap = false;
    req.on('data', (d: Buffer) => {
      if (overCap) return;
      if (retained + d.length > cap) {
        const slice = d.subarray(0, cap - retained);
        if (slice.length > 0) chunks.push(Buffer.from(slice));
        retained = cap;
        overCap = true;
        return;
      }
      chunks.push(d);
      retained += d.length;
    });
    req.on('end', () => resolve({ body: Buffer.concat(chunks), overCap }));
    req.on('error', reject);
  });
}

/**
 * Build the receiver server. Sequential by construction: `busy` is set
 * synchronously at dispatch (before the first await of gate/execution),
 * so a concurrent POST can only ever observe busy=true and get 409.
 */
export function createScheduleReceiver(opts: ScheduleReceiverOptions): ScheduleReceiver {
  const secret = opts.secret ?? null;
  const timeoutMs = opts.timeoutMs ?? SCHEDULE_EXECUTION_TIMEOUT_MS;
  const note =
    opts.onAdvisory ?? ((msg: string) => stderr.write(`${msg}\n`));
  const gate: ScheduleGate =
    opts.gate ?? ((payload) => evaluateScheduleGate(opts.cwd, payload, note));

  let busy = false;
  let activeChild: ReturnType<typeof spawn> | null = null;
  let closePromise: Promise<void> | null = null;

  const server: Server = createServer(async (req, res) => {
    try {
      const path = (req.url || '/').split('?')[0];
      if (!ALLOWED_PATHS.has(path)) {
        req.resume();
        sendJson(res, 404, { error: `not found: ${path}` });
        return;
      }
      if (req.method !== 'POST') {
        req.resume();
        sendJson(res, 405, { error: `method not allowed: ${req.method ?? 'unknown'} (POST required)` });
        return;
      }

      const { body, overCap } = await readBody(req, MAX_SCHEDULE_BODY_BYTES);
      if (overCap) {
        sendJson(res, 413, { error: `request body exceeds ${MAX_SCHEDULE_BODY_BYTES} bytes` });
        return;
      }

      // Authentication before parsing/gate/execution (constant-time).
      if (secret !== null) {
        const header = req.headers[SCHEDULE_SIGNATURE_HEADER];
        const headerValue = Array.isArray(header) ? header[0] : header;
        if (!verifyScheduleSignature(secret, body, headerValue)) {
          sendJson(res, 401, { error: 'invalid schedule signature' });
          return;
        }
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        sendJson(res, 400, { error: 'malformed JSON body' });
        return;
      }
      const validated = validateSchedulePayload(parsed);
      if ('error' in validated) {
        sendJson(res, 400, { error: validated.error });
        return;
      }
      const payload = validated.payload;

      // Busy check + claim are synchronous here (no await between), so
      // concurrent handlers cannot both pass. See header/notes on 409.
      if (busy) {
        sendJson(res, 409, { error: 'schedule receiver busy: one execution at a time' });
        return;
      }
      busy = true;
      try {
        let decision: ScheduleGateDecision;
        try {
          decision = await gate(payload);
        } catch (err) {
          // Fail-closed: a gate that cannot evaluate is a deny (browser
          // exit-3 precedent), never a silent proceed.
          sendJson(res, 403, {
            outcome: 'denied',
            reason: `gate evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
        if (!decision.allowed) {
          sendJson(res, 403, { outcome: 'denied', reason: decision.reason });
          return;
        }
        if (decision.requiresApproval && decision.enforce) {
          sendJson(res, 403, { outcome: 'approval-required', reason: decision.reason });
          return;
        }
        if (decision.requiresApproval) {
          note(
            `[dirgha schedules receive] note: shell command would require approval ` +
              `in enforce mode (${decision.reason}); proceeding (lokahi mode != enforce) ` +
              `on the operator's configured dispatch for schedule ${payload.scheduleId}`,
          );
        }

        const result = await runScheduleCommand(payload.command, opts.cwd, {
          timeoutMs,
          registerChild: (child) => {
            activeChild = child;
          },
        });
        // 200 even when exitCode != 0 — completed dispatch (see header).
        sendJson(res, 200, {
          outcome: 'ran',
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          truncated: result.truncated,
        });
      } finally {
        busy = false;
        activeChild = null;
      }
    } catch (err) {
      sendJson(res, 500, {
        error: `schedule receiver internal error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
  // Post-listen server errors must not crash the host process; listen()
  // surfaces startup errors through its own rejected promise.
  server.on('error', () => {});

  return {
    listen(port: number, host: string): Promise<{ host: string; port: number }> {
      return new Promise((resolveListen, rejectListen) => {
        const onError = (err: Error) => {
          server.removeListener('listening', onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          if (addr === null || typeof addr === 'string') {
            rejectListen(new Error('schedule receiver has no TCP address'));
            return;
          }
          resolveListen({ host: addr.address, port: addr.port });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    address(): { host: string; port: number } | null {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') return null;
      return { host: addr.address, port: addr.port };
    },
    close(): Promise<void> {
      if (closePromise !== null) return closePromise;
      closePromise = (async () => {
        // SIGTERM an in-flight command so close() is not held hostage to
        // the execution timeout; its handler still resolves (exit 124-ish
        // via signal death mapping) and attempts its now-pointless reply.
        if (activeChild !== null) {
          try {
            activeChild.kill('SIGTERM');
          } catch {
            /* already exited */
          }
        }
        if (!server.listening) return;
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          // Idle keep-alive sockets (ticker/fetch agents) must not hold
          // shutdown open; in-flight responses are left to finish.
          server.closeIdleConnections?.();
        });
      })();
      return closePromise;
    },
  };
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

// ---------------------------------------------------------------------------
// Subcommand
// ---------------------------------------------------------------------------

export const schedulesSubcommand: Subcommand = {
  name: 'schedules',
  description: 'Receive control-plane schedule dispatches and run them locally through the Lokahi gate (receive)',
  async run(argv, ctx): Promise<number> {
    // Help first (T-333 pattern): zero side effects — no bind, no env
    // secret read that could fail, no writes before this point.
    const args = parseSchedulesArgs(argv);
    if (args.help) {
      stdout.write(`${usageFor(args)}\n`);
      return 0;
    }
    if (args.error) {
      stderr.write(`dirgha schedules: ${args.error}\n${usageFor(args)}\n`);
      return 2;
    }

    const host = args.host ?? DEFAULT_SCHEDULE_RECEIVER_HOST;
    const hostError = scheduleReceiverHostError(host, process.env);
    if (hostError !== null) {
      stderr.write(`dirgha schedules receive: ${hostError}\n`);
      return 1;
    }

    const secretEnvName = args.secretEnv ?? DEFAULT_SCHEDULE_RECEIVER_SECRET_ENV;
    const resolvedSecret = resolveScheduleReceiverSecret(
      secretEnvName,
      args.secretEnvExplicit,
      process.env,
    );
    if (resolvedSecret.error) {
      stderr.write(`dirgha schedules receive: ${resolvedSecret.error}\n`);
      return 1;
    }
    const secret = resolvedSecret.secret;
    if (secret === null) {
      stderr.write(
        `[dirgha schedules receive] WARNING: no schedule executor secret configured ` +
          `(env ${secretEnvName} is unset/blank) — accepting UNSIGNED schedule ` +
          `dispatches. Any local process that can reach ${host}:${args.port} can ` +
          `ask this receiver to run a command (the Lokahi gate still applies). ` +
          `Set ${secretEnvName} to the same secret the control-plane ticker ` +
          `signs with (DIRGHA_SCHEDULE_EXECUTOR_SECRET on that side) to require ` +
          `an HMAC-SHA256 signature on every dispatch.\n`,
      );
    }

    const receiver = createScheduleReceiver({ cwd: ctx.cwd, secret });
    let info: { host: string; port: number };
    try {
      info = await receiver.listen(args.port, host);
    } catch (err) {
      stderr.write(
        `dirgha schedules receive: failed to start on ${host}:${args.port}: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      );
      await receiver.close();
      return 1;
    }

    const url = `http://${formatHostForUrl(info.host)}:${info.port}`;
    if (args.json) {
      stdout.write(
        `${JSON.stringify({
          url,
          host: info.host,
          port: info.port,
          secretConfigured: secret !== null,
        })}\n`,
      );
    } else {
      stdout.write(`dirgha schedules receive: listening on ${url}\n`);
      stdout.write(
        `  POST /execute (also POST /) · sequential: one execution at a time (concurrent -> 409)\n`,
      );
      stdout.write(
        `  cwd: ${ctx.cwd} · execution timeout ${SCHEDULE_EXECUTION_TIMEOUT_MS}ms -> SIGTERM (exitCode 124)\n`,
      );
      stdout.write(
        `  secret: ${secret !== null ? `configured (env ${secretEnvName}, never logged)` : 'NOT configured — unsigned loopback trust (see warning)'}\n`,
      );
      stdout.write('  Press Ctrl+C to stop.\n');
    }

    const onSignal = () => {
      // The finally below closes the receiver (SIGTERMs any in-flight
      // command first); resolving here is the clean-shutdown exit.
      resolveShutdown(0);
    };
    let resolveShutdown: (code: number) => void = () => {};
    const shutdown = new Promise<number>((resolve) => {
      resolveShutdown = resolve;
    });
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      return await shutdown;
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      await receiver.close();
    }
  },
};
