/**
 * Target authorization for the AppSec probe runner.
 *
 * Policy is fail-closed and layered:
 *   1. Parse and normalise the target to an origin. Credentials in the URL,
 *      non-HTTP schemes, and path/query targets are refused by name.
 *   2. Evaluate the existing Lokahi policy engine for an `appsec_probe`
 *      network action. Loopback origins match an explicit local allow rule;
 *      everything else falls through to the default network rule (approval
 *      required) and still passes through the WASM safety gate.
 *   3. Loopback targets are allowed when a tool-scoped local allow matched.
 *      The engine's deny-wins pass still runs first, so an explicit deny is
 *      never overridden; if no allow rule is present the generic network ask
 *      still applies (loopback is not allowed by fiat). Non-local targets
 *      require BOTH an explicit opt-in allowlist entry AND a valid approval
 *      record bound to the exact target origin and probe plan digest.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import { createPolicyEngine, type PolicyRule } from "../safety/policy.js";

export const APPSEC_PROBE_TOOL = "appsec_probe" as const;

export const PROBE_IDS = [
  "auth_required",
  "tenant_boundary",
  "header_trust",
  "token_tamper",
] as const;

export type ProbeId = (typeof PROBE_IDS)[number];

export function isProbeId(value: string): value is ProbeId {
  return (PROBE_IDS as readonly string[]).includes(value);
}

export interface ProbeApprovalRecord {
  approvalId: string;
  tool: typeof APPSEC_PROBE_TOOL;
  /** Exact target origin, e.g. `https://staging.example.test`. */
  target: string;
  /** `sha256:<hex>` over the canonical `{tool,target,probes}` plan. */
  planDigest: string;
  approved: boolean;
  approver: string;
  issuedAt: string;
  expiresAt: string;
}

export interface AuthorizeTargetOptions {
  target: string;
  probes: readonly ProbeId[];
  allowNonLocal?: readonly string[];
  approval?: ProbeApprovalRecord | null;
  cwd?: string;
  now?: Date;
  /**
   * Rule set evaluated by the policy engine. Defaults to
   * `LOOPBACK_POLICY_RULES`; replace it to tighten or extend local policy.
   * Built-in denies (and any caller-supplied deny) always win over allows.
   */
  policyRules?: readonly PolicyRule[];
}

export type TargetAuthorizationResult =
  | {
      allowed: true;
      origin: string;
      loopback: boolean;
      policyReason: string;
    }
  | {
      allowed: false;
      reason: string;
      origin?: string;
      loopback?: boolean;
    };

const APPROVAL_CLOCK_SKEW_MS = 5_000;

const LOOPBACK_POLICY_RULES: PolicyRule[] = [
  "http://127.",
  "https://127.",
  "http://localhost",
  "https://localhost",
  "http://[::1]",
  "https://[::1]",
].map((prefix, index) => ({
  id: `appsec-loopback-${index}`,
  applies: { tools: [APPSEC_PROBE_TOOL], actions: ["network"] },
  when: { startsWith: prefix },
  effect: "allow",
  reason: "loopback probe targets are local by default",
}));

function isLoopbackIpv4(hostname: string): boolean {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  return match.slice(1).every((octet) => {
    const value = Number(octet);
    return Number.isInteger(value) && value >= 0 && value <= 255;
  });
}

export type ParsedProbeTarget =
  | { ok: true; origin: string; loopback: boolean }
  | { ok: false; reason: string };

export function parseProbeTarget(raw: string): ParsedProbeTarget {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, reason: "target_required" };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "target_invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "target_scheme_not_allowed" };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, reason: "target_credentials_not_allowed" };
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search.length > 0 || url.hash.length > 0) {
    return { ok: false, reason: "target_must_be_origin" };
  }
  const hostname = url.hostname.toLowerCase();
  const loopback =
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    isLoopbackIpv4(hostname);
  return {
    ok: true,
    origin: `${url.protocol}//${url.host}`,
    loopback,
  };
}

export function computeProbePlanDigest(origin: string, probes: readonly ProbeId[]): string {
  const sorted = [...probes].sort();
  const payload = canonicalizeJcs({
    tool: APPSEC_PROBE_TOOL,
    target: origin,
    probes: sorted,
  });
  return `sha256:${sha256Hex(payload)}`;
}

export type ApprovalVerificationResult =
  | { ok: true }
  | { ok: false; reason: string };

