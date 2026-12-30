/**
 * Runtime configuration. Every value comes from the environment with a safe
 * local default; nothing secret has a default.
 */

import { loadOidcConfig, type OidcConfig } from "./auth/oidc-config.ts";
import { loadSamlConfig, type SamlConfig } from "./auth/saml-config.ts";
import { RETENTION_MAX_DAYS } from "./pilot/retention.ts";
import {
  DEFAULT_ACCESS_RETENTION_DAYS,
  DEFAULT_APPROVAL_RETENTION_GRACE_SECONDS,
  DEFAULT_AUDIT_EXPORT_RETENTION_DAYS,
  DEFAULT_BILLING_WEBHOOK_RETENTION_DAYS,
  DEFAULT_CONTACT_SUBMISSION_RETENTION_DAYS,
  DEFAULT_COST_LEDGER_RETENTION_DAYS,
  DEFAULT_EPHEMERAL_GRACE_SECONDS,
  DEFAULT_EVENT_RETENTION_DAYS,
  DEFAULT_RETENTION_BATCH_LIMIT,
  DEFAULT_RETENTION_INTERVAL_MS,
  DEFAULT_TERMINAL_RECORD_RETENTION_DAYS,
  RETENTION_MAX_DAYS as APP_RETENTION_MAX_DAYS,
  type RetentionConfig,
} from "./retention/config.ts";
import { loadKmsConfig, type KmsConfig } from "./kms/config.ts";
import { loadSiemConfig, type SiemRuntimeConfig } from "./siem/config.ts";
import type { BillingProviderId } from "./types.ts";

export type OAuthProviderId = "github" | "google";

export interface OAuthProviderConfig {
  /** `null` when either half of the credential pair is absent — the provider is then disabled. */
  clientId: string | null;
  clientSecret: string | null;
  authorizeUrl: string;
  tokenUrl: string;
  /** Root of the provider's REST/OpenID endpoints (user, emails, userinfo). */
  apiBase: string;
}

export interface OAuthConfig {
  /** Explicit public origin for callback URLs; `null` means "use the request origin". */
  redirectBase: string | null;
  /** Where a successful callback sends the browser when the attempt names no path. */
  successPath: string | null;
  stateTtlSeconds: number;
  github: OAuthProviderConfig;
  google: OAuthProviderConfig;
}

export interface ResendConfig {
  apiKey: string | null;
  apiBase: string;
  from: string;
  /**
   * Owner notification destination(s) for lead capture, comma-separated.
   * `null` disables the notification; the requester confirmation is unaffected.
   */
  notifyTo: string | null;
}

export interface LeadsConfig {
  /** Public web origin used to build confirm/manage/unsubscribe links. */
  webBaseUrl: string;
}

export interface ContactConfig {
  /**
   * Webhook that receives contact submissions. `null` disables delivery; the
   * submission is still stored so an operator can deliver it later.
   */
  webhookUrl: string | null;
  /** Optional HMAC-SHA256 key used to sign the exact body; never sent in it. */
  webhookSecret: string | null;
  timeoutMs: number;
}

export interface LocalModelTarget {
  /** `ollama`, `llama-server` or `vllm`. */
  id: string;
  baseUrl: string;
}

export interface LocalModelConfig {
  targets: LocalModelTarget[];
  timeoutMs: number;
}

export interface MockBillingConfig {
  /** Explicit opt-in. Missing or false keeps every mock route unavailable. */
  enabled: boolean;
  /** HMAC-SHA256 secret for `/api/v1/billing/webhooks/mock`; never defaults. */
  webhookSecret: string | null;
  /** Origin used to build synthetic checkout URLs; never defaults for mock. */
  publicUrl: string | null;
}

