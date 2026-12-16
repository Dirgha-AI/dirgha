/**
 * Hand-written client wrapper over the generated OpenAPI types.
 *
 * The path/method surface is NOT hand-maintained: every call below goes
 * through the `openapi-fetch` client typed with `paths` from
 * `./generated.ts`, which `scripts/generate-sdk.mjs` regenerates from the
 * control-plane document. What this wrapper adds, once, for every route:
 *
 *   - `baseUrl` (scheme + host, e.g. `http://127.0.0.1:4100`),
 *   - credentials: `Authorization: Bearer <token>` for agents/CLI, or the
 *     `dirgha_session` cookie plus the `x-dirgha-csrf` double-submit header
 *     for browser sessions (the server's two authentication modes),
 *   - one error model: every failure becomes a `DirghaApiError`
 *     (`status`, `code`, `message`, `details`, `requestId`, `retryAfter`).
 *
 * The convenience methods (`ingestDesktopEvidence`, `exportAuditBundle`, …)
 * are thin typed facades over the same generated client. Their return DTOs
 * are hand-written projections of the server DTOs — the server's OpenAPI
 * document currently declares generic JSON bodies (it is derived from the
 * route table, not from per-handler schemas), so bodies are carried as
 * `Record<string, unknown>` at the wire boundary and narrowed here. When the
 * server adds request/response schemas, these DTOs and the single
 * `as never` body cast disappear with no change to the call sites.
 */

import createClient, { type Client, type ClientOptions } from "openapi-fetch";
import type { paths as DirghaApiPaths } from "./generated.ts";
import { DirghaApiError, networkError, toApiError } from "./errors.ts";

export type JsonObject = Record<string, unknown>;

export interface DirghaAuth {
  /**
   * Personal access token (`Authorization: Bearer <token>`), as minted by
   * `POST /api/v1/tokens`. The mode for agents, the CLI and SDKs.
   */
  token?: string;
  /**
   * `dirgha_session` cookie value issued by `POST /api/v1/auth/login`.
   * In a browser, omit this and let the ambient cookie travel with
   * `credentials: "include"` instead — JS cannot set the Cookie header
   * there anyway.
   */
  sessionCookie?: string;
  /**
   * `dirgha_csrf` token for session writes: sent as the `dirgha_csrf`
   * cookie AND echoed as the `x-dirgha-csrf` header, exactly the
   * double-submit the server verifies. Bearer callers are exempt and do
   * not need it.
   */
  csrfToken?: string;
}

export interface DirghaClientOptions {
  /** Control-plane origin, e.g. `http://127.0.0.1:4100`. */
  baseUrl: string;
  auth?: DirghaAuth;
  /**
   * Fetch implementation, defaulting to the host `fetch` (Node ≥ 22).
   * Tests pass a mock to capture the outgoing request and fake the answer.
   */
  fetch?: ClientOptions["fetch"];
  /** Extra headers merged under the credential headers (credentials win). */
  headers?: Record<string, string>;
  /** Fetch credentials policy; use `"include"` for ambient-cookie browser sessions. */
  credentials?: ClientOptions["credentials"];
}

/** Server DTO for one desktop evidence record (`desktop-evidence/routes.ts`). */
export interface DesktopEvidenceItem {
  id: string;
  workspaceId: string;
  threadId: string;
  kind: "checkpoint" | "browser-proof";
  payload: JsonObject;
  createdAt: string;
  [extra: string]: unknown;
}

export interface DesktopEvidenceIngestResult {
  item: DesktopEvidenceItem;
  [extra: string]: unknown;
}

/** The `dirgha.audit-export.v1` bundle (`GET /api/v1/traces/export`). */
export interface AuditExportBundle {
  schema: "dirgha.audit-export.v1";
  workspaceId: string;
  bundleDigest: string;
  signatureStatus: "signed" | "unsigned-digest-only";
  generatedAt: string;
  filter: { from: string | null; to: string | null; source: string | null; limit: number };
  counts: { traces: number; valid: number; invalid: number; entries: number };
  truncated: boolean;
  traces: JsonObject[];
  [extra: string]: unknown;
}

export interface IngestDesktopEvidenceInput {
  workspaceId: string;
  threadId: string;
  kind: "checkpoint" | "browser-proof";
  payload: JsonObject;
}

