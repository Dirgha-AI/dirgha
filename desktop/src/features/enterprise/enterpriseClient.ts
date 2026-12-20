/**
 * The client interface the enterprise surfaces are driven by.
 *
 * Six read-only views sit on one injectable interface: Identity, Policy,
 * Members, Billing, Activity and Audit log. The desktop's real implementation
 * (`HttpEnterpriseClient`) reads the Dirgha control plane over HTTP; tests
 * inject a fixture implementation, and the views never know the difference.
 *
 * Honesty rule: every parser either returns exactly what the API sent, or
 * throws `EnterpriseError("invalid_response", …)`. No field is defaulted to a
 * plausible-looking value, so an offline or malformed answer can never turn
 * into a fabricated row.
 */

export type EnterpriseErrorKind =
  | "unreachable"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "http"
  | "invalid_response";

export class EnterpriseError extends Error {
  constructor(
    readonly kind: EnterpriseErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "EnterpriseError";
  }
}

// ---------------------------------------------------------------------------
// View snapshots (what the panels render)
// ---------------------------------------------------------------------------

export interface EnterpriseUser {
  id: string;
  email: string;
  name: string | null;
}

export interface EnterpriseWorkspace {
  id: string;
  name: string;
  role: string | null;
}

export interface IdentitySnapshot {
  user: EnterpriseUser;
  workspaces: EnterpriseWorkspace[];
  /** Sign-in providers this deployment offers (SSO status). */
  providers: { github: boolean; google: boolean; oidc: boolean; password: boolean };
  mfa: { enabled: boolean; recoveryCodesRemaining: number };
}

export interface PolicyRow {
  id: string;
  name: string;
  status: string;
  ruleCount: number;
  frameworks: string[];
  signedAt: string | null;
}

export interface PolicySnapshot {
  policies: PolicyRow[];
}

export interface MemberRow {
  userId: string;
  email: string;
  role: string;
  joinedAt: string;
}

export interface InviteRow {
  id: string;
  email: string;
  role: string;
  createdAt: string;
  expiresAt: string;
}

export interface MembersSnapshot {
  members: MemberRow[];
  /** Pending invites when the caller may read them; null when the role cannot. */
  invites: InviteRow[] | null;
  /** The workspace seat summary when the invites endpoint answered. */
  seats: { used: number; limit: number | null } | null;
}

export interface InvoiceRow {
  id: string;
  provider: string;
  kind: string;
  amountMinor: number;
  currency: string;
  status: string;
  createdAt: string;
}

export interface BillingSnapshot {
  plan: string;
  status: string;
  expiresAt: string | null;
  provider: string | null;
  hasPaidAccess: boolean;
  usage: { used: number; limit: number; remaining: number };
  invoices: InvoiceRow[];
}

export interface ActivityRow {
  id: string;
  title: string;
  outcome: string | null;
  createdBy: string;
  createdAt: string;
  traceId: string | null;
}

export interface ActivitySnapshot {
  events: ActivityRow[];
}

export interface AuditRow {
  id: string;
  source: string;
  traceId: string;
  entryCount: number;
  valid: boolean;
  verificationReason: string | null;
  chainHead: string;
  createdAt: string;
}

export interface AuditSnapshot {
  entries: AuditRow[];
  valid: number;
  invalid: number;
}

/**
 * The interface every enterprise view is rendered from. Implementations:
 * `HttpEnterpriseClient` (the control plane) and fixture clients in tests.
 */
export interface EnterpriseClient {
  identity(signal?: AbortSignal): Promise<IdentitySnapshot>;
  policies(workspaceId: string, signal?: AbortSignal): Promise<PolicySnapshot>;
  members(workspaceId: string, signal?: AbortSignal): Promise<MembersSnapshot>;
  billing(workspaceId: string, signal?: AbortSignal): Promise<BillingSnapshot>;
  activity(workspaceId: string, signal?: AbortSignal): Promise<ActivitySnapshot>;
  auditLog(workspaceId: string, signal?: AbortSignal): Promise<AuditSnapshot>;
}