export function verifyProbeApproval(
  record: ProbeApprovalRecord | null | undefined,
  origin: string,
  probes: readonly ProbeId[],
  now: Date,
): ApprovalVerificationResult {
  if (!record) return { ok: false, reason: "non_local_approval_required" };
  if (record.tool !== APPSEC_PROBE_TOOL) return { ok: false, reason: "approval_tool_mismatch" };
  if (record.approved !== true) return { ok: false, reason: "approval_not_approved" };
  if (
    typeof record.approvalId !== "string" ||
    record.approvalId.trim().length === 0 ||
    typeof record.approver !== "string" ||
    record.approver.trim().length === 0
  ) {
    return { ok: false, reason: "approval_malformed" };
  }
  if (record.target !== origin) return { ok: false, reason: "approval_target_mismatch" };
  if (record.planDigest !== computeProbePlanDigest(origin, probes)) {
    return { ok: false, reason: "approval_plan_mismatch" };
  }
  const issued = Date.parse(record.issuedAt);
  const expires = Date.parse(record.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued) {
    return { ok: false, reason: "approval_malformed" };
  }
  const nowMs = now.getTime();
  if (nowMs < issued - APPROVAL_CLOCK_SKEW_MS) {
    return { ok: false, reason: "approval_not_yet_valid" };
  }
  if (nowMs > expires) return { ok: false, reason: "approval_expired" };
  return { ok: true };
}

function normalizeAllowlistEntry(raw: string): string | null {
  const parsed = parseProbeTarget(raw);
  return parsed.ok ? parsed.origin : null;
}

export function authorizeProbeTarget(opts: AuthorizeTargetOptions): TargetAuthorizationResult {
  const parsed = parseProbeTarget(opts.target);
  if (!parsed.ok) return { allowed: false, reason: parsed.reason };
  if (opts.probes.length === 0) {
    return { allowed: false, reason: "no_probes_selected", origin: parsed.origin, loopback: parsed.loopback };
  }

  const localRules = opts.policyRules ?? LOOPBACK_POLICY_RULES;
  const engine = createPolicyEngine({
    cwd: opts.cwd ?? process.cwd(),
    rules: [...localRules],
  });
  const { decision, steps } = engine.evaluateWithTrace({
    tool: APPSEC_PROBE_TOOL,
    action: "network",
    target: parsed.origin,
  });
  // Deny-wins is absolute: the engine runs before any loopback relief, so a
  // builtin or caller-supplied deny (and the WASM gate) still refuses here.
  if (!decision.allowed) {
    return {
      allowed: false,
      reason: `policy_denied:${decision.reason}`,
      origin: parsed.origin,
      loopback: parsed.loopback,
    };
  }

  if (parsed.loopback) {
    // The builtin `network-default` ask is a fallback for targets without a
    // more specific grant. A tool-scoped allow for `appsec_probe` is exactly
    // that grant, and SOURCE_RANK must not let the generic builtin ask
    // outrank it. Without such an allow the ask still stands (fail closed).
    const matchedAllow = steps.find(
      (step) =>
        step.matched &&
        step.rule.effect === "allow" &&
        step.rule.tools?.includes(APPSEC_PROBE_TOOL) === true,
    );
    if (matchedAllow === undefined && decision.requiresApproval) {
      return {
        allowed: false,
        reason: `policy_requires_approval_for_loopback:${decision.reason}`,
        origin: parsed.origin,
        loopback: true,
      };
    }
    return {
      allowed: true,
      origin: parsed.origin,
      loopback: true,
      policyReason:
        matchedAllow !== undefined
          ? `${matchedAllow.rule.id}: ${matchedAllow.rule.reason}`
          : decision.reason,
    };
  }

  const allowlist = new Set<string>();
  for (const entry of opts.allowNonLocal ?? []) {
    const origin = normalizeAllowlistEntry(entry);
    if (origin) allowlist.add(origin);
  }
  if (!allowlist.has(parsed.origin)) {
    return {
      allowed: false,
      reason: "non_local_target_not_allowlisted",
      origin: parsed.origin,
      loopback: false,
    };
  }

  const approval = verifyProbeApproval(
    opts.approval,
    parsed.origin,
    opts.probes,
    opts.now ?? new Date(),
  );
  if (!approval.ok) {
    return {
      allowed: false,
      reason: approval.reason,
      origin: parsed.origin,
      loopback: false,
    };
  }

  return {
    allowed: true,
    origin: parsed.origin,
    loopback: false,
    policyReason: decision.reason,
  };
}
