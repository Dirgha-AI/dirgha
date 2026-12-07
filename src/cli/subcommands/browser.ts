/**
 * `dirgha browser <url>` — navigate the tinybrowser daemon to a URL,
 * optionally run gated click/type actions, and save a PNG screenshot
 * (Antigravity `/browser` parity; slice 2 adds click/type).
 *
 *   dirgha browser <url> [--screenshot <path>] [--out-dir <dir>]
 *                      [--binary <path>] [--json] [--timeout <ms>]
 *                      [--click <css>] [--type <css> <text>]
 *
 * Flow: gate (below) → locate tinybrowser (never downloaded) → plain
 * `tinybrowser daemon start` (retry once with `--no-sandbox` only when
 * stderr/output names Landlock) → CDP over the global WebSocket
 * (`/json/version` → `Target.createTarget` → flattened
 * `Target.attachToTarget` → `Page.enable`/`Page.navigate` →
 * `Page.loadEventFired` → gated actions in argv order → title/href →
 * `Page.captureScreenshot`) → write PNG → close target, and stop the
 * daemon only when this invocation started it.
 *
 * Slice-2 limits: at most one `--click` and one `--type` per invocation
 * (a repeat is a usage error), applied in argv order after load and
 * before the screenshot. Click does not wait for a load event the click
 * itself may trigger; type only focuses the element (`scrollIntoView` +
 * `focus`) and then sends `Input.insertText` — it does not clear any
 * existing value, send key events, or submit forms.
 *
 * Gate seam (the non-negotiable invariant): before any binary probe,
 * navigation, or screenshot, the URL goes through the same Lokahi
 * decision path tools use — `createRuntimePermissionEngine(...).checkCall`
 * with a synthetic `browser` tool call. Its `extractToolIntent`
 * (safety/lokahi-runtime.ts, browser branch) picks the first non-empty
 * of `url, href, endpoint, selector, action` as the target, so:
 *   goto  input `{action:'goto', url}`                     (slice 1, unchanged)
 *   click input `{action:'click', url:<currentUrl>, selector}` 
 *   type  input `{action:'type',  url:<currentUrl>, selector}` (text is
 *         deliberately NOT put in the gate input)
 * all extract to `{tool:'browser', action:'network', target:<url>}` —
 * the gate evaluates the (current) URL as a network target; the
 * selector rides along for auditability but does not change the
 * extracted intent. Acceptable for slice 2; a selector-aware intent
 * would need a lokahi-runtime change. EACH click/type action is gated
 * through `evaluateBrowserGate` immediately before it executes: a deny
 * (or enforce-mode approval requirement) mid-sequence stops the run
 * with exit 3, takes no screenshot, and reports the already-completed
 * actions on stderr. Modules are resolved the way `main.ts` does
 * (`loadConfig` + `resolveModulesConfig`) so org locks and profile
 * modes apply. This deliberately does NOT use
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
 * Exit codes: 0 ok · 1 usage/runtime (incl. action selector not found) ·
 * 2 tinybrowser binary absent · 3 permission-gate deny. `--json` success
 * emits `{url, finalUrl, title, screenshotPath, bytes, sandboxDisabled,
 * actions}` — the slice-1 keys plus additive `actions:[{kind, selector,
 * ok}]` (typed text is never included); all diagnostics go to stderr so
 * stdout stays parseable.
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
  'usage: dirgha browser <url> [--screenshot <path>] [--out-dir <dir>] [--binary <path>] [--json] [--timeout <ms>] [--click <css-selector>] [--type <css-selector> <text>]',
  '  <url>              http(s) URL to navigate to (required)',
  '  --screenshot <p>   Write the PNG screenshot to this exact path',
  '  --out-dir <dir>    Directory for the default screenshot name (default: ./dirgha-browser)',
  '  --binary <path>    Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --click <sel>      Click the element matching the CSS selector, after load (slice 2: at most one)',
  '  --type <sel> <txt> Focus the element matching the CSS selector and insert <txt> (slice 2: at most one)',
  '  --json             Machine-readable: {url,finalUrl,title,screenshotPath,bytes,sandboxDisabled,actions:[{kind,selector,ok}]}',
  '  --timeout <ms>     Navigation/load timeout in milliseconds (default: 30000)',
  '  -h, --help         Show this help',
  '  Exit codes: 0 ok · 1 usage/runtime · 2 tinybrowser not found · 3 denied by the permission gate',
  '  Actions run in argv order after navigate+load, before the screenshot, and each is permission-gated. tinybrowser is never downloaded.',
].join('\n');

export const TINYBROWSER_INSTALL_URL = 'https://github.com/tinybrowser-dev/tinybrowser';
export const TINYBROWSER_RELEASES_URL = 'https://github.com/tinybrowser-dev/tinybrowser/releases';

const DEFAULT_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Argument parsing (pure)
// ---------------------------------------------------------------------------

/** One gated page action requested on the command line (slice 2). */
export type BrowserActionSpec =
  | { kind: 'click'; selector: string }
  | { kind: 'type'; selector: string; text: string };

