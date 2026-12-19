/**
 * In-process fake remote sandbox provider (DI8 fixture).
 *
 * Emulates the full remote contract without any network or real isolation.
 * Used by contract tests for lifecycle, region pinning, egress enforcement,
 * secret injection/redaction, browser context isolation and cleanup. It is
 * explicitly a test fixture: `describe().reason` says so, and callers that
 * need real containment must use a real adapter tier.
 */

import { posix } from "node:path";
import {
  EgressBlockedError,
  EgressGate,
  resolveEgressPolicy,
} from "./egress.js";
import {
  SecretBroker,
  type MaterializedSecrets,
  type SecretLease,
} from "./secrets.js";
import {
  RemoteProviderError,
  RemoteRegionError,
  RemoteSandboxDestroyedError,
  RemoteSandboxError,
  RemoteSandboxNotFoundError,
  RemoteSandboxUnavailableError,
  mergeCapabilities,
  normalizeRegion,
  validateRegionConfig,
  validateRemotePath,
  validateTtlSeconds,
  type RemoteAvailability,
  type RemoteBrowserCookie,
  type RemoteBrowserNavigateResult,
  type RemoteBrowserSession,
  type RemoteCreateOptions,
  type RemoteDownloadResult,
  type RemoteExecOptions,
  type RemoteExecResult,
  type RemoteIsolationTier,
  type RemoteSandboxAdapter,
  type RemoteSandboxCapabilities,
  type RemoteSandboxDescriptor,
  type RemoteSandboxEvent,
  type RemoteSandboxEventType,
  type RemoteSandboxInfo,
  type RemoteSandboxStatus,
  type RemoteSnapshot,
  type RemoteUploadOptions,
} from "./remote.js";

export interface FakeExecContext {
  sandboxId: string;
  region: string;
  command: string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  pipeSecrets?: string[];
  files: Record<string, string>;
  readFile(path: string): string | undefined;
}

export interface FakeRemoteSandboxConfig {
  provider?: string;
  region?: string;
  enabled?: boolean;
  unavailableReason?: string;
  clock?: () => number;
  fetchImpl?: typeof fetch;
  broker?: SecretBroker;
  capabilities?: Partial<RemoteSandboxCapabilities>;
  execHandler?: (ctx: FakeExecContext) => RemoteExecResult | Promise<RemoteExecResult>;
}

interface FakeFile {
  content: string;
  mode: number;
}

interface FakeBrowserState {
  id: string;
  contextId: string;
  closed: boolean;
  cookies: Map<string, RemoteBrowserCookie>;
  session: FakeBrowserSession;
}

interface FakeSandboxState {
  id: string;
  provider: string;
  region: string;
  createdAt: number;
  expiresAt?: number;
  cwd: string;
  files: Map<string, FakeFile>;
  env: Record<string, string>;
  pipes: Record<string, string>;
  secretPaths: Set<string>;
  secretEnvNames: Set<string>;
  secretPipeNames: Set<string>;
  gate: EgressGate;
  lease?: SecretLease;
  browsers: Map<string, FakeBrowserState>;
  destroyed: boolean;
}

interface Tombstone {
  provider: string;
  region: string;
  createdAt: number;
  destroyedAt: number;
}

class FakeBrowserSession implements RemoteBrowserSession {
  readonly id: string;
  readonly sandboxId: string;
  readonly contextId: string;
  private readonly owner: FakeRemoteSandboxAdapter;
  private readonly state: FakeBrowserState;

  constructor(
    owner: FakeRemoteSandboxAdapter,
    sandboxId: string,
    state: FakeBrowserState,
  ) {
    this.owner = owner;
    this.sandboxId = sandboxId;
    this.state = state;
    this.id = state.id;
    this.contextId = state.contextId;
  }

  async navigate(url: string): Promise<RemoteBrowserNavigateResult> {
    if (this.state.closed) throw new RemoteProviderError("browser context is closed");
    return this.owner.browserNavigate(this.sandboxId, this.state, url);
  }