// ---------------------------------------------------------------------------
// Parsing helpers: strict, and named after what failed
// ---------------------------------------------------------------------------

function invalid(what: string): EnterpriseError {
  return new EnterpriseError(
    "invalid_response",
    `The control plane answered, but ${what}. Nothing is shown rather than guessing.`,
  );
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(what);
  return value as Record<string, unknown>;
}

function asString(record: Record<string, unknown>, key: string, what: string): string {
  const value = record[key];
  if (typeof value !== "string") throw invalid(`${what} has no "${key}" text`);
  return value;
}

function asOptionalString(
  record: Record<string, unknown>,
  key: string,
  what: string,
): string | null {
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw invalid(`${what} has a "${key}" that is not text`);
  return value;
}

function asNumber(record: Record<string, unknown>, key: string, what: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalid(`${what} has no numeric "${key}"`);
  }
  return value;
}

function asBoolean(record: Record<string, unknown>, key: string, what: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") throw invalid(`${what} has no boolean "${key}"`);
  return value;
}

function asArray(record: Record<string, unknown>, key: string, what: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) throw invalid(`${what} has no "${key}" list`);
  return value;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

// ---------------------------------------------------------------------------
// HTTP implementation
// ---------------------------------------------------------------------------

export interface EnterpriseTarget {
  baseUrl: string;
  authMode: "token" | "session";
  token: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

type FetchLike = typeof fetch;

function errorKindForStatus(status: number): EnterpriseErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  return "http";
}

export class HttpEnterpriseClient implements EnterpriseClient {
  constructor(
    private readonly target: EnterpriseTarget,
    private readonly fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
  ) {}