export interface BillingConfig {
  /** Provider API credentials. `null` disables the corresponding checkout. */
  stripeSecretKey: string | null;
  stripeWebhookSecret: string | null;
  razorpayKeyId: string | null;
  razorpayKeySecret: string | null;
  razorpayWebhookSecret: string | null;
  /**
   * Network-free billing rail for local end-to-end proofs. Optional so existing
   * hand-built configs stay valid; `undefined` means disabled.
   */
  mock?: MockBillingConfig;
  /**
   * The Razorpay plan that backs the paid workspace tier. Only the id lives
   * here: the amount and interval stay on the provider-side plan object so this
   * code can never drift from the real price. Optional so a deployment that has
   * no hosted subscription rail is still a valid config.
   */
  razorpayPlanTeamMonthly?: string | null;
  /**
   * Periodic Razorpay subscription reconciliation (T-309). Off unless
   * explicitly enabled: with no scheduler running, an unattended deployment
   * still has webhooks, it just cannot claim drift is being repaired. Optional
   * so hand-built configs stay valid; `undefined` means off.
   */
  reconciliationEnabled?: boolean;
  /** Interval between reconciliation runs in milliseconds; defaults to 24h when enabled. */
  reconciliationIntervalMs?: number;
  /** Public origin used for checkout return URLs. */
  publicUrl: string;
}

export interface McpAllowedServer {
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
}

/**
 * Pilot OS. The pipeline belongs to exactly one workspace; with no workspace id
 * configured the module fails closed (503) instead of guessing a tenant.
 */
export interface PilotConfig {
  workspaceId: string | null;
  /** Intake submissions allowed per client address per ten minutes. */
  intakeLimitPerWindow: number;
  /** Intake submissions allowed per contact email per ten minutes. */
  intakeEmailLimitPerWindow: number;
  /**
   * Days after a pilot's last stage change before a `closed` request is
   * eligible for retention. Documented, never applied silently: an admin
   * previews the count and then purges under an explicit cutoff.
   */
  retentionDays: number;
  /**
   * Where one JSON line per lifecycle transition is written: `stderr` (the
   * default), `off`, or a file path. Optional so a test that does not exercise
   * logging silently keeps the sink closed.
   */
  eventSink?: string;
}

export interface AppConfig {
  host: string;
  port: number;
  dbPath: string;
  /** Opt-in Postgres DSN from DIRGHA_DATABASE_URL; null keeps the default SQLite store. */
  databaseUrl?: string | null;
  /** 32-byte AES-256-GCM key material, hex or base64. Required to sign policies. */
  masterKey: string | null;
  /**
   * Where the in-memory master key came from, set by `withResolvedMasterKey`:
   * `"kms"` when unwrapped through the KMS, `"env"` when read from the
   * environment. Undefined on hand-built configs that never resolved one.
   */
  masterKeySource?: "env" | "kms" | null;
  corsOrigin: string;
  sessionTtlHours: number;
  approvalTtlSeconds: number;
  secureCookies: boolean;
  /** Community seat override for unbilled self-hosted deployments; null keeps SaaS limits. */
  selfHostedSeatLimit: number | null;
  /** A built `dirgha-web/dist`. When unset the API serves no files, exactly as before. */
  staticDir: string | null;
  oauth: OAuthConfig;
  /** Enterprise SSO by generic OIDC. Disabled unless issuer, client id and secret all exist. */
  oidc: OidcConfig;
  /** Enterprise SSO by SAML 2.0. Disabled unless entity id, ACS URL and IdP metadata all exist. */
  saml: SamlConfig;
  resend: ResendConfig;
  leads: LeadsConfig;
  contact: ContactConfig;
  localModels: LocalModelConfig;
  billing: BillingConfig;
  mcp: { allowedServers: McpAllowedServer[] };
  acp: AcpConfig;
  pilot: PilotConfig;
  /**
   * Automatic retention for expired approvals and rotated audit exports.
   * Optional so hand-built configs keep the documented conservative defaults.
   */
  retention?: RetentionConfig;
  /**
   * Rate-limit persistence. `persist: false` keeps counters in-process only;
   * the in-memory limit is always armed.
   */
  rateLimit?: { persist: boolean };
  /**
   * Path to the stack lockfile (`dirgha.stack-lock/1`) the stack-health
   * projection reads. `null` (the default) means no lock is configured and
   * `GET /api/v1/stack/health` reports explicit unknowns instead of inventing
   * module state. Optional so hand-built configs stay valid.
   */
  stackLockPath?: string | null;
  /**
   * Persistent failed-login lockout. Defaults are conservative and always on;
   * `enabled: false` is an explicit operator choice, never an implicit one.
   */
  loginLockout?: LoginLockoutConfig;
  /**
   * High-risk approval step-up. When enabled, approving a record whose
   * `riskLevel` or `kind` matches requires a recent session re-authentication.
   */
  approvalStepUp?: ApprovalStepUpConfig;
  /**
   * WebAuthn (passkey) step-up, off by default. When enabled, a `webauthn`
   * step-up proof is verified by the in-tree assertion verifier and the
   * registration/assertion routes answer; the relying party id and at least
   * one accepted origin are then required or those routes refuse with 503.
   */
  webauthnStepUp?: WebAuthnStepUpConfig;
  /**
   * Approver ring for quorum votes: registered approver id -> Ed25519 public
   * key. When non-empty every approve vote on an m-of-n approval must carry an
   * S2 ticket signed by the voting approver's registered key. Empty keeps the
   * historic server-signed vote path (`DIRGHA_APPROVAL_APPROVER_RING` unset).
   */
  approvalApproverRing?: ApprovalApproverKey[];
  /**
   * KMS/HSM envelope-key custody. When set, the master key is unwrapped from
   * `wrappedMasterKey` through the KMS at startup; off when undefined.
   */
  kms?: KmsConfig;
  /** SIEM exporter runtime knobs (scheduler period, batch size, retries, destination allowlist). */
  siem?: SiemRuntimeConfig;
}

