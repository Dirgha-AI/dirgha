/**
 * Lifecycle hooks: config normalization, bounded command and HTTP execution,
 * failure policy, and audit logging.
 *
 * Canonical events:
 *   session_start · session_end · turn_end · pre_tool · post_tool
 *
 * Legacy config keys (`before_turn`, `after_turn`, `before_tool_call`,
 * `after_tool_call`) remain accepted and map onto the canonical events so
 * existing user configs keep working.
 *
 * Two transports are supported per hook entry:
 *
 *   command — executable + arguments (split on whitespace, no shell) with one
 *             JSON payload on stdin (default when `command` is set)
 *   http    — POST the same JSON payload to an absolute http(s) URL
 *             (`{ "type": "http", "url": "https://…" }` or `{ "url": "…" }`),
 *             with optional `headers` and an HMAC-SHA256 `secret` sent as
 *             `X-Dirgha-Signature: sha256=<hex>`. A 2xx JSON body may veto
 *             with `{ "block": true, "reason": "…" }` or
 *             `{ "decision": "block", "reason": "…" }`.
 *
 * Every hook runs with a bounded timeout (default 10s, capped at 5 minutes).
 * A hook that exits non-zero, returns a non-2xx status, times out, or fails
 * to spawn is a failure. What happens next is deterministic:
 *
 *   fail_closed — the gated action is refused / the run is marked blocked
 *   warn        — the failure is logged to stderr and audited, then ignored
 *   ignore      — the failure is audited only
 *
 * Policy precedence:
 *   1. `team`, `enterprise`, `robotics`, and `safe-dev` profiles always
 *      fail closed (cannot be weakened by config or per-hook overrides).
 *   2. Per-hook `onFailure` override.
 *   3. Config-level `hooks.failurePolicy`.
 *   4. Event default for the `developer` profile: fail_closed for
 *      `session_start`, `pre_tool`, and `turn_start` (legacy `before_turn`);
 *      warn for `session_end`, `turn_end`, and `post_tool`.
 *
 * Every invocation (success or failure) is appended to the local audit log
 * as `kind: "hook"` with event, transport, target, exit code / HTTP status,
 * timeout flag, policy, and outcome.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import type { DirghaProfile } from "../safety/modules-config.js";
import { safeEnvironment } from "../utils/env.js";

export type HookLifecycleEvent =
  | "session_start"
  | "session_end"
  | "turn_end"
  | "pre_tool"
  | "post_tool"
  /** Legacy `before_turn` maps here; kept for backwards compatibility. */
  | "turn_start";

export type HookFailurePolicy = "fail_closed" | "warn" | "ignore";

export type HookTransport = "command" | "http";

export interface HookEntryConfig {
  /** Transport. Defaults to `http` when `url` is set, otherwise `command`. */
  type?: HookTransport;
  /** Command hooks: executable + arguments, split on whitespace (no shell interpretation). */
  command?: string;
  /** HTTP hooks: absolute http(s) URL that receives the event JSON as a POST body. */
  url?: string;
  /** HTTP hooks: extra request headers (values must not contain CR/LF). */
  headers?: Record<string, string>;
  /** HTTP hooks: HMAC-SHA256 signing secret for `X-Dirgha-Signature: sha256=<hex>`. */
  secret?: string;
  /** Timeout in milliseconds (alias: `timeoutMs`). Default 10_000. */
  timeout?: number;
  timeoutMs?: number;
  /** Optional regex matched against the tool name (pre_tool / post_tool). */
  matcher?: string;
  /** Per-hook failure policy override (clamped to fail_closed on strict profiles). */
  onFailure?: HookFailurePolicy;
}

export interface HooksConfig {
  session_start?: HookEntryConfig[];
  session_end?: HookEntryConfig[];
  turn_end?: HookEntryConfig[];
  pre_tool?: HookEntryConfig[];
  post_tool?: HookEntryConfig[];
  /** Legacy aliases. */
  before_turn?: HookEntryConfig[];
  after_turn?: HookEntryConfig[];
  before_tool_call?: HookEntryConfig[];
  after_tool_call?: HookEntryConfig[];
  /** Config-level failure policy. */
  failurePolicy?: HookFailurePolicy;
}