  async getCookies(): Promise<RemoteBrowserCookie[]> {
    if (this.state.closed) throw new RemoteProviderError("browser context is closed");
    return this.owner.browserCookies(this.sandboxId, this.state);
  }

  async setCookie(cookie: RemoteBrowserCookie): Promise<void> {
    if (this.state.closed) throw new RemoteProviderError("browser context is closed");
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.domain !== "string") {
      throw new RemoteProviderError("invalid cookie");
    }
    this.state.cookies.set(`${cookie.domain}\u0000${cookie.name}`, {
      name: cookie.name,
      value: String(cookie.value ?? ""),
      domain: cookie.domain,
    });
  }

  async close(): Promise<void> {
    if (this.state.closed) return;
    this.state.closed = true;
    this.owner.browserClosed(this.sandboxId, this.state);
  }
}

export class FakeRemoteSandboxAdapter implements RemoteSandboxAdapter {
  readonly provider: string;
  readonly region: string | null;
  readonly broker: SecretBroker;
  private readonly rawRegion: string | null;
  private readonly enabled: boolean;
  private readonly unavailableReason: string;
  private readonly clock: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly capabilitiesValue: RemoteSandboxCapabilities;
  private readonly execHandler?: FakeRemoteSandboxConfig["execHandler"];
  private readonly sandboxes = new Map<string, FakeSandboxState>();
  private readonly tombstones = new Map<string, Tombstone>();
  private readonly eventLog: RemoteSandboxEvent[] = [];
  private counter = 0;

  constructor(config: FakeRemoteSandboxConfig = {}) {
    this.provider = config.provider ?? "in-process-fake";
    this.rawRegion = typeof config.region === "string" ? config.region : null;
    const regionCheck = validateRegionConfig(this.rawRegion);
    this.region = regionCheck.ok ? regionCheck.region : null;
    this.enabled = config.enabled !== false;
    this.unavailableReason = config.unavailableReason ?? "in-process fixture provider is disabled";
    this.clock = config.clock ?? (() => Date.now());
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.broker = config.broker ?? new SecretBroker({ clock: this.clock });
    this.capabilitiesValue = mergeCapabilities({
      isolationTier: "microvm",
      browser: true,
      ...(config.capabilities ?? {}),
    });
    this.execHandler = config.execHandler;
  }

  capabilities(): RemoteSandboxCapabilities {
    return { ...this.capabilitiesValue };
  }

  private availability(): RemoteAvailability {
    if (!this.enabled) return { available: false, reason: this.unavailableReason };
    const regionCheck = validateRegionConfig(this.rawRegion);
    if (!regionCheck.ok) return { available: false, reason: regionCheck.reason };
    return {
      available: true,
      reason: `in-process fixture provider ready (region ${regionCheck.region}; test only, no real isolation)`,
    };
  }

  async available(): Promise<RemoteAvailability> {
    return this.availability();
  }

  async describe(): Promise<RemoteSandboxDescriptor> {
    const avail = this.availability();
    return {
      provider: this.provider,
      region: this.region,
      available: avail.available,
      reason: avail.reason,
      capabilities: this.capabilities(),
    };
  }

  events(): readonly RemoteSandboxEvent[] {
    return this.eventLog.map((e) => ({ ...e }));
  }

