/**
 * Generic HTTP remote sandbox provider adapter (DI8).
 *
 * Speaks a small provider-agnostic REST contract to an operator-configured
 * endpoint. There is no live network call at import time; all requests go
 * through an injectable `fetchImpl` (default global fetch). When the endpoint
 * or pinned region is missing the adapter reports an honest `available: false`
 * and every lifecycle method throws `RemoteSandboxUnavailableError` before any
 * request is attempted.
 *
 * Secrets are never placed in create/exec request bodies, URLs, events, or
 * error strings: they are issued by the per-session broker and sent once to
 * the sandbox-scoped `/secrets` injection endpoint, then redacted from every
 * response/error that crosses the adapter boundary.
 */

import {
  EgressGate,
  resolveEgressPolicy,
  serializeEgressPolicy,
} from "./egress.js";
import { SecretBroker, type SecretLease } from "./secrets.js";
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

export interface HttpRemoteSandboxConfig {
  baseUrl?: string;
  apiKey?: string;
  provider?: string;
  region?: string;
  fetchImpl?: typeof fetch;
  broker?: SecretBroker;
  clock?: () => number;
  requestTimeoutMs?: number;
  capabilities?: Partial<RemoteSandboxCapabilities>;
}

interface HttpSandboxState {
  id: string;
  provider: string;
  region: string;
  createdAt: number;
  expiresAt?: number;
  cwd: string;
  gate: EgressGate;
  lease?: SecretLease;
  destroyed: boolean;
  browsers: Set<HttpBrowserSession>;
}

interface HttpTombstone {
  provider: string;
  region: string;
  createdAt: number;
  destroyedAt: number;
}

class HttpBrowserSession implements RemoteBrowserSession {
  readonly id: string;
  readonly sandboxId: string;
  readonly contextId: string;
  private readonly owner: HttpRemoteSandboxAdapter;
  private closed = false;

  constructor(
    owner: HttpRemoteSandboxAdapter,
    sandboxId: string,
    contextId: string,
  ) {
    this.owner = owner;
    this.sandboxId = sandboxId;
    this.contextId = contextId;
    this.id = contextId;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  markClosed(): void {
    this.closed = true;
  }

  async navigate(url: string): Promise<RemoteBrowserNavigateResult> {
    if (this.closed) throw new RemoteProviderError("browser context is closed");
    return this.owner.browserNavigate(this.sandboxId, this, url);
  }

  async getCookies(): Promise<RemoteBrowserCookie[]> {
    if (this.closed) throw new RemoteProviderError("browser context is closed");
    return this.owner.browserCookies(this.sandboxId, this);
  }

  async setCookie(cookie: RemoteBrowserCookie): Promise<void> {
    if (this.closed) throw new RemoteProviderError("browser context is closed");
    await this.owner.browserSetCookie(this.sandboxId, this, cookie);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.owner.browserClose(this.sandboxId, this);
  }
}

export class HttpRemoteSandboxAdapter implements RemoteSandboxAdapter {
  readonly provider: string;
  readonly region: string | null;
  readonly broker: SecretBroker;
  private readonly baseUrl: string | null;
  private readonly rawRegion: string | null;
  private readonly apiKey?: string;
  private readonly clock: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly capabilitiesValue: RemoteSandboxCapabilities;
  private readonly sandboxes = new Map<string, HttpSandboxState>();
  private readonly tombstones = new Map<string, HttpTombstone>();
  private readonly eventLog: RemoteSandboxEvent[] = [];

  constructor(config: HttpRemoteSandboxConfig = {}) {
    this.provider = config.provider ?? "http-provider";
    this.baseUrl = typeof config.baseUrl === "string" && config.baseUrl.trim() !== ""
      ? config.baseUrl.trim().replace(/\/+$/, "")
      : null;
    this.rawRegion = typeof config.region === "string" ? config.region : null;
    const regionCheck = validateRegionConfig(this.rawRegion);
    this.region = regionCheck.ok ? regionCheck.region : null;
    this.apiKey = config.apiKey;
    this.clock = config.clock ?? (() => Date.now());
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 30_000;
    this.broker = config.broker ?? new SecretBroker({ clock: this.clock });
    this.capabilitiesValue = mergeCapabilities(config.capabilities);
  }