/** One registered approver key; the same shape the local store accepts. */
export interface ApprovalApproverKey {
  approverId: string;
  publicKeyPem: string;
}

export interface LoginLockoutConfig {
  enabled: boolean;
  /** Failures per normalized email inside `windowMs` before that email is locked. */
  emailLimit: number;
  /** Failures per client IP inside `windowMs` before that IP is locked. */
  ipLimit: number;
  windowMs: number;
  lockoutMs: number;
}

export interface ApprovalStepUpConfig {
  enabled: boolean;
  /** How long a re-authentication stays fresh. */
  ttlSeconds: number;
  /** Risk levels that force step-up on an approve decision. */
  riskLevels: string[];
  /** Approval kinds that force step-up on an approve decision. */
  kinds: string[];
}

export interface WebAuthnStepUpConfig {
  /** `DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1`. Off unless an operator says otherwise. */
  enabled: boolean;
  /** Relying party id: the registrable domain the credential is bound to. */
  rpId: string | null;
  /** Human-readable relying party name shown by the authenticator. */
  rpName: string;
  /** Exact origins accepted in `clientDataJSON.origin`. */
  origins: string[];
  /** Lifetime of one registration or assertion challenge. */
  challengeTtlSeconds: number;
  /**
   * Require the authenticator's user-verification flag (biometric or PIN), not
   * just user presence. Default on, because a step-up for a high-risk approval
   * should prove a person verified themselves, not merely that someone tapped
   * a key. `DIRGHA_WEBAUTHN_REQUIRE_USER_VERIFICATION=0` relaxes it.
   */
  requireUserVerification: boolean;
}

export const DEFAULT_LOGIN_LOCKOUT: LoginLockoutConfig = {
  enabled: true,
  emailLimit: 5,
  ipLimit: 20,
  windowMs: 15 * 60_000,
  lockoutMs: 15 * 60_000,
};

export const DEFAULT_APPROVAL_STEP_UP: ApprovalStepUpConfig = {
  enabled: true,
  ttlSeconds: 300,
  riskLevels: ["high", "critical"],
  kinds: [],
};

export const DEFAULT_WEBAUTHN_STEP_UP: WebAuthnStepUpConfig = {
  enabled: false,
  rpId: null,
  rpName: "Dirgha",
  origins: [],
  challengeTtlSeconds: 120,
  requireUserVerification: true,
};

/**
 * The ACP agent host. Only the operator-configured command, arguments and
 * environment are inherited by sessions; `cliRoot` locates the policy engine.
 */
export interface AcpConfig {
  agentCommand: string | null;
  agentArgs: string[];
  agentEnv: Record<string, string>;
  /** Default working directory for a session that names none. */
  defaultCwd: string | null;
  allowCustomCwd: boolean;
  cliRoot: string | null;
  sessionTtlMs: number;
  maxSessions: number;
  requestTimeoutMs: number;
}

function intFromEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

/**
 * Parse a retention knob. Unlike `intFromEnv`, a malformed or out-of-range
 * value throws: retention configuration fails closed at startup instead of
 * silently becoming a different policy. An absent/empty value keeps the
 * documented default.
 */
