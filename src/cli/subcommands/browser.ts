/**
 * `dirgha browser <url>` — navigate the tinybrowser daemon to a URL and
 * save a PNG screenshot (Antigravity `/browser` parity, slice 1:
 * navigate + screenshot artifact only; no click/input yet).
 *
 *   dirgha browser <url> [--screenshot <path>] [--out-dir <dir>]
 *                      [--binary <path>] [--json] [--timeout <ms>]
 *
 * Flow: gate (below) → locate tinybrowser (never downloaded) → plain
 * `tinybrowser daemon start` (retry once with `--no-sandbox` only when
 * stderr/output names Landlock) → CDP over the global WebSocket
 * (`/json/version` → `Target.createTarget` → flattened
 * `Target.attachToTarget` → `Page.enable`/`Page.navigate` →
 * `Page.loadEventFired` → `Runtime.evaluate` title/href →
 * `Page.captureScreenshot`) → write PNG → close target, and stop the
 * daemon only when this invocation started it.
 *
 * Gate seam (the non-negotiable invariant): before any binary probe,
 * navigation, or screenshot, the URL goes through the same Lokahi
 * decision path tools use — `createRuntimePermissionEngine(...).checkCall`
 * with a synthetic `browser`/`goto` tool call. Its `extractToolIntent`
 * maps that to `{tool:'browser', action:'network', target:<url>}`, so
 * manifest / WASM / policy checks evaluate the real URL. Modules are
 * resolved the way `main.ts` does (`loadConfig` + `resolveModulesConfig`)
 * so org locks and profile modes apply. This deliberately does NOT use
 * `createHeadlessPermissionEngine`: that engine refuses `browser` by
 * design for LLM-initiated calls in `ask`/`verify`.
 *
 * `decision.allowed` is authoritative; on deny this command prints the
 * reason, exits 3, and takes no screenshot. A `requiresApproval` verdict
 * blocks (exit 3) only when the resolved Lokahi mode is `enforce`
 * (team/enterprise profiles and org policy locks): this one-shot path has
 * no approval bus, and an escalate rule in enforce mode must never be
 * silently proceeded past because a human typed the URL. In `off` /
 * `advisory` modes (developer/safe-dev defaults) the explicit
 * `dirgha browser <url>` invocation IS the user's approval for that URL:
 * the command proceeds with a loud stderr advisory naming the would-be
 * approval requirement. Denies (`allowed:false`) block in every mode.
 *
 * Exit codes: 0 ok · 1 usage/runtime · 2 tinybrowser binary absent ·
 * 3 permission-gate deny. `--json` success emits exactly
 * `{url, finalUrl, title, screenshotPath, bytes, sandboxDisabled}`;
 * all diagnostics go to stderr so stdout stays parseable.
 */

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { stderr, stdout } from 'node:process';
import { promisify } from 'node:util';
import { loadConfig } from '../config.js';
import { resolveModulesConfig } from '../../safety/modules-config.js';
import { createRuntimePermissionEngine } from '../../safety/lokahi-runtime.js';
import type { PermissionDecision } from '../../tools/permission.js';
import type { Subcommand } from './index.js';

const execFileAsync = promisify(execFile);

export const BROWSER_USAGE = [
  'usage: dirgha browser <url> [--screenshot <path>] [--out-dir <dir>] [--binary <path>] [--json] [--timeout <ms>]',
  '  <url>              http(s) URL to navigate to (required)',
  '  --screenshot <p>   Write the PNG screenshot to this exact path',
  '  --out-dir <dir>    Directory for the default screenshot name (default: ./dirgha-browser)',
  '  --binary <path>    Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --json             Machine-readable: {url,finalUrl,title,screenshotPath,bytes,sandboxDisabled}',
  '  --timeout <ms>     Navigation/load timeout in milliseconds (default: 30000)',
  '  -h, --help         Show this help',
  '  Exit codes: 0 ok · 1 usage/runtime · 2 tinybrowser not found · 3 denied by the permission gate',
  '  Slice 1 is navigate + screenshot only (no click/input). tinybrowser is never downloaded.',
].join('\n');

export const TINYBROWSER_INSTALL_URL = 'https://github.com/tinybrowser-dev/tinybrowser';
export const TINYBROWSER_RELEASES_URL = 'https://github.com/tinybrowser-dev/tinybrowser/releases';