export interface HookDefinition {
  event: HookLifecycleEvent;
  /** Config key the entry came from; also sent as `payload.event`. */
  sourceEvent: string;
  transport: HookTransport;
  /** Command string for command hooks; `POST <url>` display label for HTTP hooks. */
  command: string;
  /** HTTP hooks: validated target URL. */
  url?: string;
  /** HTTP hooks: extra request headers. */
  headers?: Record<string, string>;
  /** HTTP hooks: HMAC-SHA256 signing secret (never logged or printed). */
  secret?: string;
  /** Set when the entry is structurally invalid; the hook fails closed as configured. */
  invalid?: string;
  timeoutMs: number;
  matcher?: string;
  onFailure?: HookFailurePolicy;
}

export interface HookRunResult {
  event: HookLifecycleEvent;
  sourceEvent: string;
  command: string;
  transport: HookTransport;
  /** HTTP hooks: response status code when a response was received. */
  statusCode?: number;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  ok: boolean;
  /** A 2xx hook response that explicitly vetoed the action. */
  block?: { reason: string };
}

export interface HookEventOutcome {
  event: HookLifecycleEvent;
  blocked: boolean;
  reason?: string;
  results: HookRunResult[];
}

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_TIMEOUT_MS = 300_000;
const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const STRICT_PROFILES: ReadonlySet<string> = new Set([
  "safe-dev",
  "team",
  "enterprise",
  "robotics",
]);

const EVENT_SOURCES: Record<HookLifecycleEvent, Array<keyof HooksConfig>> = {
  session_start: ["session_start"],
  session_end: ["session_end"],
  turn_end: ["turn_end", "after_turn"],
  pre_tool: ["pre_tool", "before_tool_call"],
  post_tool: ["post_tool", "after_tool_call"],
  turn_start: ["before_turn"],
};

function normalizeTimeout(entry: HookEntryConfig): number {
  const raw = entry.timeoutMs ?? entry.timeout ?? DEFAULT_HOOK_TIMEOUT_MS;
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_HOOK_TIMEOUT_MS;
  return Math.min(Math.floor(raw), MAX_HOOK_TIMEOUT_MS);
}

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function validateHttpUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `invalid http hook url '${redactHookUrl(url)}'`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `http hook url must use http or https (got ${parsed.protocol})`;
  }
  if (parsed.username || parsed.password) {
    return "http hook url must not embed credentials; use headers instead";
  }
  return undefined;
}

function normalizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    if (!HEADER_NAME_RE.test(name)) continue;
    if (/[\r\n]/.test(value)) continue;
    out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function attachCommonFields(def: HookDefinition, raw: HookEntryConfig): HookDefinition {
  if (typeof raw.matcher === "string" && raw.matcher.length > 0) {
    def.matcher = raw.matcher;
  }
  if (
    raw.onFailure === "fail_closed" ||
    raw.onFailure === "warn" ||
    raw.onFailure === "ignore"
  ) {
    def.onFailure = raw.onFailure;
  }
  return def;
}

/** Flatten a hooks config into ordered, validated hook definitions. */
export function normalizeHookDefinitions(
  hooks: HooksConfig | undefined,
): HookDefinition[] {
  if (!hooks) return [];
  const defs: HookDefinition[] = [];
  for (const [event, keys] of Object.entries(EVENT_SOURCES) as Array<
    [HookLifecycleEvent, Array<keyof HooksConfig>]
  >) {
    for (const key of keys) {
      const list = hooks[key];
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        if (!raw || typeof raw !== "object") continue;
        if (raw.type !== undefined && raw.type !== "command" && raw.type !== "http") continue;
        const wantsHttp =
          raw.type === "http" ||
          (raw.type === undefined &&
            typeof raw.url === "string" &&
            typeof raw.command !== "string");
        if (wantsHttp) {
          const url = typeof raw.url === "string" ? raw.url.trim() : "";
          const def: HookDefinition = {
            event,
            sourceEvent: String(key),
            transport: "http",
            command: url ? `POST ${redactHookUrl(url)}` : "POST <missing url>",
            timeoutMs: normalizeTimeout(raw),
          };
          if (url) {
            def.url = url;
            const invalid = validateHttpUrl(url);
            if (invalid) def.invalid = invalid;
          } else {
            def.invalid = "http hook requires a url";
          }
          const headers = normalizeHeaders(raw.headers);
          if (headers) def.headers = headers;
          if (typeof raw.secret === "string" && raw.secret.length > 0) {
            def.secret = raw.secret;
          }
          defs.push(attachCommonFields(def, raw));
          continue;
        }
        if (typeof raw.command !== "string") continue;
        const command = raw.command.trim();
        if (!command) continue;
        const def: HookDefinition = {
          event,
          sourceEvent: String(key),
          transport: "command",
          command,
          timeoutMs: normalizeTimeout(raw),
        };
        defs.push(attachCommonFields(def, raw));
      }
    }
  }
  return defs;
}