  private record(
    type: RemoteSandboxEventType,
    sandboxId: string,
    region: string,
    detail?: string,
  ): void {
    this.eventLog.push({
      type,
      sandboxId,
      provider: this.provider,
      region,
      at: this.clock(),
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.provider.replace(/[^a-z0-9_-]/gi, "_")}_${this.counter}`;
  }

  private ensureAvailable(): void {
    const avail = this.availability();
    if (!avail.available) throw new RemoteSandboxUnavailableError(avail.reason);
  }

  private active(sandboxId: string): FakeSandboxState {
    this.ensureAvailable();
    if (this.tombstones.has(sandboxId)) throw new RemoteSandboxDestroyedError(sandboxId);
    const state = this.sandboxes.get(sandboxId);
    if (!state) throw new RemoteSandboxNotFoundError(sandboxId);
    if (state.destroyed) throw new RemoteSandboxDestroyedError(sandboxId);
    return state;
  }

  private redactFor(state: FakeSandboxState, text: string): string {
    return state.lease ? state.lease.redact(text) : text;
  }

  private applySecrets(state: FakeSandboxState, materialized: MaterializedSecrets): void {
    for (const [name, value] of Object.entries(materialized.env)) {
      state.env[name] = value;
      state.secretEnvNames.add(name);
    }
    for (const file of materialized.files) {
      const path = validateRemotePath(file.path);
      state.files.set(path, { content: file.content, mode: file.mode });
      state.secretPaths.add(path);
    }
    for (const [name, value] of Object.entries(materialized.pipes)) {
      state.pipes[name] = value;
      state.secretPipeNames.add(name);
    }
  }

  async create(opts: RemoteCreateOptions = {}): Promise<RemoteSandboxInfo> {
    this.ensureAvailable();
    const pinned = this.region!;
    if (opts.region !== undefined) {
      const requested = normalizeRegion(opts.region);
      if (requested !== pinned) {
        throw new RemoteRegionError(
          `Requested region "${requested}" does not match pinned region "${pinned}"`,
        );
      }
    }
    if (opts.browser === true && !this.capabilitiesValue.browser) {
      throw new RemoteProviderError("browser sandbox is not supported by this provider");
    }
    const ttlSeconds = validateTtlSeconds(opts.ttlSeconds);
    const gate = new EgressGate(resolveEgressPolicy(opts.egress ?? {}));
    const id = this.nextId("sbx");
    const now = this.clock();
    const cwd = opts.cwd ? validateRemotePath(opts.cwd) : "/workspace";
    const state: FakeSandboxState = {
      id,
      provider: this.provider,
      region: pinned,
      createdAt: now,
      ...(ttlSeconds !== undefined ? { expiresAt: now + ttlSeconds * 1000 } : {}),
      cwd,
      files: new Map([[cwd, { content: "", mode: 0o755 }]]),
      env: { HOME: cwd },
      pipes: {},
      secretPaths: new Set(),
      secretEnvNames: new Set(),
      secretPipeNames: new Set(),
      gate,
      browsers: new Map(),
      destroyed: false,
    };
    this.sandboxes.set(id, state);
    if (opts.secrets && opts.secrets.length > 0) {
      try {
        const lease = this.broker.issue(id, opts.secrets);
        state.lease = lease;
        const materialized = lease.materialize();
        this.applySecrets(state, materialized);
        this.record(
          "secret_inject",
          id,
          pinned,
          `${lease.describe().length} secret(s) injected via ${lease
            .describe()
            .map((s) => s.mode)
            .join(",")}`,
        );
      } catch (err) {
        // Never leave a half-created sandbox behind.
        const message = err instanceof Error ? err.message : String(err);
        const redacted = this.redactFor(state, message);
        this.broker.destroy(id);
        state.files.clear();
        state.env = {};
        this.sandboxes.delete(id);
        throw new RemoteProviderError(redacted);
      }
    }
    this.record("create", id, pinned, opts.image ? `image=${opts.image}` : "default image");
    return {
      id,
      provider: this.provider,
      region: pinned,
      createdAt: now,
      ...(ttlSeconds !== undefined ? { expiresAt: now + ttlSeconds * 1000 } : {}),
    };
  }

  async exec(sandboxId: string, opts: RemoteExecOptions): Promise<RemoteExecResult> {
    const state = this.active(sandboxId);
    if (!opts || !Array.isArray(opts.command) || opts.command.length === 0) {
      throw new RemoteSandboxError("remote_invalid_command", "command must be a non-empty array");
    }
    if (opts.signal?.aborted) {
      return { stdout: "", stderr: "", exitCode: -1, timedOut: false, aborted: true };
    }
    try {
      const result = await this.runCommand(state, opts);
      const redacted: RemoteExecResult = {
        stdout: this.redactFor(state, result.stdout),
        stderr: this.redactFor(state, result.stderr),
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        aborted: result.aborted,
      };
      this.record(
        "exec",
        sandboxId,
        state.region,
        `${this.redactFor(state, opts.command[0] ?? "command")} exit=${redacted.exitCode}`,
      );
      return redacted;
    } catch (err) {
      const message = this.redactFor(state, err instanceof Error ? err.message : String(err));
      this.record("exec", sandboxId, state.region, `error=${message}`);
      throw new RemoteProviderError(message);
    }
  }

  private resolveSandboxPath(state: FakeSandboxState, raw: string): string {
    if (raw.startsWith("/")) return validateRemotePath(raw);
    const resolved = posix.resolve(state.cwd, raw);
    return validateRemotePath(resolved);
  }

  private async fetchText(
    state: FakeSandboxState,
    url: URL,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = (): void => controller.abort();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchImpl(url.toString(), { signal: controller.signal });
      const body = await response.text();
      return { status: response.status, body: this.redactFor(state, body) };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  private async runCommand(state: FakeSandboxState, opts: RemoteExecOptions): Promise<RemoteExecResult> {
    if (this.execHandler) {
      const files: Record<string, string> = {};
      for (const [path, file] of state.files) files[path] = file.content;
      return this.execHandler({
        sandboxId: state.id,
        region: state.region,
        command: [...opts.command],
        cwd: opts.cwd ? this.resolveSandboxPath(state, opts.cwd) : state.cwd,
        env: { ...state.env, ...(opts.env ?? {}) },
        ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
        ...(opts.pipeSecrets ? { pipeSecrets: [...opts.pipeSecrets] } : {}),
        files,
        readFile: (path: string) => state.files.get(this.resolveSandboxPath(state, path))?.content,
      });
    }
    const cmd = opts.command[0];
    const args = opts.command.slice(1);
    const cwd = opts.cwd ? this.resolveSandboxPath(state, opts.cwd) : state.cwd;
    const timeoutMs = opts.timeoutMs ?? 10_000;
    const env = { ...state.env, ...(opts.env ?? {}) };

    if (cmd === "echo" || cmd === "/bin/echo") {
      return { stdout: `${args.join(" ")}\n`, stderr: "", exitCode: 0, timedOut: false, aborted: false };
    }
    if (cmd === "env" || cmd === "/usr/bin/env") {
      const lines = Object.keys(env)
        .sort()
        .map((key) => `${key}=${env[key]}`);
      return {
        stdout: `${lines.join("\n")}\n`,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        aborted: false,
      };
    }
    if (cmd === "cat" || cmd === "/bin/cat") {
      if (args.length === 0) {
        let input = opts.stdin;
        if (opts.pipeSecrets && opts.pipeSecrets.length > 0) {
          const name = opts.pipeSecrets[0];
          if (!(name in state.pipes)) {
            return {
              stdout: "",
              stderr: `unknown secret pipe: ${name}`,
              exitCode: 1,
              timedOut: false,
              aborted: false,
            };
          }
          input = state.pipes[name];
        }
        return {
          stdout: input ?? "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          aborted: false,
        };
      }
      let stdout = "";
      for (const arg of args) {
        const path = this.resolveSandboxPath(state, arg);
        const file = state.files.get(path);
        if (!file) {
          return {
            stdout,
            stderr: `cat: ${path}: no such file`,
            exitCode: 1,
            timedOut: false,
            aborted: false,
          };
        }
        stdout += file.content;
      }
      return { stdout, stderr: "", exitCode: 0, timedOut: false, aborted: false };
    }
    if (cmd === "http-get" || cmd === "dirgha-http-get") {
      const target = args[0];
      if (!target) {
        return { stdout: "", stderr: "http-get: missing url", exitCode: 2, timedOut: false, aborted: false };
      }
      try {
        state.gate.assertUrl(target);
      } catch (err) {
        if (err instanceof EgressBlockedError) {
          return {
            stdout: "",
            stderr: `egress_blocked: ${err.message}`,
            exitCode: 1,
            timedOut: false,
            aborted: false,
          };
        }
        throw err;
      }
      try {
        const url = new URL(target);
        const res = await this.fetchText(state, url, timeoutMs, opts.signal);
        return {
          stdout: res.body,
          stderr: res.status >= 200 && res.status < 300 ? "" : `http_${res.status}`,
          exitCode: res.status >= 200 && res.status < 300 ? 0 : 1,
          timedOut: false,
          aborted: false,
        };
      } catch (err) {
        return {
          stdout: "",
          stderr: `network_error: ${this.redactFor(state, err instanceof Error ? err.message : String(err))}`,
          exitCode: 1,
          timedOut: false,
          aborted: false,
        };
      }
    }
    if (cmd === "http-get-secret") {
      const envName = args[0];
      const base = args[1];
      if (!envName || !base) {
        return {
          stdout: "",
          stderr: "http-get-secret: usage <envName> <url>",
          exitCode: 2,
          timedOut: false,
          aborted: false,
        };
      }
      if (!(envName in state.env)) {
        return {
          stdout: "",
          stderr: `http-get-secret: missing env ${envName}`,
          exitCode: 2,
          timedOut: false,
          aborted: false,
        };
      }
      let url: URL;
      try {
        url = new URL(base);
        url.searchParams.set("k", state.env[envName]!);
      } catch {
        return { stdout: "", stderr: "http-get-secret: invalid url", exitCode: 2, timedOut: false, aborted: false };
      }
      try {
        state.gate.assertUrl(url.toString());
      } catch (err) {
        if (err instanceof EgressBlockedError) {
          return {
            stdout: "",
            stderr: `egress_blocked: ${err.message}`,
            exitCode: 1,
            timedOut: false,
            aborted: false,
          };
        }
        throw err;
      }
      try {
        const res = await this.fetchText(state, url, timeoutMs, opts.signal);
        return {
          stdout: res.body,
          stderr: res.status >= 200 && res.status < 300 ? "" : `http_${res.status}`,
          exitCode: res.status >= 200 && res.status < 300 ? 0 : 1,
          timedOut: false,
          aborted: false,
        };
      } catch (err) {
        return {
          stdout: "",
          stderr: `network_error: ${this.redactFor(state, err instanceof Error ? err.message : String(err))}`,
          exitCode: 1,
          timedOut: false,
          aborted: false,
        };
      }
    }
    void cwd;
    return {
      stdout: "",
      stderr: `command not found: ${cmd}`,
      exitCode: 127,
      timedOut: false,
      aborted: false,
    };
  }

  async upload(sandboxId: string, opts: RemoteUploadOptions): Promise<void> {
    const state = this.active(sandboxId);
    const path = validateRemotePath(opts.path);
    if (typeof opts.content !== "string") {
      throw new RemoteSandboxError("remote_invalid_upload", "upload content must be a string");
    }
    state.files.set(path, {
      content: opts.content,
      mode: typeof opts.mode === "number" ? opts.mode : 0o644,
    });
    this.record("upload", sandboxId, state.region, `path=${path} bytes=${opts.content.length}`);
  }

  async download(sandboxId: string, path: string): Promise<RemoteDownloadResult> {
    const state = this.active(sandboxId);
    const normalized = validateRemotePath(path);
    const file = state.files.get(normalized);
    if (!file) throw new RemoteSandboxError("remote_file_not_found", `File not found: ${normalized}`);
    this.record("download", sandboxId, state.region, `path=${normalized}`);
    return { path: normalized, content: this.redactFor(state, file.content) };
  }

  async snapshot(sandboxId: string): Promise<RemoteSnapshot> {
    const state = this.active(sandboxId);
    const id = this.nextId("snap");
    const createdAt = this.clock();
    this.record("snapshot", sandboxId, state.region, `snapshot=${id}`);
    return { id, sandboxId, region: state.region, createdAt };
  }

  async status(sandboxId: string): Promise<RemoteSandboxStatus> {
    this.ensureAvailable();
    const tombstone = this.tombstones.get(sandboxId);
    if (tombstone) {
      return {
        id: sandboxId,
        provider: tombstone.provider,
        region: tombstone.region,
        state: "destroyed",
        createdAt: tombstone.createdAt,
        destroyedAt: tombstone.destroyedAt,
      };
    }
    const state = this.sandboxes.get(sandboxId);
    if (!state) throw new RemoteSandboxNotFoundError(sandboxId);
    this.record("status", sandboxId, state.region);
    return {
      id: sandboxId,
      provider: state.provider,
      region: state.region,
      state: "running",
      createdAt: state.createdAt,
      ...(state.expiresAt !== undefined ? { expiresAt: state.expiresAt } : {}),
    };
  }

  async destroy(sandboxId: string): Promise<{ destroyed: boolean }> {
    this.ensureAvailable();
    if (this.tombstones.has(sandboxId)) return { destroyed: true };
    const state = this.sandboxes.get(sandboxId);
    if (!state) throw new RemoteSandboxNotFoundError(sandboxId);
    for (const browser of state.browsers.values()) {
      browser.closed = true;
    }
    state.browsers.clear();
    state.lease?.destroy();
    this.broker.destroy(sandboxId);
    state.files.clear();
    state.env = {};
    state.pipes = {};
    state.secretPaths.clear();
    state.secretEnvNames.clear();
    state.secretPipeNames.clear();
    state.destroyed = true;
    this.sandboxes.delete(sandboxId);
    this.tombstones.set(sandboxId, {
      provider: state.provider,
      region: state.region,
      createdAt: state.createdAt,
      destroyedAt: this.clock(),
    });
    this.record("destroy", sandboxId, state.region);
    return { destroyed: true };
  }

  async openBrowser(sandboxId: string): Promise<RemoteBrowserSession> {
    const state = this.active(sandboxId);
    if (!this.capabilitiesValue.browser) {
      throw new RemoteProviderError("browser sandbox is not supported by this provider");
    }
    const id = this.nextId("bctx");
    const browserState: FakeBrowserState = {
      id,
      contextId: id,
      closed: false,
      cookies: new Map(),
      session: undefined as unknown as FakeBrowserSession,
    };
    const session = new FakeBrowserSession(this, sandboxId, browserState);
    browserState.session = session;
    state.browsers.set(id, browserState);
    this.record("browser_open", sandboxId, state.region, `context=${id}`);
    return session;
  }

  async browserNavigate(
    sandboxId: string,
    browser: FakeBrowserState,
    rawUrl: string,
  ): Promise<RemoteBrowserNavigateResult> {
    const state = this.active(sandboxId);
    if (browser.closed) throw new RemoteProviderError("browser context is closed");
    const url = state.gate.assertUrl(rawUrl);
    let status: number;
    let body: string | undefined;
    const finalUrl = url.toString();
    try {
      const res = await this.fetchText(state, url, 10_000);
      status = res.status;
      body = res.body;
    } catch (err) {
      throw new RemoteProviderError(
        this.redactFor(state, err instanceof Error ? err.message : String(err)),
      );
    }
    this.record("browser_navigate", sandboxId, state.region, `host=${url.hostname} status=${status}`);
    return { status, url: finalUrl, ...(body !== undefined ? { body } : {}) };
  }

  browserCookies(sandboxId: string, browser: FakeBrowserState): RemoteBrowserCookie[] {
    const state = this.active(sandboxId);
    return [...browser.cookies.values()].map((cookie) => ({
      name: cookie.name,
      value: this.redactFor(state, cookie.value),
      domain: cookie.domain,
    }));
  }

  browserClosed(sandboxId: string, browser: FakeBrowserState): void {
    const state = this.sandboxes.get(sandboxId);
    if (state) {
      state.browsers.delete(browser.id);
      this.record("browser_close", sandboxId, state.region, `context=${browser.contextId}`);
    }
  }
}

export type { RemoteIsolationTier };