export interface AuditExportQuery {
  workspaceId: string;
  from?: string;
  to?: string;
  source?: string;
  limit?: number;
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export class DirghaClient {
  /**
   * The raw `openapi-fetch` client, typed with the generated `paths`.
   * Use it for routes without a convenience facade:
   * `await client.api.GET("/api/v1/health", {})`.
   */
  readonly api: Client<DirghaApiPaths>;

  private readonly token: string | undefined;
  private readonly sessionCookie: string | undefined;
  private readonly csrfToken: string | undefined;
  private readonly extraHeaders: Record<string, string> | undefined;
  private readonly credentials: ClientOptions["credentials"];
  private readonly fetchImpl: NonNullable<ClientOptions["fetch"]>;

  constructor(options: DirghaClientOptions) {
    const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
    if (!baseUrl) throw new DirghaApiError(0, "invalid_options", "DirghaClient requires a non-empty baseUrl");
    this.token = options.auth?.token?.trim() || undefined;
    this.sessionCookie = options.auth?.sessionCookie?.trim() || undefined;
    this.csrfToken = options.auth?.csrfToken?.trim() || undefined;
    this.extraHeaders = options.headers;
    this.credentials = options.credentials;
    this.fetchImpl = options.fetch ?? ((request: Request) => globalThis.fetch(request));

    const send: ClientOptions["fetch"] = (request: Request) => this.send(request);
    this.api = createClient<DirghaApiPaths>({ baseUrl, fetch: send });
  }

  private async send(request: Request): Promise<Response> {
    const headers = new Headers(request.headers);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    if (this.sessionCookie) {
      const parts: string[] = [];
      const existing = headers.get("cookie");
      if (existing) parts.push(existing);
      parts.push(`dirgha_session=${encodeURIComponent(this.sessionCookie)}`);
      if (this.csrfToken) parts.push(`dirgha_csrf=${encodeURIComponent(this.csrfToken)}`);
      headers.set("cookie", parts.join("; "));
    }
    if (this.csrfToken && WRITE_METHODS.has(request.method.toUpperCase())) {
      headers.set("x-dirgha-csrf", this.csrfToken);
    }
    for (const [name, value] of Object.entries(this.extraHeaders ?? {})) {
      if (!headers.has(name)) headers.set(name, value);
    }
    const next = new Request(request, { headers, credentials: this.credentials });
    try {
      return await this.fetchImpl(next);
    } catch (cause) {
      throw networkError(cause);
    }
  }

  /**
   * Normalise one `openapi-fetch` outcome: success data, or a thrown
   * `DirghaApiError`. Transport failures arrive already mapped (`send`
   * rethrows `networkError`); unexpected throws are mapped here as a net.
   */
  private async settle<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
    let out: { data?: T; error?: unknown; response: Response };
    try {
      out = await pending;
    } catch (cause) {
      if (cause instanceof DirghaApiError) throw cause;
      throw networkError(cause);
    }
    if (out.response.ok) return (out.data ?? null) as T;
    throw toApiError(out.response.status, out.error, out.response.headers);
  }

  /** `GET /api/v1/health` — liveness/readiness probe. */
  async health(): Promise<JsonObject> {
    return this.settle<JsonObject>(this.api.GET("/api/v1/health", {}));
  }

  /**
   * `POST /api/v1/desktop/evidence/ingest` — store one opaque desktop
   * checkpoint or browser-proof payload (approver role or above).
   */
  async ingestDesktopEvidence(input: IngestDesktopEvidenceInput): Promise<DesktopEvidenceIngestResult> {
    return this.settle<DesktopEvidenceIngestResult>(
      // The server document declares no requestBody, so `body` is typed
      // `never` upstream — bodies are `Record<string, unknown>` at this one
      // boundary and narrowed to the server DTO above.
      this.api.POST("/api/v1/desktop/evidence/ingest", { body: { ...input } } as never),
    );
  }

  /**
   * `GET /api/v1/desktop/evidence` — list evidence for a workspace
   * (viewer role or above).
   */
  async listDesktopEvidence(query: {
    workspaceId: string;
    threadId?: string;
    kind?: "checkpoint" | "browser-proof";
    limit?: number;
  }): Promise<{ items: DesktopEvidenceItem[] }> {
    const wire: Record<string, string> = { workspaceId: query.workspaceId };
    if (query.threadId) wire.threadId = query.threadId;
    if (query.kind) wire.kind = query.kind;
    if (query.limit !== undefined) wire.limit = String(query.limit);
    return this.settle<{ items: DesktopEvidenceItem[] }>(
      // The server document declares no parameters, so `query` is typed
      // `never` upstream — query strings are `Record<string, string>` at
      // this boundary, exactly like request bodies.
      this.api.GET("/api/v1/desktop/evidence", { params: { query: wire } } as never),
    );
  }

  /**
   * `GET /api/v1/traces/export` — the signed audit bundle as JSON
   * (admin role or above). The NDJSON rendering (`format=ndjson`) is
   * stream-friendly text; call the raw `api.GET` for that.
   */
  async exportAuditBundle(query: AuditExportQuery): Promise<AuditExportBundle> {
    const wire: Record<string, string> = { workspaceId: query.workspaceId, format: "json" };
    if (query.from) wire.from = query.from;
    if (query.to) wire.to = query.to;
    if (query.source) wire.source = query.source;
    if (query.limit !== undefined) wire.limit = String(query.limit);
    return this.settle<AuditExportBundle>(
      this.api.GET("/api/v1/traces/export", { params: { query: wire } } as never),
    );
  }
}