/** Deterministic failure policy resolution (see module header). */
export function resolveHookFailurePolicy(opts: {
  profile?: DirghaProfile;
  event: HookLifecycleEvent;
  configPolicy?: HookFailurePolicy;
  entryPolicy?: HookFailurePolicy;
}): HookFailurePolicy {
  const profile = opts.profile ?? "developer";
  if (STRICT_PROFILES.has(profile)) return "fail_closed";
  if (opts.entryPolicy) return opts.entryPolicy;
  if (opts.configPolicy) return opts.configPolicy;
  if (
    opts.event === "pre_tool" ||
    opts.event === "session_start" ||
    opts.event === "turn_start"
  ) {
    return "fail_closed";
  }
  return "warn";
}

function matches(def: HookDefinition, toolName: string | undefined): boolean {
  if (!def.matcher) return true;
  if (!toolName) return false;
  try {
    return new RegExp(def.matcher).test(toolName);
  } catch {
    return false;
  }
}

/** Execute one hook command with JSON stdin and a hard timeout. */
export function runHookCommand(
  def: HookDefinition,
  payload: unknown,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<HookRunResult> {
  const timeoutMs = opts.timeoutMs ?? def.timeoutMs;
  const started = Date.now();
  const [bin, ...args] = def.command.split(/\s+/).filter(Boolean);

  return new Promise((resolve) => {
    if (!bin) {
      resolve({
        event: def.event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        transport: "command",
        exitCode: 127,
        timedOut: false,
        durationMs: 0,
        stdout: "",
        stderr: "empty hook command",
        ok: false,
      });
      return;
    }

    let settled = false;
    let out = "";
    let err = "";
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        event: def.event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        transport: "command",
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
        stdout: out,
        stderr: err,
        ok: !timedOut && exitCode === 0,
      });
    };

    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        env: {
          ...safeEnvironment(),
          ...(opts.env ?? {}),
          DIRGHA_HOOK_EVENT: def.sourceEvent,
        },
      });
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
      resolve({
        event: def.event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        transport: "command",
        exitCode: 127,
        timedOut: false,
        durationMs: Date.now() - started,
        stdout: "",
        stderr: err,
        ok: false,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* already exited */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }, 250);
      killTimer.unref?.();
    }, timeoutMs);

    const append = (current: string, chunk: Buffer | string): string => {
      if (Buffer.byteLength(current, "utf8") >= MAX_HOOK_OUTPUT_BYTES) return current;
      const next = current + chunk.toString();
      return Buffer.byteLength(next, "utf8") > MAX_HOOK_OUTPUT_BYTES
        ? next.slice(0, MAX_HOOK_OUTPUT_BYTES)
        : next;
    };

    child.stdout?.on("data", (d: Buffer | string) => {
      out = append(out, d);
    });
    child.stderr?.on("data", (d: Buffer | string) => {
      err = append(err, d);
    });
    child.on("error", (e) => {
      err = append(err, e.message);
      finish(127);
    });
    child.on("close", (code, signal) => {
      finish(timedOut ? 124 : (code ?? (signal ? 128 : 1)));
    });
    child.stdin?.on("error", () => {
      /* EPIPE when the hook ignores stdin is expected */
    });
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      /* swallow */
    }
  });
}

/** The JSON payload every hook receives: caller fields plus event identity. */
export function buildHookPayload(
  def: Pick<HookDefinition, "sourceEvent" | "event">,
  payload: unknown,
): Record<string, unknown> {
  const base =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { value: payload };
  return { ...base, event: def.sourceEvent, hookEvent: def.event };
}

