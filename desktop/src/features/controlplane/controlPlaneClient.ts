/**
 * HTTP client for the Dirgha Control Plane.
 *
 * Every call goes through one place so three product rules hold everywhere:
 * the token only ever travels in an Authorization header, a failure is turned
 * into a named kind the UI can state plainly (`unreachable`, `unauthorized`,
 * `expired`), and a response that is not the shape the contract promises is
 * refused instead of rendered as if it were.
 */

import type {
  ApprovalDecision,
  ApprovalQueue,
  ApprovalRecord,
  AvatarDetail,
  AvatarDto,
  AvatarList,
  AvatarTemplateDto,
  AvatarTemplateList,
  AvatarVersionDto,
  AvatarVersionList,
  ControlPlaneEvent,
  ControlPlaneIdentity,
  CreateAvatarRequest,
  EvidenceBundleDetail,
  EvidenceBundleList,
  HealthResponse,
  PolicyList,
  StackHealth,
  TraceLedger,
  TraceRecord,
  TraceVerification,
  UpdateAvatarPatch,
} from "./controlPlaneContract";
import {
  asApproval,
  asAvatarDto,
  asAvatarTemplateDto,
  asAvatarVersionDto,
  asEvidenceBundleDetail,
  asEvidenceBundleSummary,
  asPolicyRecord,
  asStackHealth,
  asTraceRecord,
  asVerification,
  isRecord,
} from "./controlPlaneContract";
import {
  normalizeBaseUrl,
  sessionCsrfToken,
  type ControlPlaneAuthMode,
  type ControlPlaneConnection,
} from "./controlPlaneConnection";
import { readControlPlaneEvents, type StreamState } from "./sseStream";

export type ControlPlaneErrorKind =
  | "unreachable"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "expired"
  | "conflict"
  | "rate_limited"
  | "server"
  | "http"
  | "invalid_response"
  | "unknown";

export class ControlPlaneError extends Error {
  constructor(
    readonly kind: ControlPlaneErrorKind,
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ControlPlaneError";
  }
}

export interface ControlPlaneTarget {
  baseUrl: string;
  authMode: ControlPlaneAuthMode;
  token: string;
}

export function targetOf(connection: ControlPlaneConnection): ControlPlaneTarget {
  return {
    baseUrl: normalizeBaseUrl(connection.baseUrl),
    authMode: connection.authMode,
    token: connection.authMode === "token" ? connection.token.trim() : "",
  };
}

/**
 * Hosted-message quota for the signed-in user/workspace, mirroring the
 * server's QuotaView. Numeric fields the server did not send arrive as
 * NaN so the UI renders an explicit "—" instead of a fabricated zero.
 */
export interface ChatQuota {
  used: number;
  limit: number;
  remaining: number;
  paid: boolean;
  plan: string | null;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  labels: string[];
}

export interface GitHubIssuesResult {
  connected: boolean;
  repo: string;
  state: string;
  issues: GitHubIssueSummary[];
}

/** The two opaque evidence kinds the desktop can ingest (allowlisted server-side). */
export type DesktopEvidenceKind = "checkpoint" | "browser-proof";

/** One stored desktop-evidence row as the ingest endpoint returns it. */
export interface DesktopEvidenceItem {
  id: string;
  workspaceId: string;
  threadId: string;
  kind: DesktopEvidenceKind;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface IngestDesktopEvidenceInput {
  workspaceId: string;
  threadId: string;
  kind: DesktopEvidenceKind;
  payload: Record<string, unknown>;
}

export type IngestDesktopEvidenceResult = DesktopEvidenceItem;

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

export function targetKey(target: ControlPlaneTarget): string {
  return `${target.baseUrl}|${target.authMode}|${target.token}`;
}

const DEFAULT_TIMEOUT_MS = 10_000;

type FetchLike = typeof fetch;

function errorKindForStatus(status: number): ControlPlaneErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 410) return "expired";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  return "http";
}

export class ControlPlaneClient {
  constructor(
    private readonly target: ControlPlaneTarget,
    private readonly fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
  ) {}

