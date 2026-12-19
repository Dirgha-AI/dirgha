/**
 * Remote sandbox adapter contract (DI8).
 *
 * Defines the provider-agnostic lifecycle used by CLI tools, durable runners
 * and browser jobs: create -> exec/upload/download/snapshot/status -> destroy.
 * Every adapter declares an explicit capability descriptor, pins a region at
 * configuration time, and reports an honest `available: false` reason when
 * credentials/endpoint/region are absent — never a silent local fallback.
 *
 * Provider implementations live beside this file:
 *   - remote-fake.ts: in-process fixture provider (tests, no network)
 *   - remote-http.ts: generic HTTP provider adapter (injectable fetch)
 */

import type { EgressPolicyInput } from "./egress.js";
import type { SecretSpec } from "./secrets.js";

export type RemoteIsolationTier = "process" | "container" | "microvm" | "unavailable";

export interface RemoteSandboxCapabilities {
  isolationTier: RemoteIsolationTier;
  fsIsolation: boolean;
  networkDeny: boolean;
  egressAllowlist: boolean;
  egressProxy: boolean;
  secrets: boolean;
  snapshot: boolean;
  browser: boolean;
  gpu: boolean;
  arm: boolean;
  persistentVolumes: boolean;
  regionPinning: boolean;
}

export interface RemoteAvailability {
  available: boolean;
  reason: string;
}

export interface RemoteSandboxDescriptor extends RemoteAvailability {
  provider: string;
  region: string | null;
  capabilities: RemoteSandboxCapabilities;
}

export interface RemoteCreateOptions {
  /** Optional requested region; must match the adapter's pinned region. */
  region?: string;
  image?: string;
  cwd?: string;
  ttlSeconds?: number;
  egress?: EgressPolicyInput;
  secrets?: SecretSpec[];
  browser?: boolean;
  labels?: Record<string, string>;
}

export interface RemoteSandboxInfo {
  id: string;
  provider: string;
  region: string;
  createdAt: number;
  expiresAt?: number;
}

export interface RemoteExecOptions {
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Names of broker-injected pipe secrets to feed to the process stdin. */
  pipeSecrets?: string[];
}

export interface RemoteExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
}

export interface RemoteUploadOptions {
  path: string;
  content: string;
  mode?: number;
}

export interface RemoteDownloadResult {
  path: string;
  content: string;
}

export interface RemoteSnapshot {
  id: string;
  sandboxId: string;
  region: string;
  createdAt: number;
}

export type RemoteSandboxState = "running" | "destroyed";

export interface RemoteSandboxStatus {
  id: string;
  provider: string;
  region: string;
  state: RemoteSandboxState;
  createdAt: number;
  expiresAt?: number;
  destroyedAt?: number;
}

export interface RemoteBrowserNavigateResult {
  status: number;
  url: string;
  body?: string;
}

export interface RemoteBrowserCookie {
  name: string;
  value: string;
  domain: string;
}

export interface RemoteBrowserSession {
  readonly id: string;
  readonly sandboxId: string;
  readonly contextId: string;
  navigate(url: string): Promise<RemoteBrowserNavigateResult>;
  getCookies(): Promise<RemoteBrowserCookie[]>;
  setCookie(cookie: RemoteBrowserCookie): Promise<void>;
  close(): Promise<void>;
}

export type RemoteSandboxEventType =
  | "create"
  | "exec"
  | "upload"
  | "download"
  | "snapshot"
  | "status"
  | "destroy"
  | "secret_inject"
  | "browser_open"
  | "browser_navigate"
  | "browser_close";

export interface RemoteSandboxEvent {
  type: RemoteSandboxEventType;
  sandboxId: string;
  provider: string;
  region: string;
  at: number;
  detail?: string;
}