/** Redact userinfo, query and hash from a URL for display and audit; invalid URLs are cut at the first ? or #. */
export function redactHookUrl(url: string): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    const query = parsed.search ? "?<redacted>" : "";
    const hash = parsed.hash ? "#<redacted>" : "";
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${query}${hash}`;
  } catch {
    const safe = url.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#@]*@/, "$1<redacted>@");
    const cut = safe.search(/[?#]/);
    if (cut < 0) return safe;
    return safe.slice(0, cut) + (safe[cut] === "#" ? "#<redacted>" : "?<redacted>");
  }
}

export interface HookHttpRequest {
  method: "POST";
  url: string;
  headers: Record<string, string>;
  body: string;
}

const SENSITIVE_HEADER_RE = /authorization|cookie|token|secret|key/i;

/**
 * Build the exact HTTP request an http hook sends. `redact` replaces
 * credential-like header values and the signature with `<redacted>` for
 * dry-run output and logs; the body is never redacted because it is the
 * event payload the caller already holds.
 */
export function buildHookHttpRequest(
  def: HookDefinition,
  payload: unknown,
  opts: { redact?: boolean } = {},
): HookHttpRequest {
  const body = JSON.stringify(buildHookPayload(def, payload));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "dirgha-hooks/1",
    "x-dirgha-hook-event": def.sourceEvent,
    "x-dirgha-hook-event-canonical": def.event,
    "x-dirgha-hook-id": createHash("sha256").update(body).digest("hex").slice(0, 16),
  };
  for (const [name, value] of Object.entries(def.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  if (def.secret) {
    const signature = createHmac("sha256", def.secret).update(body).digest("hex");
    headers["x-dirgha-signature"] = `sha256=${signature}`;
  }
  if (opts.redact) {
    for (const name of Object.keys(headers)) {
      if (name === "x-dirgha-signature" || SENSITIVE_HEADER_RE.test(name)) {
        headers[name] = "<redacted>";
      }
    }
  }
  const url = opts.redact ? redactHookUrl(def.url ?? "") : (def.url ?? "");
  return { method: "POST", url, headers, body };
}

export interface HookDryRunDescription {
  event: HookLifecycleEvent;
  sourceEvent: string;
  transport: HookTransport;
  timeoutMs: number;
  matcher?: string;
  onFailure?: HookFailurePolicy;
  /** Command hooks: argv split on whitespace. */
  argv?: string[];
  /** HTTP hooks: the exact request that would be sent (secrets redacted). */
  request?: HookHttpRequest;
  invalid?: string;
}

/** Describe what a hook would do without running or sending anything. */
export function describeHookRequest(
  def: HookDefinition,
  payload: unknown,
): HookDryRunDescription {
  const base: HookDryRunDescription = {
    event: def.event,
    sourceEvent: def.sourceEvent,
    transport: def.transport,
    timeoutMs: def.timeoutMs,
  };
  if (def.matcher) base.matcher = def.matcher;
  if (def.onFailure) base.onFailure = def.onFailure;
  if (def.invalid) base.invalid = def.invalid;
  if (def.transport === "http") {
    base.request = buildHookHttpRequest(def, payload, { redact: true });
  } else {
    base.argv = def.command.split(/\s+/).filter(Boolean);
  }
  return base;
}

async function readBoundedBody(response: Response, limit: number): Promise<string> {
  const body = response.body;
  if (!body) {
    const text = await response.text().catch(() => "");
    return text.length > limit ? text.slice(0, limit) : text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = limit - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    /* stream error: keep what was read */
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

export interface RunHookHttpOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** POST the hook payload to the configured URL with a hard timeout. */
export async function runHookHttp(
  def: HookDefinition,
  payload: unknown,
  opts: RunHookHttpOptions = {},
): Promise<HookRunResult> {
  const timeoutMs = opts.timeoutMs ?? def.timeoutMs;
  const started = Date.now();
  const base = {
    event: def.event,
    sourceEvent: def.sourceEvent,
    command: def.command,
    transport: "http" as const,
  };
  if (def.invalid || !def.url) {
    return {
      ...base,
      exitCode: 127,
      timedOut: false,
      durationMs: 0,
      stdout: "",
      stderr: def.invalid ?? "http hook has no url",
      ok: false,
    };
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return {
      ...base,
      exitCode: 127,
      timedOut: false,
      durationMs: 0,
      stdout: "",
      stderr: "fetch is not available in this runtime",
      ok: false,
    };
  }
  const request = buildHookHttpRequest(def, payload);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
      redirect: "manual",
    });
    const text = await readBoundedBody(response, MAX_HOOK_OUTPUT_BYTES);
    const ok = response.status >= 200 && response.status < 300;
    let block: { reason: string } | undefined;
    if (ok && text.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const decision =
          typeof parsed.decision === "string" ? parsed.decision.toLowerCase() : undefined;
        if (parsed.block === true || decision === "block") {
          block = {
            reason:
              typeof parsed.reason === "string" && parsed.reason.trim()
                ? parsed.reason.trim()
                : "hook blocked",
          };
        }
      } catch {
        /* a non-JSON 2xx body is a successful acknowledgement */
      }
    }
    return {
      ...base,
      statusCode: response.status,
      exitCode: ok ? 0 : response.status,
      timedOut: false,
      durationMs: Date.now() - started,
      stdout: ok ? text : "",
      stderr: ok ? "" : text.trim() || response.statusText || `HTTP ${response.status}`,
      ok,
      ...(block ? { block } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      exitCode: timedOut ? 124 : 127,
      timedOut,
      durationMs: Date.now() - started,
      stdout: "",
      stderr: timedOut ? `timed out after ${timeoutMs}ms` : message,
      ok: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Run one hook over its configured transport (command or http). */
export function runHook(
  def: HookDefinition,
  payload: unknown,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<HookRunResult> {
  if (def.transport === "http") {
    return runHookHttp(def, payload, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    });
  }
  return runHookCommand(def, buildHookPayload(def, payload), opts);
}

export interface LifecycleHookRunnerOptions {
  hooks?: HooksConfig;
  profile?: DirghaProfile;
  sessionId: string;
  cwd?: string;
  audit?: (entry: {
    kind: string;
    actor?: string;
    summary?: string;
    [key: string]: unknown;
  }) => Promise<void> | void;
  onLog?: (line: string) => void;
}

export interface LifecycleHookRunner {
  readonly definitions: readonly HookDefinition[];
  readonly failClosedViolations: readonly { event: HookLifecycleEvent; reason: string }[];
  runEvent(
    event: HookLifecycleEvent,
    payload: Record<string, unknown>,
    opts?: { toolName?: string },
  ): Promise<HookEventOutcome>;
  sessionStart(payload: Record<string, unknown>): Promise<HookEventOutcome>;
  sessionEnd(payload: Record<string, unknown>): Promise<HookEventOutcome>;
  turnEnd(payload: Record<string, unknown>): Promise<HookEventOutcome>;
  preTool(
    call: { id: string; name: string; input: unknown },
    extra?: Record<string, unknown>,
  ): Promise<HookEventOutcome>;
  postTool(
    call: { id: string; name: string; input: unknown },
    result: { content: string; isError?: boolean },
    extra?: Record<string, unknown>,
  ): Promise<HookEventOutcome>;
  flush(): Promise<void>;
}

class LifecycleHookRunnerImpl implements LifecycleHookRunner {
  readonly definitions: readonly HookDefinition[];
  readonly failClosedViolations: Array<{ event: HookLifecycleEvent; reason: string }> = [];
  private readonly profile?: DirghaProfile;
  private readonly sessionId: string;
  private readonly configPolicy?: HookFailurePolicy;
  private readonly auditFn?: LifecycleHookRunnerOptions["audit"];
  private readonly onLog: (line: string) => void;
  private readonly pendingAudits = new Set<Promise<void>>();

  constructor(opts: LifecycleHookRunnerOptions & { configPolicy?: HookFailurePolicy }) {
    this.definitions = normalizeHookDefinitions(opts.hooks);
    this.profile = opts.profile;
    this.sessionId = opts.sessionId;
    this.configPolicy = opts.configPolicy ?? opts.hooks?.failurePolicy;
    this.auditFn = opts.audit;
    this.onLog =
      opts.onLog ??
      ((line) => {
        process.stderr.write(`${line}\n`);
      });
  }

  private recordAudit(entry: Record<string, unknown>): void {
    if (!this.auditFn) return;
    try {
      const p = Promise.resolve(
        this.auditFn({
          kind: "hook",
          actor: this.sessionId,
          ...entry,
        }),
      ).catch(() => {
        /* audit failures must never break a run */
      });
      this.pendingAudits.add(p);
      void p.finally(() => this.pendingAudits.delete(p));
    } catch {
      /* swallow */
    }
  }

  async runEvent(
    event: HookLifecycleEvent,
    payload: Record<string, unknown>,
    opts: { toolName?: string } = {},
  ): Promise<HookEventOutcome> {
    const results: HookRunResult[] = [];
    for (const def of this.definitions) {
      if (def.event !== event) continue;
      if (!matches(def, opts.toolName)) continue;

      const result = await runHook(def, payload);
      results.push(result);

      const policy = resolveHookFailurePolicy({
        profile: this.profile,
        event,
        configPolicy: this.configPolicy,
        entryPolicy: def.onFailure,
      });
      const target = def.transport === "http" && def.url ? { url: redactHookUrl(def.url) } : {};

      if (result.ok && result.block) {
        const reason = result.block.reason;
        this.recordAudit({
          summary: `${event} ${def.sourceEvent} vetoed (${result.durationMs}ms)`,
          event,
          sourceEvent: def.sourceEvent,
          command: def.command,
          transport: result.transport,
          ...target,
          ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
          exitCode: 0,
          timedOut: false,
          policy,
          outcome: "vetoed",
          durationMs: result.durationMs,
          detail: reason.slice(0, 1000),
        });
        return { event, blocked: true, reason, results };
      }

      if (result.ok) {
        this.recordAudit({
          summary: `${event} ${def.sourceEvent} ok (${result.durationMs}ms)`,
          event,
          sourceEvent: def.sourceEvent,
          command: def.command,
          transport: result.transport,
          ...target,
          ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
          exitCode: 0,
          timedOut: false,
          policy,
          outcome: "ok",
          durationMs: result.durationMs,
        });
        continue;
      }

      const detail =
        result.stderr.trim() ||
        result.stdout.trim() ||
        (result.timedOut
          ? `timed out after ${def.timeoutMs}ms`
          : `exit=${result.exitCode}`);
      const reason = `hook ${def.sourceEvent} failed (${result.timedOut ? "timeout" : `exit ${result.exitCode}`}): ${detail}`;
      const outcome =
        policy === "fail_closed"
          ? "blocked"
          : policy === "warn"
            ? "warned"
            : "ignored";

      this.recordAudit({
        summary: `${event} ${def.sourceEvent} ${outcome} (${result.timedOut ? "timeout" : `exit=${result.exitCode}`})`,
        event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        transport: result.transport,
        ...target,
        ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        policy,
        outcome,
        durationMs: result.durationMs,
        detail: detail.slice(0, 1000),
      });

      if (policy === "fail_closed") {
        this.failClosedViolations.push({ event, reason });
        this.onLog(`[dirgha] ${reason} (policy=fail_closed)`);
        return { event, blocked: true, reason, results };
      }
      if (policy === "warn") {
        this.onLog(`[dirgha] ${reason} (policy=warn)`);
      }
    }
    return { event, blocked: false, results };
  }

  sessionStart(payload: Record<string, unknown>): Promise<HookEventOutcome> {
    return this.runEvent("session_start", payload);
  }

  sessionEnd(payload: Record<string, unknown>): Promise<HookEventOutcome> {
    return this.runEvent("session_end", payload);
  }

  turnEnd(payload: Record<string, unknown>): Promise<HookEventOutcome> {
    return this.runEvent("turn_end", payload);
  }

  preTool(
    call: { id: string; name: string; input: unknown },
    extra: Record<string, unknown> = {},
  ): Promise<HookEventOutcome> {
    return this.runEvent(
      "pre_tool",
      { sessionId: this.sessionId, call, ...extra },
      { toolName: call.name },
    );
  }

  postTool(
    call: { id: string; name: string; input: unknown },
    result: { content: string; isError?: boolean },
    extra: Record<string, unknown> = {},
  ): Promise<HookEventOutcome> {
    return this.runEvent(
      "post_tool",
      {
        sessionId: this.sessionId,
        call,
        result: { content: result.content, isError: result.isError === true },
        ...extra,
      },
      { toolName: call.name },
    );
  }

  async flush(): Promise<void> {
    while (this.pendingAudits.size > 0) {
      await Promise.allSettled([...this.pendingAudits]);
    }
  }
}

export function createLifecycleHookRunner(
  opts: LifecycleHookRunnerOptions & { configPolicy?: HookFailurePolicy },
): LifecycleHookRunner {
  return new LifecycleHookRunnerImpl(opts);
}