  /** Headers shared by JSON calls and the event stream. */
  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { accept: "application/json", ...extra };
    if (this.target.authMode === "token" && this.target.token) {
      headers.authorization = `Bearer ${this.target.token}`;
    }
    return headers;
  }

  private url(path: string): string {
    return `${this.target.baseUrl}${path}`;
  }

  private credentials(): RequestCredentials {
    return this.target.authMode === "session" ? "include" : "omit";
  }

  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const abort = (): void => controller.abort();
    init.signal?.addEventListener("abort", abort, { once: true });
    const mutating = (init.method ?? "GET") !== "GET";
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.url(path), {
          method: init.method ?? "GET",
          headers: this.headers({
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            ...(mutating && this.target.authMode === "session"
              ? csrfHeader(sessionCsrfToken())
              : {}),
          }),
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          credentials: this.credentials(),
          signal: controller.signal,
          cache: "no-store",
        });
      } catch (error) {
        if (init.signal?.aborted) throw error;
        const timedOut = controller.signal.aborted;
        throw new ControlPlaneError(
          "unreachable",
          timedOut
            ? `No answer from ${this.url("")} within ${Math.round((init.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s.`
            : `${this.url("")} did not answer. The control plane is not running, or the address is wrong.`,
        );
      }

      const text = await response.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new ControlPlaneError(
            "invalid_response",
            `${this.url(path)} answered ${response.status} with something that is not JSON.`,
            response.status,
          );
        }
      }

      if (!response.ok) {
        const apiError = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
        const kind = errorKindForStatus(response.status);
        const message =
          typeof apiError?.message === "string" && apiError.message
            ? apiError.message
            : `${this.url(path)} answered ${response.status}.`;
        throw new ControlPlaneError(
          kind,
          message,
          response.status,
          typeof apiError?.code === "string" ? apiError.code : undefined,
        );
      }
      return parsed as T;
    } finally {
      clearTimeout(timeout);
      init.signal?.removeEventListener("abort", abort);
    }
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    return this.request<HealthResponse>("/api/v1/health", { signal, timeoutMs: 4000 });
  }

  async identity(signal?: AbortSignal): Promise<ControlPlaneIdentity> {
    const body = await this.request<{ user: ControlPlaneIdentity["user"]; workspaces: ControlPlaneIdentity["workspaces"] }>(
      "/api/v1/auth/me",
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.workspaces)) {
      throw new ControlPlaneError("invalid_response", "The session response has no workspaces.");
    }
    return body;
  }

  async chatQuota(workspaceId: string, signal?: AbortSignal): Promise<ChatQuota> {
    const body = await this.request<unknown>(
      `/api/v1/chat/quota?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    if (!isRecord(body)) {
      throw new ControlPlaneError("invalid_response", "The quota response has no data.");
    }
    return {
      used: finiteNumber(body.used),
      limit: finiteNumber(body.limit),
      remaining: finiteNumber(body.remaining),
      paid: body.paid === true,
      plan: typeof body.plan === "string" && body.plan.length > 0 ? body.plan : null,
    };
  }

  async getGitHubIssues(
    repo: string,
    state: "open" | "closed" | "all",
    signal?: AbortSignal,
  ): Promise<GitHubIssuesResult> {
    const body = await this.request<unknown>(
      `/api/v1/github/issues?repo=${encodeURIComponent(repo)}&state=${encodeURIComponent(state)}`,
      { signal },
    );
    if (!isRecord(body)) {
      throw new ControlPlaneError("invalid_response", "The GitHub issues response has no data.");
    }
    const rawIssues = Array.isArray(body.issues) ? body.issues : [];
    const issues: GitHubIssueSummary[] = [];
    for (const raw of rawIssues) {
      if (!isRecord(raw)) continue;
      if (typeof raw.number !== "number" || !Number.isFinite(raw.number)) continue;
      if (typeof raw.title !== "string") continue;
      const author =
        typeof raw.author === "string"
          ? raw.author
          : isRecord(raw.author) && typeof raw.author.login === "string"
            ? raw.author.login
            : "";
      issues.push({
        number: raw.number,
        title: raw.title,
        state: typeof raw.state === "string" ? raw.state : "",
        htmlUrl: typeof raw.htmlUrl === "string" ? raw.htmlUrl : "",
        author,
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
        labels: Array.isArray(raw.labels)
          ? raw.labels.filter((label): label is string => typeof label === "string")
          : [],
      });
    }
    return {
      connected: body.connected === true,
      repo: typeof body.repo === "string" && body.repo.length > 0 ? body.repo : repo,
      state: typeof body.state === "string" && body.state.length > 0 ? body.state : state,
      issues,
    };
  }

  async traces(workspaceId: string, signal?: AbortSignal): Promise<TraceLedger> {
    const body = await this.request<{ traces?: unknown; counts?: unknown }>(
      `/api/v1/traces?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.traces)) {
      throw new ControlPlaneError("invalid_response", "The trace ledger response has no traces.");
    }
    const traces = body.traces
      .map(asTraceRecord)
      .filter((trace): trace is TraceRecord => trace !== null);
    const counts = isRecord(body.counts) ? body.counts : {};
    return {
      traces,
      counts: {
        total: typeof counts.total === "number" ? counts.total : traces.length,
        valid: typeof counts.valid === "number" ? counts.valid : 0,
        invalid: typeof counts.invalid === "number" ? counts.invalid : 0,
      },
    };
  }

  async trace(id: string, signal?: AbortSignal): Promise<TraceRecord> {
    const body = await this.request<{ trace?: unknown }>(`/api/v1/traces/${encodeURIComponent(id)}`, {
      signal,
    });
    const trace = isRecord(body) ? asTraceRecord(body.trace) : null;
    if (!trace) throw new ControlPlaneError("invalid_response", "That trace response is unreadable.");
    return trace;
  }

  /**
   * Verify a bundle the client holds. The server signs nothing here — it
   * recomputes the chain and checks the signature — so posting a mutated copy
   * returns the real verdict for that copy.
   */
  async verify(
    document: Record<string, unknown>,
    options: { workspaceId?: string; publicKeyPem?: string } = {},
    signal?: AbortSignal,
  ): Promise<TraceVerification> {
    const body = await this.request<unknown>("/api/v1/traces/verify", {
      method: "POST",
      body: {
        trace: document,
        ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
        ...(options.publicKeyPem ? { publicKeyPem: options.publicKeyPem } : {}),
      },
      signal,
    });
    const verification = asVerification(body);
    if (!verification) {
      throw new ControlPlaneError("invalid_response", "The verify response has no verdict.");
    }
    return verification;
  }

  async approvals(workspaceId: string, signal?: AbortSignal): Promise<ApprovalQueue> {
    const body = await this.request<{ approvals?: unknown; serverTime?: unknown }>(
      `/api/v1/approvals?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.approvals)) {
      throw new ControlPlaneError("invalid_response", "The approval queue response has no approvals.");
    }
    const approvals = body.approvals
      .map(asApproval)
      .filter((approval): approval is ApprovalRecord => approval !== null);
    return {
      approvals,
      serverTime: typeof body.serverTime === "string" ? body.serverTime : new Date().toISOString(),
    };
  }

  async decide(
    approvalId: string,
    decision: ApprovalDecision,
    signal?: AbortSignal,
  ): Promise<ApprovalRecord> {
    const body = await this.request<{ approval?: unknown }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: "POST", body: { decision }, signal },
    );
    const approval = isRecord(body) ? asApproval(body.approval) : null;
    if (!approval) throw new ControlPlaneError("invalid_response", "The decision response is unreadable.");
    return approval;
  }

  /** The workspace's policy manifests: signed ones are active, drafts are not. */
  async policies(workspaceId: string, signal?: AbortSignal): Promise<PolicyList> {
    const body = await this.request<{ policies?: unknown }>(
      `/api/v1/policies?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.policies)) {
      throw new ControlPlaneError("invalid_response", "The policy list response has no policies.");
    }
    return {
      policies: body.policies
        .map(asPolicyRecord)
        .filter((policy): policy is NonNullable<typeof policy> => policy !== null),
    };
  }

  /**
   * Stored canonical evidence bundles for a workspace: the audit-export read
   * surface. Summaries only — open one with `evidenceBundle` for the document
   * exactly as stored, checkpoint included.
   */
  async evidenceBundles(workspaceId: string, signal?: AbortSignal): Promise<EvidenceBundleList> {
    const body = await this.request<{ bundles?: unknown }>(
      `/api/v1/evidence/bundles?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.bundles)) {
      throw new ControlPlaneError("invalid_response", "The evidence bundle list response has no bundles.");
    }
    return {
      bundles: body.bundles
        .map(asEvidenceBundleSummary)
        .filter((bundle): bundle is NonNullable<typeof bundle> => bundle !== null),
    };
  }

  /** One stored bundle with its canonical document, verbatim. */
  async evidenceBundle(
    id: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<EvidenceBundleDetail> {
    const body = await this.request<{ bundle?: unknown }>(
      `/api/v1/evidence/bundles/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    const bundle = isRecord(body) ? asEvidenceBundleDetail(body.bundle) : null;
    if (!bundle) throw new ControlPlaneError("invalid_response", "That evidence bundle response is unreadable.");
    return bundle;
  }

  /**
   * The stack-health projection for a workspace: module versions, policy and
   * artifact digests, receipt schema versions, and explicit unknowns wherever
   * the stack lockfile cannot source a field. `stack` is null (with the reason
   * in `unknowns`) when no lock is configured — never invented state.
   */
  async stackHealth(workspaceId: string, signal?: AbortSignal): Promise<StackHealth> {
    const body = await this.request<unknown>(
      `/api/v1/stack/health?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    const health = asStackHealth(body);
    if (!health) throw new ControlPlaneError("invalid_response", "The stack health response is unreadable.");
    return health;
  }

  /**
   * Explicit desktop-evidence ingest: a local checkpoint or browser proof the
   * user chose to share. It posts the payload verbatim (POST, approver role
   * server-side) and returns the stored row.
   */
  async ingestDesktopEvidence(
    input: IngestDesktopEvidenceInput,
    signal?: AbortSignal,
  ): Promise<DesktopEvidenceItem> {
    const body = await this.request<unknown>("/api/v1/desktop/evidence/ingest", {
      method: "POST",
      body: {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        kind: input.kind,
        payload: input.payload,
      },
      signal,
    });
    if (!isRecord(body) || !isRecord(body.item)) {
      throw new ControlPlaneError("invalid_response", "The desktop evidence ingest response has no item.");
    }
    const item = body.item;
    if (typeof item.id !== "string" || (item.kind !== "checkpoint" && item.kind !== "browser-proof")) {
      throw new ControlPlaneError("invalid_response", "The desktop evidence ingest response is unreadable.");
    }
    return {
      id: item.id,
      workspaceId: typeof item.workspaceId === "string" ? item.workspaceId : input.workspaceId,
      threadId: typeof item.threadId === "string" ? item.threadId : input.threadId,
      kind: item.kind,
      payload: isRecord(item.payload) ? item.payload : {},
      createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
    };
  }

  // ── Avatars ──────────────────────────────────────────────────────────────

  private avatarPath(workspaceId: string, avatarId?: string): string {
    const base = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/avatars`;
    return avatarId === undefined ? base : `${base}/${encodeURIComponent(avatarId)}`;
  }

  /** Workspace Avatars; the server seeds defaults on first read. */
  async listAvatars(workspaceId: string, signal?: AbortSignal): Promise<AvatarList> {
    const body = await this.request<unknown>(this.avatarPath(workspaceId), { signal });
    if (!isRecord(body) || !Array.isArray(body.avatars)) {
      throw new ControlPlaneError("invalid_response", "The Avatar list response has no avatars.");
    }
    const avatars = body.avatars
      .map(asAvatarDto)
      .filter((avatar): avatar is AvatarDto => avatar !== null);
    return {
      avatars,
      count:
        typeof body.count === "number" && Number.isFinite(body.count)
          ? body.count
          : avatars.length,
    };
  }

  /**
   * Create an Avatar. Either pass `templateId` with `name`/`model` (and any
   * overrides) or the explicit `name`/`role`/`instructions`/`model` fields.
   */
  async createAvatar(
    workspaceId: string,
    input: CreateAvatarRequest,
    signal?: AbortSignal,
  ): Promise<AvatarDto> {
    const body = await this.request<unknown>(this.avatarPath(workspaceId), {
      method: "POST",
      body: input,
      signal,
    });
    const avatar = isRecord(body) ? asAvatarDto(body.avatar) : null;
    if (!avatar) {
      throw new ControlPlaneError("invalid_response", "The Avatar create response is unreadable.");
    }
    return avatar;
  }

  /** One Avatar with its instruction version history, newest version first. */
  async getAvatar(
    workspaceId: string,
    avatarId: string,
    signal?: AbortSignal,
  ): Promise<AvatarDetail> {
    const body = await this.request<unknown>(this.avatarPath(workspaceId, avatarId), { signal });
    if (!isRecord(body)) {
      throw new ControlPlaneError("invalid_response", "That Avatar response is unreadable.");
    }
    const avatar = asAvatarDto(body.avatar);
    if (!avatar || !Array.isArray(body.versions)) {
      throw new ControlPlaneError("invalid_response", "That Avatar response is unreadable.");
    }
    return {
      avatar,
      versions: body.versions
        .map(asAvatarVersionDto)
        .filter((version): version is AvatarVersionDto => version !== null),
    };
  }

  /** Patch fields on one Avatar; an instruction change appends a version row. */
  async updateAvatar(
    workspaceId: string,
    avatarId: string,
    patch: UpdateAvatarPatch,
    signal?: AbortSignal,
  ): Promise<AvatarDto> {
    const body = await this.request<unknown>(this.avatarPath(workspaceId, avatarId), {
      method: "PATCH",
      body: patch,
      signal,
    });
    const avatar = isRecord(body) ? asAvatarDto(body.avatar) : null;
    if (!avatar) {
      throw new ControlPlaneError("invalid_response", "The Avatar update response is unreadable.");
    }
    return avatar;
  }

  async deleteAvatar(
    workspaceId: string,
    avatarId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await this.request<unknown>(this.avatarPath(workspaceId, avatarId), {
      method: "DELETE",
      signal,
    });
    if (!isRecord(body) || body.ok !== true) {
      throw new ControlPlaneError("invalid_response", "The Avatar delete response is unreadable.");
    }
  }

  async listAvatarVersions(
    workspaceId: string,
    avatarId: string,
    signal?: AbortSignal,
  ): Promise<AvatarVersionList> {
    const body = await this.request<unknown>(`${this.avatarPath(workspaceId, avatarId)}/versions`, {
      signal,
    });
    if (!isRecord(body) || !Array.isArray(body.versions)) {
      throw new ControlPlaneError("invalid_response", "The Avatar version response has no versions.");
    }
    return {
      versions: body.versions
        .map(asAvatarVersionDto)
        .filter((version): version is AvatarVersionDto => version !== null),
    };
  }

  /** Built-in Avatar templates a create form can start from. */
  async listAvatarTemplates(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<AvatarTemplateList> {
    const body = await this.request<unknown>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/avatar-templates`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.templates)) {
      throw new ControlPlaneError("invalid_response", "The Avatar template response has no templates.");
    }
    return {
      templates: body.templates
        .map(asAvatarTemplateDto)
        .filter((template): template is AvatarTemplateDto => template !== null),
    };
  }

  /** Subscribe to `/api/v1/events`; the returned function stops it. */
  subscribeEvents(
    workspaceId: string,
    onEvent: (event: ControlPlaneEvent) => void,
    onState: (state: StreamState) => void,
  ): () => void {
    const controller = new AbortController();
    void readControlPlaneEvents({
      url: this.url(`/api/v1/events?workspaceId=${encodeURIComponent(workspaceId)}`),
      headers: this.headers(),
      credentials: this.credentials(),
      handlers: { onEvent, onState },
      signal: controller.signal,
    });
    return () => controller.abort();
  }
}

function csrfHeader(token: string | null): Record<string, string> {
  return token ? { "x-dirgha-csrf": token } : {};
}