export interface RemoteSandboxAdapter {
  readonly provider: string;
  readonly region: string | null;
  capabilities(): RemoteSandboxCapabilities;
  available(): Promise<RemoteAvailability>;
  describe(): Promise<RemoteSandboxDescriptor>;
  create(opts?: RemoteCreateOptions): Promise<RemoteSandboxInfo>;
  exec(sandboxId: string, opts: RemoteExecOptions): Promise<RemoteExecResult>;
  upload(sandboxId: string, opts: RemoteUploadOptions): Promise<void>;
  download(sandboxId: string, path: string): Promise<RemoteDownloadResult>;
  snapshot(sandboxId: string): Promise<RemoteSnapshot>;
  status(sandboxId: string): Promise<RemoteSandboxStatus>;
  destroy(sandboxId: string): Promise<{ destroyed: boolean }>;
  openBrowser?(sandboxId: string): Promise<RemoteBrowserSession>;
  /** Redacted lifecycle event journal (never contains secret values/prompts). */
  events?(): readonly RemoteSandboxEvent[];
}

export class RemoteSandboxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RemoteSandboxError";
    this.code = code;
  }
}

export class RemoteSandboxUnavailableError extends RemoteSandboxError {
  constructor(reason: string) {
    super("remote_sandbox_unavailable", `Remote sandbox unavailable: ${reason}`);
    this.name = "RemoteSandboxUnavailableError";
  }
}

export class RemoteRegionError extends RemoteSandboxError {
  constructor(message: string) {
    super("remote_region_mismatch", message);
    this.name = "RemoteRegionError";
  }
}

export class RemoteSandboxNotFoundError extends RemoteSandboxError {
  constructor(sandboxId: string) {
    super("remote_sandbox_not_found", `Remote sandbox "${sandboxId}" was not found`);
    this.name = "RemoteSandboxNotFoundError";
  }
}

export class RemoteSandboxDestroyedError extends RemoteSandboxError {
  constructor(sandboxId: string) {
    super("remote_sandbox_destroyed", `Remote sandbox "${sandboxId}" has been destroyed`);
    this.name = "RemoteSandboxDestroyedError";
  }
}

export class RemoteProviderError extends RemoteSandboxError {
  constructor(message: string) {
    super("remote_provider_error", message);
    this.name = "RemoteProviderError";
  }
}

const REGION_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeRegion(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RemoteRegionError("Region must be a non-empty string");
  }
  const region = raw.trim().toLowerCase();
  if (!REGION_RE.test(region)) {
    throw new RemoteRegionError(`Invalid region "${String(raw)}"`);
  }
  return region;
}

export function validateRegionConfig(
  raw: unknown,
): { ok: true; region: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.trim() === "") {
    return {
      ok: false,
      reason: "region is not pinned; configure a region before creating remote sandboxes",
    };
  }
  try {
    return { ok: true, region: normalizeRegion(raw) };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "invalid region configuration",
    };
  }
}

export const DEFAULT_REMOTE_CAPABILITIES: RemoteSandboxCapabilities = {
  isolationTier: "container",
  fsIsolation: true,
  networkDeny: true,
  egressAllowlist: true,
  egressProxy: true,
  secrets: true,
  snapshot: true,
  browser: false,
  gpu: false,
  arm: false,
  persistentVolumes: true,
  regionPinning: true,
};

export function mergeCapabilities(
  overrides?: Partial<RemoteSandboxCapabilities>,
): RemoteSandboxCapabilities {
  return { ...DEFAULT_REMOTE_CAPABILITIES, ...(overrides ?? {}) };
}

export function validateTtlSeconds(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RemoteSandboxError("remote_invalid_ttl", "ttlSeconds must be a positive number");
  }
  const max = 24 * 60 * 60;
  return Math.min(Math.floor(value), max);
}

export function validateRemotePath(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    throw new RemoteSandboxError("remote_invalid_path", "Sandbox path must be non-empty");
  }
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new RemoteSandboxError("remote_invalid_path", "Sandbox path contains invalid characters");
  }
  if (!raw.startsWith("/")) {
    throw new RemoteSandboxError("remote_invalid_path", "Sandbox path must be absolute");
  }
  const parts = raw.split("/");
  if (parts.includes("..") || parts.includes(".")) {
    throw new RemoteSandboxError("remote_invalid_path", "Sandbox path must not contain traversal segments");
  }
  const normalized = parts.filter((p) => p.length > 0).join("/");
  if (!normalized) {
    throw new RemoteSandboxError("remote_invalid_path", "Sandbox path must name a file");
  }
  return `/${normalized}`;
}