const DEFAULT_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Argument parsing (pure)
// ---------------------------------------------------------------------------

export interface BrowserArgs {
  url?: string;
  screenshot?: string;
  outDir?: string;
  binary?: string;
  json: boolean;
  timeoutMs: number;
  help: boolean;
  error?: string;
}

const VALUE_FLAGS = new Set(['screenshot', 'out-dir', 'binary', 'timeout']);

/** Pure argv parser for the browser subcommand tail. Never throws. */
export function parseBrowserArgs(argv: string[]): BrowserArgs {
  const out: BrowserArgs = { json: false, timeoutMs: DEFAULT_TIMEOUT_MS, help: false };
  const positionals: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--json') {
      out.json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (!VALUE_FLAGS.has(name)) {
        return { ...out, error: `unknown option: --${name}` };
      }
      let value: string;
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) {
          return { ...out, error: `--${name} requires a value` };
        }
        value = inlineValue;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          return { ...out, error: `--${name} requires a value` };
        }
        value = next;
        i++;
      }
      if (name === 'screenshot') out.screenshot = value;
      else if (name === 'out-dir') out.outDir = value;
      else if (name === 'binary') out.binary = value;
      else if (name === 'timeout') {
        if (!/^\d+$/.test(value) || Number.parseInt(value, 10) <= 0) {
          return { ...out, error: `--timeout must be a positive integer (got "${value}")` };
        }
        out.timeoutMs = Number.parseInt(value, 10);
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      return { ...out, error: `unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  if (positionals.length > 1) {
    return { ...out, error: `expected exactly one <url>, got ${positionals.length}` };
  }
  if (positionals.length === 1) out.url = positionals[0];
  return out;
}

// ---------------------------------------------------------------------------
// tinybrowser binary + daemon (pure helpers exported for tests)
// ---------------------------------------------------------------------------

/** `--binary` wins, then `$TINYBROWSER_BINARY`, then `tinybrowser` on PATH. */
export function resolveTinybrowserBinary(opts: {
  explicit?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = opts.env ?? process.env;
  return opts.explicit?.trim() || env.TINYBROWSER_BINARY?.trim() || 'tinybrowser';
}

export interface TinybrowserDaemonInfo {
  url: string;
  pid: number;
  port: number;
  host?: string;
  profile?: string;
}

/**
 * Parse the JSON line `tinybrowser daemon start` prints, e.g.
 * `{"profile":"default","pid":12345,"host":"127.0.0.1","port":41234,"url":"http://127.0.0.1:41234"}`.
 * Tolerates surrounding non-JSON lines. Derives `url` from `port` or
 * `port` from `url` when only one is present.
 */
export function parseDaemonJson(stdoutText: string): TinybrowserDaemonInfo {
  const trimmed = stdoutText.trim();
  const candidates: string[] = [];
  if (trimmed) candidates.push(trimmed);
  for (const line of trimmed.split(/\r?\n/).map((l) => l.trim()).reverse()) {
    if (line.startsWith('{') && line.endsWith('}')) candidates.push(line);
  }
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const rec = parsed as Record<string, unknown>;
    const urlValue = typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined;
    let portValue =
      typeof rec.port === 'number' && Number.isFinite(rec.port) ? Math.trunc(rec.port) : undefined;
    if (portValue === undefined && urlValue) {
      try {
        const p = Number.parseInt(new URL(urlValue).port, 10);
        if (Number.isFinite(p) && p > 0) portValue = p;
      } catch {
        /* fall through to the no-usable-endpoint error below */
      }
    }
    if (portValue === undefined && !urlValue) continue;
    if (portValue !== undefined && (portValue < 1 || portValue > 65_535)) continue;
    const url = urlValue ?? `http://127.0.0.1:${portValue}`;
    const port = portValue ?? Number.parseInt(new URL(url).port, 10);
    if (!Number.isFinite(port) || port < 1 || port > 65_535) continue;
    const pid =
      typeof rec.pid === 'number' && Number.isFinite(rec.pid) ? Math.trunc(rec.pid) : 0;
    const info: TinybrowserDaemonInfo = { url, pid, port };
    if (typeof rec.host === 'string' && rec.host.trim()) info.host = rec.host.trim();
    if (typeof rec.profile === 'string' && rec.profile.trim()) info.profile = rec.profile.trim();
    return info;
  }
  throw new Error(
    `could not parse tinybrowser daemon {url,pid,port} JSON from stdout: ${trimmed.slice(0, 200)}`,
  );
}

