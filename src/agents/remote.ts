/**
 * Thin federation view over Arniko's HTTP job contracts.
 *
 * Read-only and fail-closed: requests go through the shared guarded JSON
 * client (SSRF-checked dial, redirects refused), a missing token returns
 * `credentials-unavailable` without dialling, 401/403 map to `scope-denied`,
 * transport/5xx errors to `unavailable`, and malformed payloads to
 * `invalid-response`. Hosted multi-region execution, token refresh and
 * managed retries stay out of scope for this local-first adapter.
 */

import { jsonRequest, IntegrationError } from "../integrations/http.js";
import type { ConnectorFn } from "../utils/safe-fetch.js";
import type { DnsLookupFn } from "../utils/url-guard.js";
import type { BackgroundJobManifest, DurableJobState } from "./durable.js";

export type RemoteJobState = "queued" | "running" | "completed" | "failed" | "canceled" | "unknown";

export interface RemoteJobView {
  source: "remote";
  id: string;
  name: string;
  state: RemoteJobState;
  updatedAt: number;
  lastLine: string;
  checkpointSeq?: number;
}

export interface LocalJobView {
  source: "local";
  id: string;
  name: string;
  state: DurableJobState;
  updatedAt: number;
  lastLine: string;
  checkpointSeq: number;
  watchers: number;
}

export type FederationJobView = LocalJobView | RemoteJobView;

export type RemoteJobsFailureReason =
  | "credentials-unavailable"
  | "scope-denied"
  | "unavailable"
  | "invalid-response";

export interface RemoteJobsFailure {
  ok: false;
  reason: RemoteJobsFailureReason;
  detail?: string;
}

export type RemoteJobsResult = { ok: true; jobs: RemoteJobView[] } | RemoteJobsFailure;
export type RemoteJobResult = { ok: true; job: RemoteJobView } | RemoteJobsFailure;

export interface ArnikoJobsClientOptions {
  baseUrl?: string;
  bearerToken?: string;
  timeoutMs?: number;
  allowPrivateFetch?: boolean;
  connector?: ConnectorFn;
  lookupFn?: DnsLookupFn;
}

export interface ArnikoJobsClient {
  listJobs(): Promise<RemoteJobsResult>;
  getJob(id: string): Promise<RemoteJobResult>;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
  } catch {
    return false;
  }
}

const REMOTE_STATE_ALIASES: Record<string, RemoteJobState> = {
  queued: "queued",
  pending: "queued",
  waiting: "queued",
  running: "running",
  in_progress: "running",
  active: "running",
  completed: "completed",
  complete: "completed",
  succeeded: "completed",
  done: "completed",
  failed: "failed",
  error: "failed",
  cancelled: "canceled",
  canceled: "canceled",
};

export function normalizeRemoteState(raw: unknown): RemoteJobState {
  if (typeof raw !== "string") return "unknown";
  return REMOTE_STATE_ALIASES[raw.trim().toLowerCase()] ?? "unknown";
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/** Map one remote job payload; undefined when it has no usable id. */
export function toRemoteJobView(raw: unknown): RemoteJobView | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : typeof record.jobId === "string" ? record.jobId : undefined;
  if (!id || id.length === 0) return undefined;
  const name =
    typeof record.name === "string"
      ? record.name
      : typeof record.title === "string"
        ? record.title
        : id;
  const lastLine =
    typeof record.lastLine === "string"
      ? record.lastLine
      : typeof record.message === "string"
        ? record.message
        : typeof record.statusLine === "string"
          ? record.statusLine
          : "";
  return {
    source: "remote",
    id,
    name,
    state: normalizeRemoteState(record.state ?? record.status),
    updatedAt: parseTimestamp(record.updatedAt ?? record.updated_at ?? record.createdAt),
    lastLine,
    ...(typeof record.checkpointSeq === "number" ? { checkpointSeq: record.checkpointSeq } : {}),
  };
}

function classifyFailure(error: unknown): RemoteJobsFailure {
  if (error instanceof IntegrationError) {
    if (error.status === 401 || error.status === 403) {
      return { ok: false, reason: "scope-denied", detail: error.message };
    }
    if (error.status !== undefined && error.status >= 400 && error.status < 500) {
      return { ok: false, reason: "invalid-response", detail: error.message };
    }
    return { ok: false, reason: "unavailable", detail: error.message };
  }
  return {
    ok: false,
    reason: "unavailable",
    detail: error instanceof Error ? error.message : String(error),
  };
}

