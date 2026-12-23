/** The per-request context every route handler receives. */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import type { EventBus } from "../events/bus.ts";
import type { Identity } from "../types.ts";
import type { AlertEvaluator } from "../observability/alerts.ts";
import type { MetricsRegistry } from "../observability/metrics.ts";
import type { PushTokenStore } from "../push/store.ts";
import type { Router } from "./router.ts";
import type { PairingDeps } from "../pairing/service.ts";
import type { StepUpVerifier } from "../approvals/service.ts";
import type { LoginLockout } from "../auth/lockout.ts";
import type { ApprovalStepUpLockout } from "../approvals/stepup-lockout.ts";

export interface AppContext {
  config: AppConfig;
  repo: Repository;
  events: EventBus;
  router: Router;
  now(): Date;
  /** Mobile-pairing overrides (store, session port, push adapter, logger). */
  pairing?: PairingDeps;
  /**
   * Device push-token registry. Defaults to a process-local in-memory store
   * when a deployment does not inject a durable one.
   */
  pushTokens?: PushTokenStore;
  /**
   * Per-process observability state, created by `createApp`. Optional so a
   * hand-built context (tests, probes) stays valid; `ensureObservability`
   * creates the pair on first use. Handlers that record into it use `?.`.
   */
  metrics?: MetricsRegistry;
  alerts?: AlertEvaluator;
  /**
   * Optional stronger step-up proof verifier (WebAuthn/TOTP/signed ticket).
   * When injected it must return `true` for every approval that requires
   * step-up; it can only add a requirement on top of the session check.
   */
  stepUpVerifier?: StepUpVerifier;
  /**
   * Process-wide login lockout shared by the login/step-up routes and the
   * workspace administrative unlock route so an unlock also clears the
   * in-memory bucket, not only the SQLite row.
   */
  loginLockout?: LoginLockout;
  /** Process-wide approval step-up lockout shared by approval routes and unlock. */
  approvalStepUpLockout?: ApprovalStepUpLockout;
}

export type Query = Record<string, string>;

export interface RequestContext extends AppContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  params: Record<string, string>;
  query: Query;
  body: unknown;
  /**
   * The exact UTF-8 bytes of the request body, before trimming or re-serialising.
   * Payment provider HMACs are computed over these bytes; never JSON.stringify
   * `body` and expect a webhook signature to verify.
   */
  rawBody?: string;
  cookies: Record<string, string>;
  requestId: string;
  /** Resolved lazily by `requireIdentity`; never trusted before that. */
  identity?: Identity;
  /**
   * Internal workspace id proven by authentication/authorization for this
   * request, set only by the guards (`requireIdentity` for workspace-bound
   * API tokens, `requireWorkspaceRole` after membership/role checks pass).
   * `app.ts` reads it for per-workspace metrics; it is never trusted for
   * authorization and never taken from client input directly.
   */
  metricsWorkspaceId?: string;
}

import { badRequest } from "./errors.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read one required string field from a JSON body. */
export function requireString(body: unknown, field: string, opts?: { maxLength?: number }): string {
  const record = isRecord(body) ? body : {};
  const value = record[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`Field "${field}" is required`);
  }
  const trimmed = value.trim();
  if (opts?.maxLength && trimmed.length > opts.maxLength) {
    throw badRequest(`Field "${field}" exceeds ${opts.maxLength} characters`);
  }
  return trimmed;
}

export function optionalString(body: unknown, field: string): string | undefined {
  const record = isRecord(body) ? body : {};
  const value = record[field];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