/** Retry-with-`--no-sandbox` detection: only a Landlock failure qualifies. */
export function shouldRetryWithoutSandbox(text: string): boolean {
  return text.toLowerCase().includes('landlock');
}

export function daemonStartArgs(noSandbox: boolean): string[] {
  return ['daemon', 'start', ...(noSandbox ? ['--no-sandbox'] : [])];
}

function binaryAbsentMessage(binary: string): string {
  return [
    `dirgha browser: tinybrowser not found (looked for "${binary}" via \`tinybrowser --version\`).`,
    `Install tinybrowser: ${TINYBROWSER_INSTALL_URL}`,
    `Releases: ${TINYBROWSER_RELEASES_URL}`,
    'Or point --binary <path> / $TINYBROWSER_BINARY at an existing tinybrowser executable.',
    'dirgha browser never downloads tinybrowser.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Screenshot path naming (pure)
// ---------------------------------------------------------------------------

export function screenshotFileName(url: string, now: Date): string {
  let host = 'page';
  try {
    host = new URL(url).hostname || 'page';
  } catch {
    host = 'page';
  }
  const safeHost =
    host.replace(/[^a-zA-Z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'page';
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  return `${safeHost}-${timestamp}.png`;
}

export function resolveScreenshotPath(opts: {
  cwd: string;
  url: string;
  now?: Date;
  screenshot?: string;
  outDir?: string;
}): string {
  if (opts.screenshot) return resolve(opts.cwd, opts.screenshot);
  const dir = resolve(opts.cwd, opts.outDir ?? 'dirgha-browser');
  return join(dir, screenshotFileName(opts.url, opts.now ?? new Date()));
}

// ---------------------------------------------------------------------------
// CDP framing / session routing (pure helpers) + minimal client
// ---------------------------------------------------------------------------

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  sessionId?: string;
  result?: unknown;
  error?: unknown;
}

/**
 * Frame one CDP message. Flattened-session commands carry `sessionId`;
 * browser-level commands (Target.*) pass no sessionId and must not.
 */
export function buildCdpMessage(
  id: number,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
): { id: number; method: string; params?: Record<string, unknown>; sessionId?: string } {
  const message: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string } = {
    id,
    method,
  };
  if (params !== undefined) message.params = params;
  if (sessionId !== undefined) message.sessionId = sessionId;
  return message;
}

/** Strict routing: when a session is expected, the message must name it. */
export function isCdpMessageForSession(message: CdpMessage, sessionId?: string): boolean {
  if (sessionId === undefined) return true;
  return message.sessionId === sessionId;
}

export function isPageLoadEvent(message: CdpMessage, sessionId?: string): boolean {
  return message.method === 'Page.loadEventFired' && isCdpMessageForSession(message, sessionId);
}

/** Extract the string value of a `Runtime.evaluate` result; throws on exceptions. */
export function parseEvaluateStringValue(result: unknown): string {
  if (typeof result !== 'object' || result === null) return '';
  const rec = result as Record<string, unknown>;
  const exception = rec.exceptionDetails as Record<string, unknown> | undefined;
  if (exception) {
    const text =
      (exception.exception as Record<string, unknown> | undefined)?.description ??
      exception.text ??
      'Runtime.evaluate threw';
    throw new Error(String(text).split('\n')[0]);
  }
  const inner = rec.result as Record<string, unknown> | undefined;
  const value = inner?.value;
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

export interface CdpSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  sessionId?: string;
  timer: ReturnType<typeof setTimeout>;
}

interface EventWaiter {
  method: string;
  sessionId?: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Minimal CDP client over Node's global WebSocket (no new dependencies). */
export class CdpClient {
  private readonly socket: CdpSocketLike;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly waiters = new Set<EventWaiter>();
  private closed = false;

  constructor(socket: CdpSocketLike) {
    this.socket = socket;
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown } | null)?.data;
      this.handleMessage(typeof data === 'string' ? data : String(data ?? ''));
    });
    socket.addEventListener('close', () => this.failAll(new Error('CDP socket closed')));
    socket.addEventListener('error', () => this.failAll(new Error('CDP socket error')));
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('CDP socket closed'));
    const id = this.nextId++;
    const message = buildCdpMessage(id, method, params, sessionId);
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, sessionId, timer });
      try {
        this.socket.send(JSON.stringify(message));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  waitForEvent(method: string, sessionId: string | undefined, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('CDP socket closed'));
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const waiter: EventWaiter = {
        method,
        sessionId,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          rejectPromise(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const message = parsed as CdpMessage;

    for (const waiter of [...this.waiters]) {
      if (message.method === waiter.method && isCdpMessageForSession(message, waiter.sessionId)) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(message.params ?? message);
      }
    }

    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (pending.sessionId !== undefined && message.sessionId !== pending.sessionId) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error !== undefined && message.error !== null) {
      const detail =
        typeof message.error === 'object'
          ? JSON.stringify(message.error)
          : String(message.error);
      pending.reject(new Error(`CDP error: ${detail}`));
    } else {
      pending.resolve(message.result);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('CDP socket closed'));
    try {
      this.socket.close();
    } catch {
      /* best-effort */
    }
  }

  private failAll(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.waiters.clear();
  }
}