/** One completed page action, as recorded in `--json` output. */
export interface BrowserActionResult {
  kind: 'click' | 'type';
  selector: string;
  ok: boolean;
}

export interface BrowserArgs {
  url?: string;
  screenshot?: string;
  outDir?: string;
  binary?: string;
  /** `--click <css-selector>` (slice 2: at most one). */
  click?: string;
  /** `--type <css-selector> <text>` selector (slice 2: at most one). */
  typeSelector?: string;
  /** `--type <css-selector> <text>` text. */
  typeText?: string;
  /** Requested actions in argv order (click/type aliases above mirror these). */
  actions: BrowserActionSpec[];
  json: boolean;
  timeoutMs: number;
  help: boolean;
  error?: string;
}

const VALUE_FLAGS = new Set(['screenshot', 'out-dir', 'binary', 'timeout', 'click']);

/** Pure argv parser for the browser subcommand tail. Never throws. */
export function parseBrowserArgs(argv: string[]): BrowserArgs {
  const out: BrowserArgs = {
    json: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
    actions: [],
  };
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
      if (name === 'type') {
        // `--type <css-selector> <text>` (or `--type=<css-selector> <text>`):
        // the only two-value flag. The text is taken literally even when it
        // starts with a single '-'; a `--…` token there means the text was
        // omitted. Slice 2 allows a single --type.
        if (out.typeSelector !== undefined) {
          return {
            ...out,
            error: '--type may only be specified once (slice 2 limit: single --type)',
          };
        }
        let selector: string;
        if (inlineValue !== undefined) {
          if (inlineValue.length === 0) {
            return { ...out, error: '--type requires <css-selector> <text>' };
          }
          selector = inlineValue;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            return { ...out, error: '--type requires <css-selector> <text>' };
          }
          selector = next;
          i++;
        }
        const text = argv[i + 1];
        if (text === undefined || text.startsWith('--')) {
          return { ...out, error: '--type requires <css-selector> <text>' };
        }
        i++;
        out.typeSelector = selector;
        out.typeText = text;
        out.actions.push({ kind: 'type', selector, text });
        continue;
      }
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
      else if (name === 'click') {
        if (out.click !== undefined) {
          return {
            ...out,
            error: '--click may only be specified once (slice 2 limit: single --click)',
          };
        }
        out.click = value;
        out.actions.push({ kind: 'click', selector: value });
      }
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

// ---------------------------------------------------------------------------
// Gated page actions (slice 2): click / type
// ---------------------------------------------------------------------------

/** `Runtime.evaluate` expression for a click; throws in-page when absent. */
export function buildClickExpression(selector: string): string {
  return (
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); ` +
    `if (!el) throw new Error("dirgha browser: click selector not found: " + ${JSON.stringify(selector)}); ` +
    `el.click(); return "ok"; })()`
  );
}

/** `Runtime.evaluate` expression that scrolls to + focuses an element for typing. */
export function buildFocusExpression(selector: string): string {
  return (
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); ` +
    `if (!el) throw new Error("dirgha browser: type selector not found: " + ${JSON.stringify(selector)}); ` +
    `el.scrollIntoView({ block: "center" }); el.focus(); return "ok"; })()`
  );
}