export function createArnikoJobsClient(opts: ArnikoJobsClientOptions = {}): ArnikoJobsClient {
  const baseUrl = opts.baseUrl ?? process.env.DIRGHA_ARNIKO_URL ?? "http://localhost:3010";
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const bearerToken = opts.bearerToken ?? process.env.DIRGHA_ARNIKO_TOKEN;
  const allowPrivateFetch = opts.allowPrivateFetch ?? isLoopbackUrl(baseUrl);
  const transport = {
    ...(opts.connector ? { connector: opts.connector } : {}),
    ...(opts.lookupFn ? { lookupFn: opts.lookupFn } : {}),
  };

  async function request(path: string): Promise<unknown> {
    if (!bearerToken) {
      throw new IntegrationError("credentials-unavailable");
    }
    return jsonRequest<unknown>({
      baseUrl,
      path,
      token: bearerToken,
      timeoutMs,
      allowPrivateFetch,
      ...transport,
    });
  }

  return {
    async listJobs(): Promise<RemoteJobsResult> {
      if (!bearerToken) return { ok: false, reason: "credentials-unavailable" };
      try {
        const payload = await request("/api/arniko/jobs");
        const rawJobs =
          typeof payload === "object" && payload !== null && Array.isArray((payload as { jobs?: unknown }).jobs)
            ? ((payload as { jobs: unknown[] }).jobs)
            : undefined;
        if (!rawJobs) {
          return { ok: false, reason: "invalid-response", detail: "expected a jobs array" };
        }
        const jobs: RemoteJobView[] = [];
        for (const raw of rawJobs) {
          const view = toRemoteJobView(raw);
          if (view) jobs.push(view);
        }
        return { ok: true, jobs };
      } catch (error) {
        return classifyFailure(error);
      }
    },

    async getJob(id: string): Promise<RemoteJobResult> {
      if (!bearerToken) return { ok: false, reason: "credentials-unavailable" };
      if (id.trim().length === 0 || id === "." || id === ".." || id.includes("/") || id.includes("\\")) {
        return { ok: false, reason: "invalid-response", detail: "invalid job id" };
      }
      try {
        const payload = await request(`/api/arniko/jobs/${encodeURIComponent(id)}`);
        const raw =
          typeof payload === "object" && payload !== null && "job" in payload
            ? (payload as { job: unknown }).job
            : payload;
        const view = toRemoteJobView(raw);
        if (!view) return { ok: false, reason: "invalid-response", detail: "job payload has no id" };
        return { ok: true, job: view };
      } catch (error) {
        return classifyFailure(error);
      }
    },
  };
}

export function toLocalJobView(manifest: BackgroundJobManifest): LocalJobView {
  return {
    source: "local",
    id: manifest.id,
    name: manifest.name,
    state: manifest.state,
    updatedAt: manifest.updatedAt,
    lastLine: manifest.lastLine,
    checkpointSeq: manifest.checkpointSeq,
    watchers: manifest.attachments.length,
  };
}

export interface FederationView {
  jobs: FederationJobView[];
  remote:
    | { ok: true; count: number }
    | { ok: false; reason: RemoteJobsFailureReason; detail?: string };
}

/** Merge local durable jobs with the remote view; local always renders. */
export function buildFederationView(
  local: readonly BackgroundJobManifest[],
  remote: RemoteJobsResult,
): FederationView {
  const localViews = local
    .map(toLocalJobView)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  if (!remote.ok) {
    return {
      jobs: localViews,
      remote: {
        ok: false,
        reason: remote.reason,
        ...(remote.detail !== undefined ? { detail: remote.detail } : {}),
      },
    };
  }
  const seen = new Set<string>();
  const remoteViews: RemoteJobView[] = [];
  for (const job of remote.jobs) {
    if (seen.has(job.id)) continue;
    seen.add(job.id);
    remoteViews.push(job);
  }
  return {
    jobs: [...localViews, ...remoteViews],
    remote: { ok: true, count: remoteViews.length },
  };
}