type WebSocketConstructor = new (url: string) => CdpSocketLike & { readyState: number };

export async function connectCdpWebSocket(url: string, timeoutMs: number): Promise<CdpClient> {
  const WS = (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!WS) {
    throw new Error('global WebSocket is not available (Node >= 22 required)');
  }
  const socket = new WS(url);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolvePromise();
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      rejectPromise(new Error('CDP WebSocket connect failed'));
    });
  });
  return new CdpClient(socket);
}

// ---------------------------------------------------------------------------
// Process helpers (tinybrowser binary / daemon)
// ---------------------------------------------------------------------------

class TinybrowserExecError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  constructor(message: string, stdoutText: string, stderrText: string) {
    super(message);
    this.name = 'TinybrowserExecError';
    this.stdout = stdoutText;
    this.stderr = stderrText;
  }
}

async function execTinybrowser(
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(binary, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return {
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? ''),
    };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown; code?: unknown };
    const stdoutText = typeof e.stdout === 'string' ? e.stdout : '';
    const stderrText = typeof e.stderr === 'string' ? e.stderr : '';
    const message =
      typeof e.message === 'string' && e.message ? e.message : 'tinybrowser execution failed';
    throw new TinybrowserExecError(message, stdoutText, stderrText);
  }
}

/** Probe `<binary> --version`; any failure means "absent" for our purposes. */
export async function locateTinybrowserBinary(binary: string, cwd: string): Promise<boolean> {
  try {
    await execFileAsync(binary, ['--version'], {
      cwd,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

async function probeDaemonRunning(binary: string, cwd: string): Promise<boolean> {
  try {
    await execTinybrowser(binary, ['daemon', 'status'], cwd, 5_000);
    return true;
  } catch {
    return false;
  }
}

async function startTinybrowserDaemon(
  binary: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ info: TinybrowserDaemonInfo; sandboxDisabled: boolean }> {
  const execTimeout = Math.max(15_000, timeoutMs);
  try {
    const { stdout: out } = await execTinybrowser(binary, daemonStartArgs(false), cwd, execTimeout);
    return { info: parseDaemonJson(out), sandboxDisabled: false };
  } catch (err) {
    const combined =
      err instanceof TinybrowserExecError
        ? `${err.stderr}\n${err.stdout}\n${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    if (!shouldRetryWithoutSandbox(combined)) throw err;
    const { stdout: out } = await execTinybrowser(binary, daemonStartArgs(true), cwd, execTimeout);
    return { info: parseDaemonJson(out), sandboxDisabled: true };
  }
}

async function fetchCdpWebSocketUrl(port: number, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`tinybrowser /json/version returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    const wsUrl = data.webSocketDebuggerUrl;
    if (typeof wsUrl !== 'string' || !wsUrl) {
      throw new Error('tinybrowser /json/version did not return webSocketDebuggerUrl');
    }
    return wsUrl;
  } finally {
    clearTimeout(timer);
  }
}

function describeError(err: unknown): string {
  let text = '';
  if (err instanceof TinybrowserExecError) {
    text = err.stderr.trim() || err.stdout.trim() || err.message;
  } else if (err instanceof Error) {
    text = err.message;
  } else {
    text = String(err);
  }
  const first = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? 'unknown error';
  return first.length > 500 ? `${first.slice(0, 500)}…` : first;
}

// ---------------------------------------------------------------------------
// Permission gate (see header for the seam rationale)
// ---------------------------------------------------------------------------

export async function evaluateBrowserGate(
  cwd: string,
  url: string,
): Promise<PermissionDecision & { enforce: boolean }> {
  const config = await loadConfig(cwd);
  const resolved = resolveModulesConfig({
    profile: config.profile,
    configured: config.modules,
    flags: {},
  });
  for (const warning of resolved.warnings) {
    stderr.write(`[dirgha] warning: ${warning}\n`);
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
    onAdvisory: (msg) => {
      stderr.write(`${msg}\n`);
    },
  });
  return {
    ...engine.checkCall({
      id: 'dirgha-browser-goto',
      name: 'browser',
      input: { action: 'goto', url },
    }),
    enforce,
  };
}

// ---------------------------------------------------------------------------
// Subcommand
// ---------------------------------------------------------------------------

export const browserSubcommand: Subcommand = {
  name: 'browser',
  description: 'Navigate tinybrowser to a URL and save a PNG screenshot (navigate + screenshot only)',
  async run(argv, ctx): Promise<number> {
    // Help first (T-333 pattern): zero side effects — do not even probe
    // the tinybrowser binary, load config, or touch the filesystem.
    if (argv.includes('--help') || argv.includes('-h')) {
      stdout.write(`${BROWSER_USAGE}\n`);
      return 0;
    }

    const args = parseBrowserArgs(argv);
    if (args.error) {
      stderr.write(`dirgha browser: ${args.error}\n${BROWSER_USAGE}\n`);
      return 1;
    }
    if (!args.url) {
      stderr.write(`dirgha browser: missing <url>\n${BROWSER_USAGE}\n`);
      return 1;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(args.url);
    } catch {
      stderr.write(`dirgha browser: invalid URL "${args.url}" (expected e.g. https://example.com)\n`);
      return 1;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      stderr.write(`dirgha browser: only http(s) URLs are supported in slice 1 (got "${args.url}")\n`);
      return 1;
    }

    const cwd = ctx.cwd;

    // Gate BEFORE navigate (and before touching the binary/filesystem):
    // a deny exits 3 with a reason and takes no screenshot.
    let decision: Awaited<ReturnType<typeof evaluateBrowserGate>>;
    try {
      decision = await evaluateBrowserGate(cwd, args.url);
    } catch (err) {
      stderr.write(
        `dirgha browser: denied by permission gate: gate evaluation failed: ${describeError(err)}\n`,
      );
      return 3;
    }
    if (!decision.allowed) {
      stderr.write(`dirgha browser: denied by permission gate: ${decision.reason}\n`);
      return 3;
    }
    if (decision.requiresApproval && decision.enforce) {
      // Fail-closed in enforce mode: no approval bus exists on this
      // one-shot path, so an escalate verdict blocks like a deny (header).
      stderr.write(
        `dirgha browser: denied by permission gate: approval required (${decision.reason}); ` +
          `this one-shot command cannot collect approvals - use the interactive/agent flow\n`,
      );
      return 3;
    }
    if (decision.requiresApproval) {
      // Advisory/off modes: the explicit invocation is the user's approval
      // for this URL. Say so loudly on stderr; the gate verdict and its
      // reason are preserved in the decision for auditability.
      stderr.write(
        `dirgha browser: note: network action would require approval in enforce mode (${decision.reason}); ` +
          `proceeding on explicit invocation (lokahi mode != enforce)\n`,
      );
    }

    const binary = resolveTinybrowserBinary({ explicit: args.binary });
    if (!(await locateTinybrowserBinary(binary, cwd))) {
      stderr.write(`${binaryAbsentMessage(binary)}\n`);
      return 2;
    }

    let client: CdpClient | undefined;
    let targetId: string | undefined;
    let startedByUs = false;
    let sandboxDisabled = false;
    let exitCode = 0;

    try {
      // `daemon start` reuses an already-running daemon for the profile;
      // only stop a daemon this invocation actually started.
      startedByUs = !(await probeDaemonRunning(binary, cwd));
      const started = await startTinybrowserDaemon(binary, cwd, args.timeoutMs);
      sandboxDisabled = started.sandboxDisabled;

      const wsUrl = await fetchCdpWebSocketUrl(started.info.port, args.timeoutMs);
      client = await connectCdpWebSocket(wsUrl, args.timeoutMs);

      const created = (await client.request(
        'Target.createTarget',
        { url: 'about:blank' },
        undefined,
        args.timeoutMs,
      )) as Record<string, unknown> | null;
      targetId = typeof created?.targetId === 'string' ? created.targetId : undefined;
      if (!targetId) throw new Error('Target.createTarget did not return a targetId');

      const attached = (await client.request(
        'Target.attachToTarget',
        { targetId, flatten: true },
        undefined,
        args.timeoutMs,
      )) as Record<string, unknown> | null;
      const sessionId = typeof attached?.sessionId === 'string' ? attached.sessionId : undefined;
      if (!sessionId) throw new Error('Target.attachToTarget did not return a sessionId');

      await client.request('Page.enable', {}, sessionId, args.timeoutMs);

      // Register the load waiter BEFORE navigate so a fast load cannot
      // race past us; the .catch branch only marks it handled if the
      // navigate step below throws first (awaiting it still rethrows).
      const loadPromise = client.waitForEvent('Page.loadEventFired', sessionId, args.timeoutMs);
      loadPromise.catch(() => undefined);

      const nav = (await client.request(
        'Page.navigate',
        { url: parsedUrl.href },
        sessionId,
        args.timeoutMs,
      )) as Record<string, unknown> | null;
      if (typeof nav?.errorText === 'string' && nav.errorText) {
        throw new Error(`navigation failed: ${nav.errorText}`);
      }
      await loadPromise;

      const title = parseEvaluateStringValue(
        await client.request(
          'Runtime.evaluate',
          { expression: 'document.title', returnByValue: true },
          sessionId,
          args.timeoutMs,
        ),
      );
      const finalUrl =
        parseEvaluateStringValue(
          await client.request(
            'Runtime.evaluate',
            { expression: 'location.href', returnByValue: true },
            sessionId,
            args.timeoutMs,
          ),
        ) || parsedUrl.href;

      const shot = (await client.request(
        'Page.captureScreenshot',
        { format: 'png' },
        sessionId,
        args.timeoutMs,
      )) as Record<string, unknown> | null;
      const dataB64 = typeof shot?.data === 'string' ? shot.data : undefined;
      if (!dataB64) throw new Error('Page.captureScreenshot did not return base64 data');
      const png = Buffer.from(dataB64, 'base64');
      if (png.length === 0) throw new Error('Page.captureScreenshot returned empty PNG data');

      const screenshotPath = resolveScreenshotPath({
        cwd,
        url: args.url,
        screenshot: args.screenshot,
        outDir: args.outDir,
      });
      await mkdir(dirname(screenshotPath), { recursive: true });
      await writeFile(screenshotPath, png);

      const result = {
        url: args.url,
        finalUrl,
        title,
        screenshotPath,
        bytes: png.length,
        sandboxDisabled,
      };

      if (args.json) {
        stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        stdout.write(`url: ${result.url}\n`);
        stdout.write(`final: ${result.finalUrl}\n`);
        stdout.write(`title: ${result.title || '(none)'}\n`);
        stdout.write(`screenshot: ${result.screenshotPath} (${result.bytes} bytes)\n`);
        if (result.sandboxDisabled) {
          stdout.write('sandbox: disabled (host kernel lacks Landlock)\n');
        }
      }
    } catch (err) {
      exitCode = 1;
      stderr.write(`dirgha browser: ${describeError(err)}\n`);
    } finally {
      if (client && targetId) {
        try {
          await client.request('Target.closeTarget', { targetId }, undefined, 5_000);
        } catch {
          /* best-effort cleanup */
        }
      }
      try {
        client?.close();
      } catch {
        /* best-effort cleanup */
      }
      if (startedByUs) {
        try {
          await execTinybrowser(binary, ['daemon', 'stop'], cwd, 5_000);
        } catch {
          /* best-effort cleanup */
        }
      }
    }
    return exitCode;
  },
};