function strictIntFromEnv(
  name: string,
  value: string | undefined,
  fallback: number,
  bounds: { min?: number; max?: number } = {},
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${name} must be an integer, got ${JSON.stringify(value)}`);
  }
  if (bounds.min !== undefined && parsed < bounds.min) {
    throw new Error(`${name} must be >= ${bounds.min}, got ${parsed}`);
  }
  if (bounds.max !== undefined && parsed > bounds.max) {
    throw new Error(`${name} must be <= ${bounds.max}, got ${parsed}`);
  }
  return parsed;
}

function listFromEnv(value: string | undefined): string[] | null {
  if (!value) return null;
  const items = value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : null;
}

/**
 * Accepted WebAuthn origins: `http(s)://host[:port]` exactly as the browser
 * serialises it. Anything else is dropped rather than coerced, and an empty
 * list makes the routes refuse with 503 instead of accepting an assertion for
 * an origin nobody chose. Case is preserved; a trailing slash is stripped.
 */
function originListFromEnv(value: string | undefined): string[] {
  if (!value) return [];
  const origins: string[] = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim().replace(/\/+$/, "");
    if (/^https?:\/\/[^\s/?#]+$/.test(trimmed) && !origins.includes(trimmed)) origins.push(trimmed);
  }
  return origins;
}

function strFromEnv(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** `null` unless both halves of a client credential pair are present. */
function credentialPair(id: string | undefined, secret: string | undefined): {
  clientId: string | null;
  clientSecret: string | null;
} {
  const clientId = strFromEnv(id);
  const clientSecret = strFromEnv(secret);
  return clientId && clientSecret ? { clientId, clientSecret } : { clientId: null, clientSecret: null };
}

function localModelTargets(env: NodeJS.ProcessEnv): LocalModelTarget[] {
  const targets: LocalModelTarget[] = [
    { id: "ollama", baseUrl: strFromEnv(env.OLLAMA_BASE_URL) ?? "http://127.0.0.1:11434" },
  ];
  const llama = strFromEnv(env.LLAMA_SERVER_BASE_URLS);
  for (const url of llama ? llama.split(",") : ["http://127.0.0.1:8080", "http://127.0.0.1:8081"]) {
    const trimmed = url.trim().replace(/\/+$/, "");
    if (trimmed) targets.push({ id: "llama-server", baseUrl: trimmed });
  }
  targets.push({ id: "vllm", baseUrl: strFromEnv(env.VLLM_BASE_URL) ?? "http://127.0.0.1:8000" });
  return targets;
}

function stringRecordFromEnv(value: string | undefined): Record<string, string> {
  if (!value?.trim()) return {};
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object for child-process environment configuration");
  }
  const entries = Object.entries(parsed);
  if (entries.some(([key, item]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof item !== "string")) {
    throw new Error("Child-process environment configuration must contain string values and valid names");
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function allowedMcpServers(value: string | undefined): McpAllowedServer[] {
  if (!value?.trim()) return [];
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error("DIRGHA_MCP_ALLOWED_SERVERS must be a JSON array");
  return parsed.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error("Each allowed MCP server must be an object");
    }
    const record = item as Record<string, unknown>;
    if (
      typeof record.name !== "string" || !/^[a-z0-9-]{1,40}$/.test(record.name) ||
      typeof record.command !== "string" || !record.command.trim() ||
      !Array.isArray(record.args) || !record.args.every((arg) => typeof arg === "string") ||
      !Array.isArray(record.envKeys) || !record.envKeys.every((key) => typeof key === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    ) {
      throw new Error("Invalid allowed MCP server definition");
    }
    return {
      name: record.name,
      command: record.command,
      args: record.args as string[],
      envKeys: record.envKeys as string[],
    };
  });
}

/**
 * Parse the approver ring from one JSON env value: an array of
 * `{ approverId, publicKeyPem }`. Malformed configuration throws at boot
 * (fail closed) instead of silently disabling ticket verification; duplicate
 * approver ids are refused because they would make the key binding ambiguous.
 */
function approvalApproverRing(value: string | undefined): ApprovalApproverKey[] {
  if (!value?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("DIRGHA_APPROVAL_APPROVER_RING must be valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("DIRGHA_APPROVAL_APPROVER_RING must be a JSON array of { approverId, publicKeyPem }");
  }
  const seen = new Set<string>();
  return parsed.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error("Each approver ring entry must be an object");
    }
    const record = item as Record<string, unknown>;
    const approverId = typeof record.approverId === "string" ? record.approverId.trim() : "";
    const publicKeyPem = typeof record.publicKeyPem === "string" ? record.publicKeyPem : "";
    if (!approverId || !publicKeyPem.trim()) {
      throw new Error("Each approver ring entry needs non-empty approverId and publicKeyPem");
    }
    if (seen.has(approverId)) {
      throw new Error(`Duplicate approverId in DIRGHA_APPROVAL_APPROVER_RING: ${approverId}`);
    }
    seen.add(approverId);
    return { approverId, publicKeyPem };
  });
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const corsOrigin = env.CORS_ORIGIN?.trim() || "http://localhost:5173";
  const databaseUrl = env.DIRGHA_DATABASE_URL?.trim() || null;
  if (databaseUrl && !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
    throw new Error(
      "DIRGHA_DATABASE_URL must be a postgres:// or postgresql:// connection string (unset it to use SQLite)",
    );
  }
  const github = credentialPair(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET);
  const google = credentialPair(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: intFromEnv(env.PORT, 4100),
    dbPath: env.DIRGHA_DB_PATH?.trim() || "data/control-plane.sqlite",
    databaseUrl,
    masterKey: env.DIRGHA_MASTER_KEY?.trim() || null,
    corsOrigin,
    sessionTtlHours: intFromEnv(env.DIRGHA_SESSION_TTL_HOURS, 24 * 7),
    approvalTtlSeconds: intFromEnv(env.DIRGHA_APPROVAL_TTL_SECONDS, 45),
    secureCookies: env.DIRGHA_SECURE_COOKIES === "1",
    selfHostedSeatLimit: env.DIRGHA_SELF_HOSTED_SEAT_LIMIT?.trim()
      ? intFromEnv(env.DIRGHA_SELF_HOSTED_SEAT_LIMIT, 5)
      : null,
    staticDir: strFromEnv(env.STATIC_DIR),
    oidc: loadOidcConfig(env),
    saml: loadSamlConfig(env),
    oauth: {
      redirectBase: strFromEnv(env.OAUTH_REDIRECT_BASE)?.replace(/\/+$/, "") ?? null,
      successPath: strFromEnv(env.OAUTH_SUCCESS_PATH),
      stateTtlSeconds: intFromEnv(env.OAUTH_STATE_TTL_SECONDS, 600),
      github: {
        ...github,
        authorizeUrl:
          strFromEnv(env.GITHUB_OAUTH_AUTHORIZE_URL) ?? "https://github.com/login/oauth/authorize",
        tokenUrl: strFromEnv(env.GITHUB_OAUTH_TOKEN_URL) ?? "https://github.com/login/oauth/access_token",
        apiBase: (strFromEnv(env.GITHUB_API_BASE) ?? "https://api.github.com").replace(/\/+$/, ""),
      },
      google: {
        ...google,
        authorizeUrl:
          strFromEnv(env.GOOGLE_OAUTH_AUTHORIZE_URL) ?? "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: strFromEnv(env.GOOGLE_OAUTH_TOKEN_URL) ?? "https://oauth2.googleapis.com/token",
        apiBase: (strFromEnv(env.GOOGLE_API_BASE) ?? "https://openidconnect.googleapis.com").replace(
          /\/+$/,
          "",
        ),
      },
    },
    resend: {
      apiKey: strFromEnv(env.RESEND_API_KEY),
      apiBase: (strFromEnv(env.RESEND_API_BASE) ?? "https://api.resend.com").replace(/\/+$/, ""),
      from: strFromEnv(env.RESEND_FROM) ?? "Dirgha <hello@dirgha.ai>",
      notifyTo: strFromEnv(env.LEADS_NOTIFY_TO),
    },
    leads: {
      webBaseUrl: (strFromEnv(env.DIRGHA_WEB_BASE_URL) ?? "https://dirgha.ai").replace(/\/+$/, ""),
    },
    contact: {
      webhookUrl: strFromEnv(env.CONTACT_WEBHOOK_URL),
      webhookSecret: strFromEnv(env.CONTACT_WEBHOOK_SECRET),
      timeoutMs: intFromEnv(env.CONTACT_WEBHOOK_TIMEOUT_MS, 8_000),
    },
    localModels: {
      targets: localModelTargets(env),
      timeoutMs: intFromEnv(env.LOCAL_MODEL_PROBE_TIMEOUT_MS, 250),
    },
    billing: {
      stripeSecretKey: strFromEnv(env.STRIPE_SECRET_KEY),
      stripeWebhookSecret: strFromEnv(env.STRIPE_WEBHOOK_SECRET),
      razorpayKeyId: strFromEnv(env.RAZORPAY_KEY_ID),
      razorpayKeySecret: strFromEnv(env.RAZORPAY_KEY_SECRET),
      razorpayWebhookSecret: strFromEnv(env.RAZORPAY_WEBHOOK_SECRET),
      razorpayPlanTeamMonthly: strFromEnv(env.RAZORPAY_PLAN_TEAM_MONTHLY),
      mock: {
        enabled: env.DIRGHA_BILLING_MOCK === "1",
        webhookSecret: strFromEnv(env.DIRGHA_BILLING_MOCK_WEBHOOK_SECRET),
        publicUrl: strFromEnv(env.DIRGHA_BILLING_MOCK_PUBLIC_URL)?.replace(/\/+$/, "") ?? null,
      },
      reconciliationEnabled: env.DIRGHA_BILLING_RECONCILIATION_ENABLED === "1",
      reconciliationIntervalMs: intFromEnv(env.DIRGHA_BILLING_RECONCILIATION_INTERVAL_MS, 86_400_000),
      publicUrl: (strFromEnv(env.BILLING_PUBLIC_URL) ?? "https://dirgha.ai").replace(/\/+$/, ""),
    },
    mcp: { allowedServers: allowedMcpServers(env.DIRGHA_MCP_ALLOWED_SERVERS) },
    retention: {
      // Every retention window is parsed strictly. A malformed value is a
      // named startup refusal (EXIT_CONFIG), never a silent fall back to a
      // default that keeps rows forever or, worse, deletes too early.
      approvalGraceSeconds: strictIntFromEnv(
        "DIRGHA_APPROVAL_RETENTION_GRACE_SECONDS",
        env.DIRGHA_APPROVAL_RETENTION_GRACE_SECONDS,
        DEFAULT_APPROVAL_RETENTION_GRACE_SECONDS,
        { min: 0, max: APP_RETENTION_MAX_DAYS * 86_400 },
      ),
      auditExportRetentionDays: strictIntFromEnv(
        "DIRGHA_AUDIT_EXPORT_RETENTION_DAYS",
        env.DIRGHA_AUDIT_EXPORT_RETENTION_DAYS,
        DEFAULT_AUDIT_EXPORT_RETENTION_DAYS,
        { min: 0, max: APP_RETENTION_MAX_DAYS },
      ),
      ephemeralGraceSeconds: strictIntFromEnv(
        "DIRGHA_RETENTION_EPHEMERAL_GRACE_SECONDS",
        env.DIRGHA_RETENTION_EPHEMERAL_GRACE_SECONDS,
        DEFAULT_EPHEMERAL_GRACE_SECONDS,
        { min: 0, max: APP_RETENTION_MAX_DAYS * 86_400 },
      ),
      terminalRecordRetentionDays: strictIntFromEnv(
        "DIRGHA_RETENTION_TERMINAL_RECORD_DAYS",
        env.DIRGHA_RETENTION_TERMINAL_RECORD_DAYS,
        DEFAULT_TERMINAL_RECORD_RETENTION_DAYS,
        { min: 0, max: APP_RETENTION_MAX_DAYS },
      ),
      accessRetentionDays: strictIntFromEnv(
        "DIRGHA_RETENTION_ACCESS_DAYS",
        env.DIRGHA_RETENTION_ACCESS_DAYS,
        DEFAULT_ACCESS_RETENTION_DAYS,
        { min: 0, max: APP_RETENTION_MAX_DAYS },
      ),
      contactSubmissionRetentionDays: strictIntFromEnv(
        "DIRGHA_RETENTION_CONTACT_DAYS",
        env.DIRGHA_RETENTION_CONTACT_DAYS,
        DEFAULT_CONTACT_SUBMISSION_RETENTION_DAYS,
        { min: 0, max: APP_RETENTION_MAX_DAYS },
      ),
      billingWebhookRetentionDays: strictIntFromEnv(
        "DIRGHA_RETENTION_BILLING_WEBHOOK_DAYS",
        env.DIRGHA_RETENTION_BILLING_WEBHOOK_DAYS,
        DEFAULT_BILLING_WEBHOOK_RETENTION_DAYS,
        { min: 0, max: APP_RETENTION_MAX_DAYS },
      ),
      costLedgerRetentionDays: strictIntFromEnv(
        "DIRGHA_RETENTION_COST_LEDGER_DAYS",
        env.DIRGHA_RETENTION_COST_LEDGER_DAYS,
        DEFAULT_COST_LEDGER_RETENTION_DAYS,
        { min: 0, max: APP_RETENTION_MAX_DAYS },
      ),
      eventRetentionDays: strictIntFromEnv(
        "DIRGHA_RETENTION_EVENT_DAYS",
        env.DIRGHA_RETENTION_EVENT_DAYS,
        DEFAULT_EVENT_RETENTION_DAYS,
        { min: 0, max: APP_RETENTION_MAX_DAYS },
      ),
      batchLimit: strictIntFromEnv(
        "DIRGHA_RETENTION_BATCH_LIMIT",
        env.DIRGHA_RETENTION_BATCH_LIMIT,
        DEFAULT_RETENTION_BATCH_LIMIT,
        { min: 1, max: 5_000 },
      ),
      // `0` is the documented off switch and must survive parsing.
      intervalMs: strictIntFromEnv(
        "DIRGHA_RETENTION_INTERVAL_MS",
        env.DIRGHA_RETENTION_INTERVAL_MS,
        DEFAULT_RETENTION_INTERVAL_MS,
        { min: 0 },
      ),
    },
    rateLimit: { persist: env.DIRGHA_RATE_LIMIT_PERSIST !== "0" },
    loginLockout: {
      enabled: env.DIRGHA_AUTH_LOCKOUT_ENABLED !== "0",
      emailLimit: Math.max(1, intFromEnv(env.DIRGHA_AUTH_LOCKOUT_EMAIL_LIMIT, DEFAULT_LOGIN_LOCKOUT.emailLimit)),
      ipLimit: Math.max(1, intFromEnv(env.DIRGHA_AUTH_LOCKOUT_IP_LIMIT, DEFAULT_LOGIN_LOCKOUT.ipLimit)),
      windowMs:
        Math.max(1, intFromEnv(env.DIRGHA_AUTH_LOCKOUT_WINDOW_SECONDS, 900)) * 1000,
      lockoutMs:
        Math.max(1, intFromEnv(env.DIRGHA_AUTH_LOCKOUT_LOCKOUT_SECONDS, 900)) * 1000,
    },
    approvalStepUp: {
      enabled: env.DIRGHA_APPROVAL_STEP_UP_ENABLED !== "0",
      ttlSeconds: Math.max(1, intFromEnv(env.DIRGHA_APPROVAL_STEP_UP_TTL_SECONDS, DEFAULT_APPROVAL_STEP_UP.ttlSeconds)),
      riskLevels: listFromEnv(env.DIRGHA_APPROVAL_STEP_UP_RISK_LEVELS) ?? DEFAULT_APPROVAL_STEP_UP.riskLevels,
      kinds: listFromEnv(env.DIRGHA_APPROVAL_STEP_UP_KINDS) ?? DEFAULT_APPROVAL_STEP_UP.kinds,
    },
    webauthnStepUp: {
      enabled: env.DIRGHA_WEBAUTHN_STEP_UP_ENABLED === "1",
      rpId: strFromEnv(env.DIRGHA_WEBAUTHN_RP_ID),
      rpName: strFromEnv(env.DIRGHA_WEBAUTHN_RP_NAME) ?? DEFAULT_WEBAUTHN_STEP_UP.rpName,
      origins: originListFromEnv(env.DIRGHA_WEBAUTHN_ORIGINS),
      challengeTtlSeconds: Math.max(
        1,
        intFromEnv(env.DIRGHA_WEBAUTHN_CHALLENGE_TTL_SECONDS, DEFAULT_WEBAUTHN_STEP_UP.challengeTtlSeconds),
      ),
      requireUserVerification: env.DIRGHA_WEBAUTHN_REQUIRE_USER_VERIFICATION !== "0",
    },
    approvalApproverRing: approvalApproverRing(env.DIRGHA_APPROVAL_APPROVER_RING),
    kms: loadKmsConfig(env),
    siem: loadSiemConfig(env),
    pilot: {
      workspaceId: strFromEnv(env.DIRGHA_PILOT_WORKSPACE_ID),
      intakeLimitPerWindow: intFromEnv(env.DIRGHA_PILOT_INTAKE_LIMIT, 5),
      intakeEmailLimitPerWindow: intFromEnv(env.DIRGHA_PILOT_INTAKE_EMAIL_LIMIT, 3),
      retentionDays: Math.min(intFromEnv(env.DIRGHA_PILOT_RETENTION_DAYS, 365), RETENTION_MAX_DAYS),
      eventSink: strFromEnv(env.DIRGHA_PILOT_EVENT_SINK) ?? "stderr",
    },
    acp: {
      agentCommand: strFromEnv(env.DIRGHA_ACP_AGENT_COMMAND),
      agentArgs: (strFromEnv(env.DIRGHA_ACP_AGENT_ARGS) ?? "")
        .split(/\s+/)
        .filter((part) => part.length > 0),
      agentEnv: stringRecordFromEnv(env.DIRGHA_ACP_AGENT_ENV),
      defaultCwd: strFromEnv(env.DIRGHA_ACP_DEFAULT_CWD),
      allowCustomCwd: env.DIRGHA_ACP_ALLOW_CUSTOM_CWD === "1",
      cliRoot: strFromEnv(env.DIRGHA_CLI_ROOT),
      sessionTtlMs: intFromEnv(env.DIRGHA_ACP_SESSION_TTL_MS, 30 * 60_000),
      maxSessions: intFromEnv(env.DIRGHA_ACP_MAX_SESSIONS, 8),
      requestTimeoutMs: intFromEnv(env.DIRGHA_ACP_REQUEST_TIMEOUT_MS, 30_000),
    },
    stackLockPath: strFromEnv(env.DIRGHA_STACK_LOCK_PATH),
  };
}

/**
 * Mock is a server-selected local rail, never a request-selected production
 * override. It is usable only when fully configured and no real checkout rail
 * is configured on the same deployment.
 */
export function billingMockEnabled(config: AppConfig): boolean {
  const billing = config.billing;
  const mock = billing.mock;
  if (
    mock?.enabled !== true ||
    typeof mock.webhookSecret !== "string" ||
    mock.webhookSecret.trim().length === 0 ||
    typeof mock.publicUrl !== "string" ||
    mock.publicUrl.trim().length === 0
  ) {
    return false;
  }
  return (
    billing.stripeSecretKey === null &&
    billing.razorpayKeyId === null &&
    billing.razorpayKeySecret === null
  );
}

/** A provider is offered only when its API credentials (or explicit mock config) are present. */
export function billingCheckoutEnabled(config: AppConfig, provider: BillingProviderId): boolean {
  const billing = config.billing;
  if (provider === "mock") return billingMockEnabled(config);
  return provider === "stripe"
    ? billing.stripeSecretKey !== null
    : billing.razorpayKeyId !== null && billing.razorpayKeySecret !== null;
}

/** A provider's webhook endpoint is usable only with its signing secret. */
export function billingWebhookEnabled(config: AppConfig, provider: BillingProviderId): boolean {
  const billing = config.billing;
  if (provider === "mock") return billingMockEnabled(config);
  return provider === "stripe" ? billing.stripeWebhookSecret !== null : billing.razorpayWebhookSecret !== null;
}

/**
 * Hosted subscriptions additionally need the provider-side plan id. Without it
 * there is nothing to subscribe to, and guessing an amount here is exactly the
 * hard-coded price this design forbids.
 */
export function billingSubscriptionEnabled(
  config: AppConfig,
  provider: "razorpay" | "mock" = "razorpay",
): boolean {
  if (provider === "mock") return billingMockEnabled(config);
  const planId = config.billing.razorpayPlanTeamMonthly;
  return (
    billingCheckoutEnabled(config, "razorpay") &&
    typeof planId === "string" &&
    planId.trim().length > 0
  );
}

export function oauthProvider(config: AppConfig, id: OAuthProviderId): OAuthProviderConfig {
  return id === "github" ? config.oauth.github : config.oauth.google;
}

/** A provider is usable only when its credentials are configured. */
export function oauthEnabled(config: AppConfig, id: OAuthProviderId): boolean {
  const provider = oauthProvider(config, id);
  return provider.clientId !== null && provider.clientSecret !== null;
}