  capabilities(): RemoteSandboxCapabilities {
    return { ...this.capabilitiesValue };
  }

  private availability(): RemoteAvailability {
    if (!this.baseUrl) {
      return {
        available: false,
        reason: "remote provider endpoint not configured (baseUrl missing)",
      };
    }
    let parsed: URL;
    try {
      parsed = new URL(this.baseUrl);
    } catch {
      return { available: false, reason: "remote provider endpoint URL is invalid" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { available: false, reason: "remote provider endpoint must use http or https" };
    }
    const regionCheck = validateRegionConfig(this.rawRegion);
    if (!regionCheck.ok) return { available: false, reason: regionCheck.reason };
    return {
      available: true,
      reason: `remote provider endpoint configured (${parsed.origin}, pinned region ${regionCheck.region})`,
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

  private redactText(text: string, sandboxId?: string): string {
    let out = text;
    if (this.apiKey && this.apiKey.length > 0) {
      out = out.split(this.apiKey).join("[redacted]");
    }
    if (sandboxId) out = this.broker.redact(sandboxId, out);
    return out;
  }

  private ensureAvailable(): void {
    const avail = this.availability();
    if (!avail.available) throw new RemoteSandboxUnavailableError(avail.reason);
  }

  private active(sandboxId: string): HttpSandboxState {
    this.ensureAvailable();
    if (this.tombstones.has(sandboxId)) throw new RemoteSandboxDestroyedError(sandboxId);
    const state = this.sandboxes.get(sandboxId);
    if (!state) throw new RemoteSandboxNotFoundError(sandboxId);
    if (state.destroyed) throw new RemoteSandboxDestroyedError(sandboxId);
    return state;
  }

  private async request<T>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      sandboxId?: string;
      allow404?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ status: number; data: T | null }> {
    if (!this.baseUrl) {
      throw new RemoteSandboxUnavailableError("remote provider endpoint not configured (baseUrl missing)");
    }
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    const onAbort = (): void => controller.abort();
    if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      throw new RemoteProviderError(
        `provider request failed: ${this.redactText(raw, options.sandboxId)}`,
      );
    } finally {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
    }
    if (response.status === 404 && options.allow404) {
      return { status: 404, data: null };
    }
    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
    if (!response.ok) {
      const snippet = text.slice(0, 300).trim();
      throw new RemoteProviderError(
        `provider returned HTTP ${response.status}${snippet ? `: ${this.redactText(snippet, options.sandboxId)}` : ""}`,
      );
    }
    if (!text) return { status: response.status, data: null };
    try {
      return { status: response.status, data: JSON.parse(text) as T };
    } catch {
      throw new RemoteProviderError("provider returned invalid JSON");
    }
  }

  private async safeDelete(sandboxId: string): Promise<void> {
    try {
      await this.request("DELETE", `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, {
        sandboxId,
        allow404: true,
      });
    } catch {
      /* best effort cleanup */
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
    const response = await this.request<{
      id?: unknown;
      region?: unknown;
      createdAt?: unknown;
      expiresAt?: unknown;
    }>("POST", "/v1/sandboxes", {
      body: {
        region: pinned,
        image: opts.image ?? null,
        cwd: opts.cwd ?? null,
        ttlSeconds: ttlSeconds ?? null,
        egress: serializeEgressPolicy(gate.policy),
        browser: opts.browser === true,
        labels: opts.labels ?? {},
      },
    });
    const data = response.data;
    if (!data || typeof data.id !== "string" || data.id.length === 0) {
      throw new RemoteProviderError("provider create response missing sandbox id");
    }
    const id = data.id;
    if (typeof data.region !== "string") {
      await this.safeDelete(id);
      throw new RemoteRegionError("provider create response did not confirm a region");
    }
    const returnedRegion = normalizeRegion(data.region);
    if (returnedRegion !== pinned) {
      await this.safeDelete(id);
      throw new RemoteRegionError(
        `Provider created sandbox in region "${returnedRegion}" but pinned region is "${pinned}"`,
      );
    }
    const now = this.clock();
    const createdAt =
      typeof data.createdAt === "number" && Number.isFinite(data.createdAt)
        ? data.createdAt
        : now;
    const expiresAt =
      typeof data.expiresAt === "number" && Number.isFinite(data.expiresAt)
        ? data.expiresAt
        : ttlSeconds !== undefined
          ? now + ttlSeconds * 1000
          : undefined;
    const state: HttpSandboxState = {
      id,
      provider: this.provider,
      region: pinned,
      createdAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      cwd: opts.cwd ?? "/workspace",
      gate,
      destroyed: false,
      browsers: new Set(),
    };
    if (opts.secrets && opts.secrets.length > 0) {
      let lease: SecretLease;
      try {
        lease = this.broker.issue(id, opts.secrets);
      } catch (err) {
        await this.safeDelete(id);
        throw new RemoteProviderError(
          this.redactText(err instanceof Error ? err.message : String(err)),
        );
      }
      state.lease = lease;
      const materialized = lease.materialize();
      try {
        await this.request("POST", `/v1/sandboxes/${encodeURIComponent(id)}/secrets`, {
          body: materialized,
          sandboxId: id,
        });
      } catch (err) {
        const message = this.redactText(
          err instanceof Error ? err.message : String(err),
          id,
        );
        this.broker.destroy(id);
        await this.safeDelete(id);
        throw new RemoteProviderError(message);
      }
      this.record(
        "secret_inject",
        id,
        pinned,
        `${lease.describe().length} secret(s) injected via ${lease
          .describe()
          .map((s) => s.mode)
          .join(",")}`,
      );
    }
    this.sandboxes.set(id, state);
    this.record("create", id, pinned, opts.image ? `image=${opts.image}` : "default image");
    return {
      id,
      provider: this.provider,
      region: pinned,
      createdAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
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
      const response = await this.request<{
        stdout?: unknown;
        stderr?: unknown;
        exitCode?: unknown;
        timedOut?: unknown;
        aborted?: unknown;
      }>("POST", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/exec`, {
        sandboxId,
        signal: opts.signal,
        body: {
          command: opts.command,
          cwd: opts.cwd ?? state.cwd,
          env: opts.env ?? {},
          stdin: opts.stdin ?? null,
          timeoutMs: opts.timeoutMs ?? null,
          pipeSecrets: opts.pipeSecrets ?? [],
        },
      });
      const data = response.data ?? {};
      const result: RemoteExecResult = {
        stdout: this.redactText(typeof data.stdout === "string" ? data.stdout : "", sandboxId),
        stderr: this.redactText(typeof data.stderr === "string" ? data.stderr : "", sandboxId),
        exitCode: typeof data.exitCode === "number" && Number.isInteger(data.exitCode) ? data.exitCode : -1,
        timedOut: data.timedOut === true,
        aborted: data.aborted === true,
      };
      this.record(
        "exec",
        sandboxId,
        state.region,
        `${this.redactText(opts.command[0] ?? "command", sandboxId)} exit=${result.exitCode}`,
      );
      return result;
    } catch (err) {
      const message = this.redactText(err instanceof Error ? err.message : String(err), sandboxId);
      this.record("exec", sandboxId, state.region, `error=${message}`);
      throw new RemoteProviderError(message);
    }
  }

  async upload(sandboxId: string, opts: RemoteUploadOptions): Promise<void> {
    const state = this.active(sandboxId);
    const path = validateRemotePath(opts.path);
    if (typeof opts.content !== "string") {
      throw new RemoteSandboxError("remote_invalid_upload", "upload content must be a string");
    }
    await this.request("PUT", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files`, {
      sandboxId,
      body: { path, content: opts.content, mode: typeof opts.mode === "number" ? opts.mode : 0o644 },
    });
    this.record("upload", sandboxId, state.region, `path=${path} bytes=${opts.content.length}`);
  }

  async download(sandboxId: string, path: string): Promise<RemoteDownloadResult> {
    const state = this.active(sandboxId);
    const normalized = validateRemotePath(path);
    const response = await this.request<{ content?: unknown }>(
      "GET",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files?path=${encodeURIComponent(normalized)}`,
      { sandboxId },
    );
    const content = response.data?.content;
    if (typeof content !== "string") {
      throw new RemoteProviderError("provider download response missing content");
    }
    this.record("download", sandboxId, state.region, `path=${normalized}`);
    return { path: normalized, content: this.redactText(content, sandboxId) };
  }

  async snapshot(sandboxId: string): Promise<RemoteSnapshot> {
    const state = this.active(sandboxId);
    const response = await this.request<{
      id?: unknown;
      region?: unknown;
      createdAt?: unknown;
    }>("POST", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/snapshot`, {
      sandboxId,
      body: {},
    });
    const data = response.data ?? {};
    if (typeof data.id !== "string" || data.id.length === 0) {
      throw new RemoteProviderError("provider snapshot response missing id");
    }
    if (typeof data.region !== "string") {
      throw new RemoteRegionError("provider snapshot response did not confirm a region");
    }
    const returnedRegion = normalizeRegion(data.region);
    if (returnedRegion !== state.region) {
      throw new RemoteRegionError(
        `Provider snapshot region "${returnedRegion}" does not match pinned region "${state.region}"`,
      );
    }
    const createdAt =
      typeof data.createdAt === "number" && Number.isFinite(data.createdAt)
        ? data.createdAt
        : this.clock();
    this.record("snapshot", sandboxId, state.region, `snapshot=${data.id}`);
    return { id: data.id, sandboxId, region: state.region, createdAt };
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
    const state = this.active(sandboxId);
    const response = await this.request<{
      id?: unknown;
      region?: unknown;
      state?: unknown;
      createdAt?: unknown;
      expiresAt?: unknown;
    }>("GET", `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, { sandboxId });
    const data = response.data ?? {};
    if (typeof data.region === "string") {
      const returnedRegion = normalizeRegion(data.region);
      if (returnedRegion !== state.region) {
        throw new RemoteRegionError(
          `Provider status region "${returnedRegion}" does not match pinned region "${state.region}"`,
        );
      }
    }
    const providerState = data.state === "destroyed" ? "destroyed" : "running";
    this.record("status", sandboxId, state.region);
    return {
      id: sandboxId,
      provider: state.provider,
      region: state.region,
      state: providerState,
      createdAt: state.createdAt,
      ...(state.expiresAt !== undefined ? { expiresAt: state.expiresAt } : {}),
    };
  }

  async destroy(sandboxId: string): Promise<{ destroyed: boolean }> {
    this.ensureAvailable();
    if (this.tombstones.has(sandboxId)) return { destroyed: true };
    const state = this.sandboxes.get(sandboxId);
    if (!state) throw new RemoteSandboxNotFoundError(sandboxId);
    let deleteError: unknown;
    try {
      await this.request("DELETE", `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, {
        sandboxId,
        allow404: true,
      });
    } catch (err) {
      deleteError = err;
    }
    for (const browser of state.browsers) browser.markClosed();
    state.browsers.clear();
    state.lease?.destroy();
    this.broker.destroy(sandboxId);
    state.destroyed = true;
    this.sandboxes.delete(sandboxId);
    this.tombstones.set(sandboxId, {
      provider: state.provider,
      region: state.region,
      createdAt: state.createdAt,
      destroyedAt: this.clock(),
    });
    this.record("destroy", sandboxId, state.region);
    if (deleteError) {
      const message = this.redactText(
        deleteError instanceof Error ? deleteError.message : String(deleteError),
      );
      throw new RemoteProviderError(message);
    }
    return { destroyed: true };
  }

  async openBrowser(sandboxId: string): Promise<RemoteBrowserSession> {
    const state = this.active(sandboxId);
    if (!this.capabilitiesValue.browser) {
      throw new RemoteProviderError("browser sandbox is not supported by this provider");
    }
    const response = await this.request<{ contextId?: unknown }>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/browser`,
      { sandboxId, body: {} },
    );
    const contextId = response.data?.contextId;
    if (typeof contextId !== "string" || contextId.length === 0) {
      throw new RemoteProviderError("provider browser response missing contextId");
    }
    const session = new HttpBrowserSession(this, sandboxId, contextId);
    state.browsers.add(session);
    this.record("browser_open", sandboxId, state.region, `context=${contextId}`);
    return session;
  }

  async browserNavigate(
    sandboxId: string,
    session: HttpBrowserSession,
    rawUrl: string,
  ): Promise<RemoteBrowserNavigateResult> {
    const state = this.active(sandboxId);
    if (session.isClosed) throw new RemoteProviderError("browser context is closed");
    const url = state.gate.assertUrl(rawUrl);
    const response = await this.request<{ status?: unknown; url?: unknown; body?: unknown }>(
      "POST",
      `/v1/browser-contexts/${encodeURIComponent(session.contextId)}/navigate`,
      { sandboxId, body: { url: url.toString() } },
    );
    const data = response.data ?? {};
    const status = typeof data.status === "number" ? data.status : 0;
    this.record("browser_navigate", sandboxId, state.region, `host=${url.hostname} status=${status}`);
    return {
      status,
      url: typeof data.url === "string" ? data.url : url.toString(),
      ...(typeof data.body === "string"
        ? { body: this.redactText(data.body, sandboxId) }
        : {}),
    };
  }

  async browserCookies(
    sandboxId: string,
    session: HttpBrowserSession,
  ): Promise<RemoteBrowserCookie[]> {
    this.active(sandboxId);
    if (session.isClosed) throw new RemoteProviderError("browser context is closed");
    const response = await this.request<{ cookies?: unknown }>(
      "GET",
      `/v1/browser-contexts/${encodeURIComponent(session.contextId)}/cookies`,
      { sandboxId },
    );
    const raw = response.data?.cookies;
    if (!Array.isArray(raw)) return [];
    const cookies: RemoteBrowserCookie[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const cookie = item as { name?: unknown; value?: unknown; domain?: unknown };
      if (typeof cookie.name !== "string" || typeof cookie.domain !== "string") continue;
      cookies.push({
        name: cookie.name,
        value: this.redactText(typeof cookie.value === "string" ? cookie.value : "", sandboxId),
        domain: cookie.domain,
      });
    }
    return cookies;
  }

  async browserSetCookie(
    sandboxId: string,
    session: HttpBrowserSession,
    cookie: RemoteBrowserCookie,
  ): Promise<void> {
    this.active(sandboxId);
    if (session.isClosed) throw new RemoteProviderError("browser context is closed");
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.domain !== "string") {
      throw new RemoteProviderError("invalid cookie");
    }
    await this.request(
      "POST",
      `/v1/browser-contexts/${encodeURIComponent(session.contextId)}/cookies`,
      { sandboxId, body: cookie },
    );
  }

  async browserClose(sandboxId: string, session: HttpBrowserSession): Promise<void> {
    const state = this.sandboxes.get(sandboxId);
    if (session.isClosed) return;
    try {
      await this.request(
        "DELETE",
        `/v1/browser-contexts/${encodeURIComponent(session.contextId)}`,
        { sandboxId, allow404: true },
      );
    } finally {
      session.markClosed();
      if (state) {
        state.browsers.delete(session);
        this.record("browser_close", sandboxId, state.region, `context=${session.contextId}`);
      }
    }
  }
}
