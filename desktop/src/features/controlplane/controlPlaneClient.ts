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
  AddAvatarTeamMemberRequest,
  ApprovalDecision,
  ApprovalQueue,
  ApprovalRecord,
  AutomationDto,
  AutomationList,
  ActivityLedger,
  AutomationRunDto,
  BillingStatus,
  CreateAutomationRequest,
  CreateAutomationResult,
  UpdateAutomationRequest,
  AvatarComputerDto,
  AvatarComputerList,
  AvatarDetail,
  AvatarDto,
  AvatarList,
  AvatarMemoryDto,
  AvatarMemoryList,
  AvatarMemoryWriteResult,
  AvatarTaskList,
  AvatarTaskStatus,
  AvatarTemplateDto,
  AvatarTemplateList,
  AvatarVersionDto,
  AvatarVersionList,
  CaptainActInput,
  CaptainActResult,
  CaptainFleetList,
  CaptainListFleetRequest,
  ControlPlaneApiToken,
  ControlPlaneDevice,
  ControlPlaneEvent,
  ControlPlaneIdentity,
  CreateAvatarComputerRequest,
  CreateAvatarMemoryRequest,
  CreateAvatarRequest,
  CreateAvatarTaskRequest,
  CreateAvatarTeamRequest,
  EvidenceBundleDetail,
  EvidenceBundleList,
  FleetAvatarDto,
  HealthResponse,
  HeartbeatAvatarComputerRequest,
  PolicyList,
  PostAvatarTeamMessageRequest,
  RecordAvatarUsageRequest,
  RecordAvatarUsageResult,
  StackHealth,
  TeamDetail,
  TeamDto,
  TeamList,
  TeamMemberDto,
  TeamMessageDto,
  TeamMessageList,
  TeamMessagePostResult,
  TeamTaskDto,
  TraceLedger,
  TraceRecord,
  TraceVerification,
  UpdateAvatarMemoryPatch,
  UpdateAvatarPatch,
  UpdateAvatarTaskPatch,
  UpdateAvatarTeamPatch,
  WorkspaceMember,
} from "./controlPlaneContract";
import {
  asActivityLedger,
  asApiToken,
  asApproval,
  asAutomationDto,
  asAutomationRunDto,
  asBillingStatus,
  asAvatarComputerDto,
  asAvatarDto,
  asAvatarMemoryDto,
  asAvatarTemplateDto,
  asAvatarVersionDto,
  asCaptainActResult,
  asDevice,
  asEvidenceBundleDetail,
  asEvidenceBundleSummary,
  asFleetAvatarDto,
  asPolicyRecord,
  asStackHealth,
  asTeamDto,
  asTeamMemberDto,
  asTeamMessageDto,
  asTeamTaskDto,
  asTraceRecord,
  asWorkspaceMember,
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

  /**
   * End the cookie session on the server. Bearer callers have no server-side
   * session to end; the identity surface clears only its local credential.
   */
  async logout(signal?: AbortSignal): Promise<void> {
    await this.request<unknown>("/api/v1/auth/logout", { method: "POST", signal });
  }

  /** Paired devices for an organization (viewer role or above). */
  async devices(workspaceId: string, signal?: AbortSignal): Promise<ControlPlaneDevice[]> {
    const body = await this.request<unknown>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/devices`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.devices)) {
      throw new ControlPlaneError("invalid_response", "The device list has no devices array.");
    }
    const devices = body.devices.map(asDevice);
    if (devices.some((device) => device === null)) {
      throw new ControlPlaneError("invalid_response", "The device list has a malformed entry.");
    }
    return devices as ControlPlaneDevice[];
  }

  /** Active API tokens for an organization (admin role). */
  async apiTokens(workspaceId: string, signal?: AbortSignal): Promise<ControlPlaneApiToken[]> {
    const body = await this.request<unknown>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tokens`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.tokens)) {
      throw new ControlPlaneError("invalid_response", "The token list has no tokens array.");
    }
    const tokens = body.tokens.map(asApiToken);
    if (tokens.some((token) => token === null)) {
      throw new ControlPlaneError("invalid_response", "The token list has a malformed entry.");
    }
    return tokens as ControlPlaneApiToken[];
  }

  /** Revoke one API token; the server answers 204 and the token never returns. */
  async revokeApiToken(
    workspaceId: string,
    tokenId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request<unknown>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tokens/${encodeURIComponent(tokenId)}`,
      { method: "DELETE", signal },
    );
  }

  /** Workspace memberships (viewer role or above); read-only. */
  async members(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceMember[]> {
    const body = await this.request<unknown>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.members)) {
      throw new ControlPlaneError("invalid_response", "The member list has no members array.");
    }
    const members = body.members.map(asWorkspaceMember);
    if (members.some((member) => member === null)) {
      throw new ControlPlaneError("invalid_response", "The member list has a malformed entry.");
    }
    return members as WorkspaceMember[];
  }

  /** Plan, entitlement and order history (viewer role or above); read-only. */
  async billingStatus(workspaceId: string, signal?: AbortSignal): Promise<BillingStatus> {
    const body = await this.request<unknown>(
      `/api/v1/billing/status?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    const status = asBillingStatus(body);
    if (!status) {
      throw new ControlPlaneError("invalid_response", "The billing status response is unreadable.");
    }
    return status;
  }

  /** Recent run records for a workspace (viewer role or above); read-only. */
  async runs(workspaceId: string, signal?: AbortSignal): Promise<ActivityLedger> {
    const body = await this.request<unknown>(
      `/api/v1/runs?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal },
    );
    const ledger = asActivityLedger(body);
    if (!ledger) {
      throw new ControlPlaneError("invalid_response", "The run ledger response has no runs.");
    }
    return ledger;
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

  // ── Avatar teams, tasks and hub ──────────────────────────────────────────

  private workspacePath(workspaceId: string, suffix: string): string {
    return `/api/v1/workspaces/${encodeURIComponent(workspaceId)}${suffix}`;
  }

  private teamPath(workspaceId: string, teamId?: string): string {
    const base = this.workspacePath(workspaceId, "/avatar-teams");
    return teamId === undefined ? base : `${base}/${encodeURIComponent(teamId)}`;
  }

  private computerPath(workspaceId: string, avatarId: string, computerId?: string): string {
    const base = `${this.avatarPath(workspaceId, avatarId)}/computers`;
    return computerId === undefined ? base : `${base}/${encodeURIComponent(computerId)}`;
  }

  async listAvatarTeams(workspaceId: string, signal?: AbortSignal): Promise<TeamList> {
    const body = await this.request<unknown>(this.teamPath(workspaceId), { signal });
    if (!isRecord(body) || !Array.isArray(body.teams)) {
      throw new ControlPlaneError("invalid_response", "The team list response has no teams.");
    }
    const teams = body.teams
      .map(asTeamDto)
      .filter((team): team is TeamDto => team !== null);
    return {
      teams,
      count:
        typeof body.count === "number" && Number.isFinite(body.count)
          ? body.count
          : teams.length,
    };
  }

  async createAvatarTeam(
    workspaceId: string,
    input: CreateAvatarTeamRequest,
    signal?: AbortSignal,
  ): Promise<TeamDto> {
    const body = await this.request<unknown>(this.teamPath(workspaceId), {
      method: "POST",
      body: input,
      signal,
    });
    const team = isRecord(body) ? asTeamDto(body.team) : null;
    if (!team) {
      throw new ControlPlaneError("invalid_response", "The team create response is unreadable.");
    }
    return team;
  }

  async getAvatarTeam(
    workspaceId: string,
    teamId: string,
    signal?: AbortSignal,
  ): Promise<TeamDetail> {
    const body = await this.request<unknown>(this.teamPath(workspaceId, teamId), { signal });
    if (!isRecord(body)) {
      throw new ControlPlaneError("invalid_response", "That team response is unreadable.");
    }
    const team = asTeamDto(body.team);
    if (
      !team ||
      !Array.isArray(body.members) ||
      !Array.isArray(body.messages) ||
      !Array.isArray(body.tasks)
    ) {
      throw new ControlPlaneError("invalid_response", "That team response is unreadable.");
    }
    return {
      team,
      members: body.members
        .map(asTeamMemberDto)
        .filter((member): member is TeamMemberDto => member !== null),
      messages: body.messages
        .map(asTeamMessageDto)
        .filter((message): message is TeamMessageDto => message !== null),
      tasks: body.tasks
        .map(asTeamTaskDto)
        .filter((task): task is TeamTaskDto => task !== null),
    };
  }

  async updateAvatarTeam(
    workspaceId: string,
    teamId: string,
    patch: UpdateAvatarTeamPatch,
    signal?: AbortSignal,
  ): Promise<TeamDto> {
    const body = await this.request<unknown>(this.teamPath(workspaceId, teamId), {
      method: "PATCH",
      body: patch,
      signal,
    });
    const team = isRecord(body) ? asTeamDto(body.team) : null;
    if (!team) {
      throw new ControlPlaneError("invalid_response", "The team update response is unreadable.");
    }
    return team;
  }

  async deleteAvatarTeam(
    workspaceId: string,
    teamId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await this.request<unknown>(this.teamPath(workspaceId, teamId), {
      method: "DELETE",
      signal,
    });
    if (!isRecord(body) || body.ok !== true) {
      throw new ControlPlaneError("invalid_response", "The team delete response is unreadable.");
    }
  }

  async addAvatarTeamMember(
    workspaceId: string,
    teamId: string,
    input: AddAvatarTeamMemberRequest,
    signal?: AbortSignal,
  ): Promise<TeamMemberDto> {
    const body = await this.request<unknown>(`${this.teamPath(workspaceId, teamId)}/members`, {
      method: "POST",
      body: input,
      signal,
    });
    const member = isRecord(body) ? asTeamMemberDto(body.member) : null;
    if (!member) {
      throw new ControlPlaneError("invalid_response", "The team member response is unreadable.");
    }
    return member;
  }

  async removeAvatarTeamMember(
    workspaceId: string,
    teamId: string,
    avatarId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await this.request<unknown>(
      `${this.teamPath(workspaceId, teamId)}/members/${encodeURIComponent(avatarId)}`,
      { method: "DELETE", signal },
    );
    if (!isRecord(body) || body.ok !== true) {
      throw new ControlPlaneError(
        "invalid_response",
        "The team member remove response is unreadable.",
      );
    }
  }

  async listAvatarTeamMessages(
    workspaceId: string,
    teamId: string,
    signal?: AbortSignal,
  ): Promise<TeamMessageList> {
    const body = await this.request<unknown>(`${this.teamPath(workspaceId, teamId)}/messages`, {
      signal,
    });
    if (!isRecord(body) || !Array.isArray(body.messages)) {
      throw new ControlPlaneError("invalid_response", "The team message response has no messages.");
    }
    return {
      messages: body.messages
        .map(asTeamMessageDto)
        .filter((message): message is TeamMessageDto => message !== null),
    };
  }

  async postAvatarTeamMessage(
    workspaceId: string,
    teamId: string,
    input: PostAvatarTeamMessageRequest,
    signal?: AbortSignal,
  ): Promise<TeamMessagePostResult> {
    const body = await this.request<unknown>(`${this.teamPath(workspaceId, teamId)}/messages`, {
      method: "POST",
      body: input,
      signal,
    });
    if (!isRecord(body)) {
      throw new ControlPlaneError(
        "invalid_response",
        "The team message send response is unreadable.",
      );
    }
    const message = asTeamMessageDto(body.message);
    if (!message || !Array.isArray(body.delegatedTasks)) {
      throw new ControlPlaneError(
        "invalid_response",
        "The team message send response is unreadable.",
      );
    }
    return {
      message,
      delegatedTasks: body.delegatedTasks
        .map(asTeamTaskDto)
        .filter((task): task is TeamTaskDto => task !== null),
    };
  }

  async captainListFleet(
    workspaceId: string,
    teamId: string,
    input: CaptainListFleetRequest,
    signal?: AbortSignal,
  ): Promise<CaptainFleetList> {
    const body = await this.request<unknown>(
      `${this.teamPath(workspaceId, teamId)}/captain/list-fleet`,
      { method: "POST", body: input, signal },
    );
    if (!isRecord(body) || !Array.isArray(body.fleet)) {
      throw new ControlPlaneError("invalid_response", "The Captain fleet response has no fleet.");
    }
    return {
      fleet: body.fleet
        .map(asFleetAvatarDto)
        .filter((avatar): avatar is FleetAvatarDto => avatar !== null),
    };
  }

  async captainAct(
    workspaceId: string,
    teamId: string,
    input: CaptainActInput,
    signal?: AbortSignal,
  ): Promise<CaptainActResult> {
    const body = await this.request<unknown>(
      `${this.teamPath(workspaceId, teamId)}/captain/act`,
      {
        method: "POST",
        body: {
          actorAvatarId: input.actorAvatarId,
          tool: input.tool,
          targetAvatarId: input.targetAvatarId,
          payload: input.payload ?? null,
        },
        signal,
      },
    );
    const result = asCaptainActResult(body);
    if (!result) {
      throw new ControlPlaneError("invalid_response", "The Captain action response is unreadable.");
    }
    return result;
  }

  async listAvatarTasks(
    workspaceId: string,
    params: { avatarId?: string; status?: AvatarTaskStatus } = {},
    signal?: AbortSignal,
  ): Promise<AvatarTaskList> {
    const query: string[] = [];
    if (params.avatarId) query.push(`avatarId=${encodeURIComponent(params.avatarId)}`);
    if (params.status) query.push(`status=${encodeURIComponent(params.status)}`);
    const suffix = query.length > 0 ? `?${query.join("&")}` : "";
    const body = await this.request<unknown>(
      `${this.workspacePath(workspaceId, "/avatar-tasks")}${suffix}`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.tasks)) {
      throw new ControlPlaneError("invalid_response", "The Avatar task list response has no tasks.");
    }
    const tasks = body.tasks
      .map(asTeamTaskDto)
      .filter((task): task is TeamTaskDto => task !== null);
    return {
      tasks,
      count:
        typeof body.count === "number" && Number.isFinite(body.count)
          ? body.count
          : tasks.length,
    };
  }

  async createAvatarTask(
    workspaceId: string,
    input: CreateAvatarTaskRequest,
    signal?: AbortSignal,
  ): Promise<TeamTaskDto> {
    const body = await this.request<unknown>(this.workspacePath(workspaceId, "/avatar-tasks"), {
      method: "POST",
      body: input,
      signal,
    });
    const task = isRecord(body) ? asTeamTaskDto(body.task) : null;
    if (!task) {
      throw new ControlPlaneError("invalid_response", "The Avatar task create response is unreadable.");
    }
    return task;
  }

  async updateAvatarTask(
    workspaceId: string,
    taskId: string,
    patch: UpdateAvatarTaskPatch,
    signal?: AbortSignal,
  ): Promise<TeamTaskDto> {
    const body = await this.request<unknown>(
      `${this.workspacePath(workspaceId, "/avatar-tasks")}/${encodeURIComponent(taskId)}`,
      { method: "PATCH", body: patch, signal },
    );
    const task = isRecord(body) ? asTeamTaskDto(body.task) : null;
    if (!task) {
      throw new ControlPlaneError("invalid_response", "The Avatar task update response is unreadable.");
    }
    return task;
  }

  async listAvatarMemories(
    workspaceId: string,
    avatarId: string,
    signal?: AbortSignal,
  ): Promise<AvatarMemoryList> {
    const body = await this.request<unknown>(`${this.avatarPath(workspaceId, avatarId)}/memories`, {
      signal,
    });
    if (!isRecord(body) || !Array.isArray(body.memories)) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar memory response has no memories.",
      );
    }
    const memories = body.memories
      .map(asAvatarMemoryDto)
      .filter((memory): memory is AvatarMemoryDto => memory !== null);
    return {
      memories,
      count:
        typeof body.count === "number" && Number.isFinite(body.count)
          ? body.count
          : memories.length,
    };
  }

  async createAvatarMemory(
    workspaceId: string,
    avatarId: string,
    input: CreateAvatarMemoryRequest,
    signal?: AbortSignal,
  ): Promise<AvatarMemoryWriteResult> {
    const body = await this.request<unknown>(`${this.avatarPath(workspaceId, avatarId)}/memories`, {
      method: "POST",
      body: input,
      signal,
    });
    if (!isRecord(body) || typeof body.created !== "boolean") {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar memory write response is unreadable.",
      );
    }
    const memory = asAvatarMemoryDto(body.memory);
    if (!memory) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar memory write response is unreadable.",
      );
    }
    return {
      memory,
      created: body.created,
      traceId: typeof body.traceId === "string" ? body.traceId : null,
    };
  }

  async updateAvatarMemory(
    workspaceId: string,
    avatarId: string,
    memoryId: string,
    patch: UpdateAvatarMemoryPatch,
    signal?: AbortSignal,
  ): Promise<AvatarMemoryDto> {
    const body = await this.request<unknown>(
      `${this.avatarPath(workspaceId, avatarId)}/memories/${encodeURIComponent(memoryId)}`,
      { method: "PATCH", body: patch, signal },
    );
    const memory = isRecord(body) ? asAvatarMemoryDto(body.memory) : null;
    if (!memory) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar memory update response is unreadable.",
      );
    }
    return memory;
  }

  async deleteAvatarMemory(
    workspaceId: string,
    avatarId: string,
    memoryId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await this.request<unknown>(
      `${this.avatarPath(workspaceId, avatarId)}/memories/${encodeURIComponent(memoryId)}`,
      { method: "DELETE", signal },
    );
    if (!isRecord(body) || body.ok !== true) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar memory delete response is unreadable.",
      );
    }
  }

  async listAvatarComputers(
    workspaceId: string,
    avatarId: string,
    signal?: AbortSignal,
  ): Promise<AvatarComputerList> {
    const body = await this.request<unknown>(this.computerPath(workspaceId, avatarId), {
      signal,
    });
    if (!isRecord(body) || !Array.isArray(body.computers)) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar computer response has no computers.",
      );
    }
    const computers = body.computers
      .map(asAvatarComputerDto)
      .filter((computer): computer is AvatarComputerDto => computer !== null);
    return {
      computers,
      count:
        typeof body.count === "number" && Number.isFinite(body.count)
          ? body.count
          : computers.length,
    };
  }

  async createAvatarComputer(
    workspaceId: string,
    avatarId: string,
    input: CreateAvatarComputerRequest,
    signal?: AbortSignal,
  ): Promise<AvatarComputerDto> {
    const body = await this.request<unknown>(this.computerPath(workspaceId, avatarId), {
      method: "POST",
      body: input,
      signal,
    });
    const computer = isRecord(body) ? asAvatarComputerDto(body.computer) : null;
    if (!computer) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar computer create response is unreadable.",
      );
    }
    return computer;
  }

  async heartbeatAvatarComputer(
    workspaceId: string,
    avatarId: string,
    computerId: string,
    input: HeartbeatAvatarComputerRequest = {},
    signal?: AbortSignal,
  ): Promise<AvatarComputerDto> {
    const body = await this.request<unknown>(
      `${this.computerPath(workspaceId, avatarId, computerId)}/heartbeat`,
      { method: "POST", body: input, signal },
    );
    const computer = isRecord(body) ? asAvatarComputerDto(body.computer) : null;
    if (!computer) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar computer heartbeat response is unreadable.",
      );
    }
    return computer;
  }

  async takeoverAvatarComputer(
    workspaceId: string,
    avatarId: string,
    computerId: string,
    signal?: AbortSignal,
  ): Promise<AvatarComputerDto> {
    const body = await this.request<unknown>(
      `${this.computerPath(workspaceId, avatarId, computerId)}/takeover`,
      { method: "POST", signal },
    );
    const computer = isRecord(body) ? asAvatarComputerDto(body.computer) : null;
    if (!computer) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar computer takeover response is unreadable.",
      );
    }
    return computer;
  }

  async releaseAvatarComputer(
    workspaceId: string,
    avatarId: string,
    computerId: string,
    signal?: AbortSignal,
  ): Promise<AvatarComputerDto> {
    const body = await this.request<unknown>(
      `${this.computerPath(workspaceId, avatarId, computerId)}/release`,
      { method: "POST", signal },
    );
    const computer = isRecord(body) ? asAvatarComputerDto(body.computer) : null;
    if (!computer) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar computer release response is unreadable.",
      );
    }
    return computer;
  }

  async deleteAvatarComputer(
    workspaceId: string,
    avatarId: string,
    computerId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await this.request<unknown>(
      this.computerPath(workspaceId, avatarId, computerId),
      { method: "DELETE", signal },
    );
    if (!isRecord(body) || body.ok !== true) {
      throw new ControlPlaneError(
        "invalid_response",
        "The Avatar computer delete response is unreadable.",
      );
    }
  }

  async recordAvatarUsage(
    workspaceId: string,
    avatarId: string,
    input: RecordAvatarUsageRequest,
    signal?: AbortSignal,
  ): Promise<RecordAvatarUsageResult> {
    const body = await this.request<unknown>(`${this.avatarPath(workspaceId, avatarId)}/usage`, {
      method: "POST",
      body: input,
      signal,
    });
    const avatar = isRecord(body) ? asAvatarDto(body.avatar) : null;
    if (!avatar) {
      throw new ControlPlaneError("invalid_response", "The Avatar usage response is unreadable.");
    }
    return { avatar };
  }

  async listAutomations(workspaceId: string, signal?: AbortSignal): Promise<AutomationList> {
    const body = await this.request<unknown>(this.workspacePath(workspaceId, "/automations"), {
      signal,
    });
    if (!isRecord(body) || !Array.isArray(body.automations)) {
      throw new ControlPlaneError(
        "invalid_response",
        "The automation list response has no automations.",
      );
    }
    return {
      automations: body.automations
        .map(asAutomationDto)
        .filter((automation): automation is AutomationDto => automation !== null),
    };
  }

  /**
   * Create a workspace automation. A webhook trigger returns its one-time
   * hook token here and nowhere else.
   */
  async createAutomation(
    workspaceId: string,
    body: CreateAutomationRequest,
    signal?: AbortSignal,
  ): Promise<CreateAutomationResult> {
    const response = await this.request<unknown>(this.workspacePath(workspaceId, "/automations"), {
      method: "POST",
      body,
      signal,
    });
    const automation = isRecord(response) ? asAutomationDto(response.automation) : null;
    if (!automation) {
      throw new ControlPlaneError(
        "invalid_response",
        "The automation create response is unreadable.",
      );
    }
    return {
      automation,
      hookToken:
        isRecord(response) && typeof response.hookToken === "string" && response.hookToken.length > 0
          ? response.hookToken
          : null,
    };
  }

  async updateAutomation(
    workspaceId: string,
    automationId: string,
    patch: UpdateAutomationRequest,
    signal?: AbortSignal,
  ): Promise<AutomationDto> {
    const response = await this.request<unknown>(
      `${this.workspacePath(workspaceId, "/automations")}/${encodeURIComponent(automationId)}`,
      { method: "PATCH", body: patch, signal },
    );
    const automation = isRecord(response) ? asAutomationDto(response.automation) : null;
    if (!automation) {
      throw new ControlPlaneError(
        "invalid_response",
        "The automation update response is unreadable.",
      );
    }
    return automation;
  }

  async deleteAutomation(
    workspaceId: string,
    automationId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request<unknown>(
      `${this.workspacePath(workspaceId, "/automations")}/${encodeURIComponent(automationId)}`,
      { method: "DELETE", signal },
    );
  }

  /** Queue one durable run row. The control plane executes; the renderer never does. */
  async runAutomation(
    workspaceId: string,
    automationId: string,
    signal?: AbortSignal,
  ): Promise<AutomationRunDto> {
    const response = await this.request<unknown>(
      `${this.workspacePath(workspaceId, "/automations")}/${encodeURIComponent(automationId)}/run`,
      { method: "POST", body: {}, signal },
    );
    const run = isRecord(response) ? asAutomationRunDto(response.run) : null;
    if (!run) {
      throw new ControlPlaneError(
        "invalid_response",
        "The automation run response is unreadable.",
      );
    }
    return run;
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