/** Minimal CDP surface `executeBrowserActions` needs (satisfied by CdpClient). */
export interface BrowserCdpRequester {
  request(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<unknown>;
}

export interface BrowserActionGateDecision {
  allowed: boolean;
  requiresApproval: boolean;
  enforce: boolean;
  reason: string;
}

export type BrowserActionGateCheck = (
  action: BrowserActionSpec,
  currentUrl: string,
) => Promise<BrowserActionGateDecision>;

/**
 * A per-action gate verdict blocked execution. Carries the actions that
 * already completed so the caller can report them on stderr (the run
 * stops there: no further actions, no screenshot, exit 3).
 */
export class BrowserGateDeniedError extends Error {
  readonly completed: BrowserActionResult[];
  readonly action: BrowserActionSpec;
  constructor(message: string, completed: BrowserActionResult[], action: BrowserActionSpec) {
    super(message);
    this.name = 'BrowserGateDeniedError';
    this.completed = completed;
    this.action = action;
  }
}

export function formatCompletedActions(completed: readonly BrowserActionResult[]): string {
  if (completed.length === 0) return '(none)';
  return completed.map((a) => `${a.kind} ${JSON.stringify(a.selector)} ok`).join('; ');
}

function actionLabel(action: BrowserActionSpec): string {
  return `${action.kind} ${JSON.stringify(action.selector)}`;
}

/**
 * Gate, then execute, each action in order. See the file header for the
 * gate-intent shape. Execution errors (selector not found, CDP failure)
 * throw a plain Error — the caller maps those to exit 1; gate blocks
 * throw BrowserGateDeniedError (-> exit 3) with `completed` attached.
 * Typed text is never put in the gate input, the result records, or
 * any error message.
 */
export async function executeBrowserActions(opts: {
  client: BrowserCdpRequester;
  sessionId: string;
  actions: readonly BrowserActionSpec[];
  timeoutMs: number;
  currentUrl: string;
  gateCheck: BrowserActionGateCheck;
  onAdvisoryNote?: (message: string) => void;
  /** Re-read `location.href` after each action (a click may navigate). */
  refreshCurrentUrlFromPage?: boolean;
}): Promise<{ actions: BrowserActionResult[]; currentUrl: string }> {
  const completed: BrowserActionResult[] = [];
  let currentUrl = opts.currentUrl;

  for (const action of opts.actions) {
    let decision: BrowserActionGateDecision;
    try {
      decision = await opts.gateCheck(action, currentUrl);
    } catch (err) {
      throw new BrowserGateDeniedError(
        `${actionLabel(action)}: gate evaluation failed: ${describeError(err)}`,
        [...completed],
        action,
      );
    }
    if (!decision.allowed) {
      throw new BrowserGateDeniedError(
        `${actionLabel(action)}: ${decision.reason}`,
        [...completed],
        action,
      );
    }
    if (decision.requiresApproval && decision.enforce) {
      throw new BrowserGateDeniedError(
        `${actionLabel(action)}: approval required (${decision.reason}); ` +
          'this one-shot command cannot collect approvals - use the interactive/agent flow',
        [...completed],
        action,
      );
    }
    if (decision.requiresApproval) {
      opts.onAdvisoryNote?.(
        `dirgha browser: note: ${actionLabel(action)} would require approval in enforce mode ` +
          `(${decision.reason}); proceeding on explicit invocation (lokahi mode != enforce)\n`,
      );
    }

    try {
      if (action.kind === 'click') {
        parseEvaluateStringValue(
          await opts.client.request(
            'Runtime.evaluate',
            { expression: buildClickExpression(action.selector), returnByValue: true },
            opts.sessionId,
            opts.timeoutMs,
          ),
        );
      } else {
        parseEvaluateStringValue(
          await opts.client.request(
            'Runtime.evaluate',
            { expression: buildFocusExpression(action.selector), returnByValue: true },
            opts.sessionId,
            opts.timeoutMs,
          ),
        );
        await opts.client.request(
          'Input.insertText',
          { text: action.text },
          opts.sessionId,
          opts.timeoutMs,
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message.split('\n')[0] : String(err);
      throw new Error(`${actionLabel(action)} failed: ${detail}`);
    }

    completed.push({ kind: action.kind, selector: action.selector, ok: true });

    if (opts.refreshCurrentUrlFromPage) {
      try {
        const href = parseEvaluateStringValue(
          await opts.client.request(
            'Runtime.evaluate',
            { expression: 'location.href', returnByValue: true },
            opts.sessionId,
            opts.timeoutMs,
          ),
        );
        if (href) currentUrl = href;
      } catch {
        /* best-effort: keep the last known URL for the next gate check */
      }
    }
  }

  return { actions: completed, currentUrl };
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

/**
 * Gate one browser action. `action` defaults to `goto` (slice-1 call
 * shape and input are unchanged); `click`/`type` pass
 * `{action, url, selector}` — `extractToolIntent` maps all three to a
 * `network` check on `url` (see header). Typed text is never included.
 */
export async function evaluateBrowserGate(
  cwd: string,
  url: string,
  action: 'goto' | 'click' | 'type' = 'goto',
  selector?: string,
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
      id: `dirgha-browser-${action}`,
      name: 'browser',
      input:
        action === 'goto'
          ? { action: 'goto', url }
          : selector !== undefined
            ? { action, url, selector }
            : { action, url },
    }),
    enforce,
  };
}

// ---------------------------------------------------------------------------
// Subcommand
// ---------------------------------------------------------------------------

export const browserSubcommand: Subcommand = {
  name: 'browser',
  description: 'Navigate tinybrowser to a URL, optionally click/type, and save a PNG screenshot',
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
      stderr.write(`dirgha browser: only http(s) URLs are supported (got "${args.url}")\n`);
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

      // Slice 2: gated click/type actions, in argv order, after load and
      // before the screenshot. Each action re-gates against the current
      // URL (refreshed from the page after every action) immediately
      // before it executes; a gate block throws BrowserGateDeniedError
      // (handled below: exit 3, no screenshot), an execution failure
      // (e.g. selector not found) throws a plain Error (-> exit 1).
      let currentUrl = parsedUrl.href;
      let completedActions: BrowserActionResult[] = [];
      if (args.actions.length > 0) {
        const executed = await executeBrowserActions({
          client,
          sessionId,
          actions: args.actions,
          timeoutMs: args.timeoutMs,
          currentUrl,
          gateCheck: (action, url) =>
            evaluateBrowserGate(cwd, url, action.kind, action.selector),
          onAdvisoryNote: (message) => {
            stderr.write(message);
          },
          refreshCurrentUrlFromPage: true,
        });
        completedActions = executed.actions;
        currentUrl = executed.currentUrl;
      }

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
        ) || currentUrl;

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
        actions: completedActions,
      };

      if (args.json) {
        stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        stdout.write(`url: ${result.url}\n`);
        stdout.write(`final: ${result.finalUrl}\n`);
        stdout.write(`title: ${result.title || '(none)'}\n`);
        stdout.write(`screenshot: ${result.screenshotPath} (${result.bytes} bytes)\n`);
        if (result.actions.length > 0) {
          stdout.write(`actions: ${formatCompletedActions(result.actions)}\n`);
        }
        if (result.sandboxDisabled) {
          stdout.write('sandbox: disabled (host kernel lacks Landlock)\n');
        }
      }
    } catch (err) {
      if (err instanceof BrowserGateDeniedError) {
        // Mid-sequence gate block: stop, no screenshot (we never got
        // there), exit 3, and report what already ran.
        exitCode = 3;
        stderr.write(`dirgha browser: denied by permission gate: ${err.message}\n`);
        stderr.write(
          `dirgha browser: already completed actions: ${formatCompletedActions(err.completed)}\n`,
        );
      } else {
        exitCode = 1;
        stderr.write(`dirgha browser: ${describeError(err)}\n`);
      }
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