  private url(path: string): string {
    return `${this.target.baseUrl}${path}`;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.target.authMode === "token" && this.target.token) {
      headers.authorization = `Bearer ${this.target.token}`;
    }
    return headers;
  }

  /** One GET, with the same unreachable/unauthorized vocabulary as the rest of the desktop. */
  private async get(path: string, signal?: AbortSignal): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    const abort = (): void => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.url(path), {
          method: "GET",
          headers: this.headers(),
          credentials: this.target.authMode === "session" ? "include" : "omit",
          signal: controller.signal,
          cache: "no-store",
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new EnterpriseError(
          "unreachable",
          controller.signal.aborted
            ? `No answer from ${this.url("")} within ${Math.round(DEFAULT_TIMEOUT_MS / 1000)}s.`
            : `${this.url("")} did not answer. The control plane is not running, or the address is wrong.`,
        );
      }

      const body = await response.text();
      let parsed: unknown = null;
      if (body) {
        try {
          parsed = JSON.parse(body) as unknown;
        } catch {
          throw new EnterpriseError(
            "invalid_response",
            `${this.url(path)} answered ${response.status} with something that is not JSON.`,
            response.status,
          );
        }
      }

      if (!response.ok) {
        const envelope =
          typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>).error
            : null;
        const message =
          typeof envelope === "object" && envelope !== null &&
          typeof (envelope as Record<string, unknown>).message === "string"
            ? String((envelope as Record<string, unknown>).message)
            : `${this.url(path)} answered ${response.status}.`;
        throw new EnterpriseError(errorKindForStatus(response.status), message, response.status);
      }

      return parsed;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }

  async identity(signal?: AbortSignal): Promise<IdentitySnapshot> {
    const [meRaw, providersRaw, mfaRaw] = await Promise.all([
      this.get("/api/v1/auth/me", signal),
      this.get("/api/v1/auth/providers", signal),
      this.get("/api/v1/auth/mfa/status", signal),
    ]);

    const me = asRecord(meRaw, "the session response is not an object");
    const user = asRecord(me.user, "the session response has no user");
    const providers = asRecord(providersRaw, "the provider response is not an object");
    const mfa = asRecord(mfaRaw, "the MFA response is not an object");

    return {
      user: {
        id: asString(user, "id", "the user"),
        email: asString(user, "email", "the user"),
        name: asOptionalString(user, "name", "the user"),
      },
      workspaces: asArray(me, "workspaces", "the session response").map((entry) => {
        const workspace = asRecord(entry, "a workspace is not an object");
        return {
          id: asString(workspace, "id", "a workspace"),
          name: asString(workspace, "name", "a workspace"),
          role: asOptionalString(workspace, "role", "a workspace"),
        };
      }),
      providers: {
        github: asBoolean(providers, "github", "the provider response"),
        google: asBoolean(providers, "google", "the provider response"),
        oidc: asBoolean(providers, "oidc", "the provider response"),
        password: asBoolean(providers, "password", "the provider response"),
      },
      mfa: {
        enabled: asBoolean(mfa, "enabled", "the MFA response"),
        recoveryCodesRemaining: asNumber(mfa, "recoveryCodesRemaining", "the MFA response"),
      },
    };
  }

  async policies(workspaceId: string, signal?: AbortSignal): Promise<PolicySnapshot> {
    const body = asRecord(
      await this.get(`/api/v1/policies?workspaceId=${encodeURIComponent(workspaceId)}`, signal),
      "the policy response is not an object",
    );
    return {
      policies: asArray(body, "policies", "the policy response").map((entry) => {
        const policy = asRecord(entry, "a policy is not an object");
        const manifest = typeof policy.manifest === "object" && policy.manifest !== null
          ? (policy.manifest as Record<string, unknown>)
          : {};
        const tools = typeof manifest.tools === "object" && manifest.tools !== null
          ? (manifest.tools as Record<string, unknown>)
          : {};
        return {
          id: asString(policy, "id", "a policy"),
          name: asString(policy, "name", "a policy"),
          status: asString(policy, "status", "a policy"),
          ruleCount: Object.keys(tools).length,
          frameworks: stringList(manifest.frameworks),
          signedAt: asOptionalString(policy, "signedAt", "a policy"),
        };
      }),
    };
  }

  async members(workspaceId: string, signal?: AbortSignal): Promise<MembersSnapshot> {
    const body = asRecord(
      await this.get(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`, signal),
      "the member response is not an object",
    );
    const members = asArray(body, "members", "the member response").map((entry) => {
      const member = asRecord(entry, "a member is not an object");
      return {
        userId: asString(member, "userId", "a member"),
        email: asString(member, "email", "a member"),
        role: asString(member, "role", "a member"),
        joinedAt: asString(member, "createdAt", "a member"),
      };
    });

    // Pending invites need an admin role. A viewer still sees the member
    // roster; the invite column says why it is empty instead of pretending.
    try {
      const invitesBody = asRecord(
        await this.get(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invites`, signal),
        "the invite response is not an object",
      );
      const seats = invitesBody.seats;
      return {
        members,
        invites: asArray(invitesBody, "invites", "the invite response").map((entry) => {
          const invite = asRecord(entry, "an invite is not an object");
          return {
            id: asString(invite, "id", "an invite"),
            email: asString(invite, "email", "an invite"),
            role: asString(invite, "role", "an invite"),
            createdAt: asString(invite, "createdAt", "an invite"),
            expiresAt: asString(invite, "expiresAt", "an invite"),
          };
        }),
        seats:
          typeof seats === "object" && seats !== null
            ? {
                used: asNumber(seats as Record<string, unknown>, "used", "the seat summary"),
                limit: (() => {
                  const value = (seats as Record<string, unknown>).limit;
                  return typeof value === "number" && Number.isFinite(value) ? value : null;
                })(),
              }
            : null,
      };
    } catch (error) {
      if (error instanceof EnterpriseError && error.kind === "forbidden") {
        return { members, invites: null, seats: null };
      }
      throw error;
    }
  }

  async billing(workspaceId: string, signal?: AbortSignal): Promise<BillingSnapshot> {
    const query = `workspaceId=${encodeURIComponent(workspaceId)}`;
    const [billingRaw, quotaRaw] = await Promise.all([
      this.get(`/api/v1/billing/status?${query}`, signal),
      this.get(`/api/v1/chat/quota?${query}`, signal),
    ]);
    const billing = asRecord(billingRaw, "the billing response is not an object");
    const quota = asRecord(quotaRaw, "the quota response is not an object");

    return {
      plan: asString(billing, "plan", "the billing response"),
      status: asString(billing, "status", "the billing response"),
      expiresAt: asOptionalString(billing, "expiresAt", "the billing response"),
      provider: asOptionalString(billing, "provider", "the billing response"),
      hasPaidAccess: asBoolean(billing, "hasPaidAccess", "the billing response"),
      usage: {
        used: asNumber(quota, "used", "the quota response"),
        limit: asNumber(quota, "limit", "the quota response"),
        remaining: asNumber(quota, "remaining", "the quota response"),
      },
      invoices: asArray(billing, "orders", "the billing response").map((entry) => {
        const order = asRecord(entry, "an invoice is not an object");
        return {
          id: asString(order, "id", "an invoice"),
          provider: asString(order, "provider", "an invoice"),
          kind: asString(order, "kind", "an invoice"),
          amountMinor: asNumber(order, "amountMinor", "an invoice"),
          currency: asString(order, "currency", "an invoice"),
          status: asString(order, "status", "an invoice"),
          createdAt: asString(order, "createdAt", "an invoice"),
        };
      }),
    };
  }

  async activity(workspaceId: string, signal?: AbortSignal): Promise<ActivitySnapshot> {
    const body = asRecord(
      await this.get(
        `/api/v1/runs?workspaceId=${encodeURIComponent(workspaceId)}&limit=25`,
        signal,
      ),
      "the activity response is not an object",
    );
    return {
      events: asArray(body, "runs", "the activity response").map((entry) => {
        const run = asRecord(entry, "an activity entry is not an object");
        const trace =
          typeof run.trace === "object" && run.trace !== null
            ? (run.trace as Record<string, unknown>)
            : null;
        return {
          id: asString(run, "id", "an activity entry"),
          title: asString(run, "title", "an activity entry"),
          outcome: asOptionalString(run, "outcome", "an activity entry"),
          createdBy: asString(run, "createdBy", "an activity entry"),
          createdAt: asString(run, "createdAt", "an activity entry"),
          traceId: trace ? asOptionalString(trace, "traceId", "an activity trace") : null,
        };
      }),
    };
  }

  async auditLog(workspaceId: string, signal?: AbortSignal): Promise<AuditSnapshot> {
    const body = asRecord(
      await this.get(`/api/v1/traces?workspaceId=${encodeURIComponent(workspaceId)}`, signal),
      "the audit response is not an object",
    );
    const entries = asArray(body, "traces", "the audit response").map((entry) => {
      const trace = asRecord(entry, "an audit entry is not an object");
      return {
        id: asString(trace, "id", "an audit entry"),
        source: asString(trace, "source", "an audit entry"),
        traceId: asString(trace, "traceId", "an audit entry"),
        entryCount: asNumber(trace, "entryCount", "an audit entry"),
        valid: asBoolean(trace, "valid", "an audit entry"),
        verificationReason: asOptionalString(trace, "verificationReason", "an audit entry"),
        chainHead: asString(trace, "chainHead", "an audit entry"),
        createdAt: asString(trace, "createdAt", "an audit entry"),
      };
    });
    const counts = asRecord(body.counts, "the audit response has no counts");
    const valid = asNumber(counts, "valid", "the audit counts");
    const invalidCount = asNumber(counts, "invalid", "the audit counts");
    return { entries, valid, invalid: invalidCount };
  }
}
