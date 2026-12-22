/**
 * Sandbox egress allowlist policy layer (SECURITY-ARCHITECTURE §8).
 *
 * This module is a *policy and reporting contract*, not a network filter. It
 * fixes two things that were previously ambiguous:
 *
 *   1. What an egress allowlist request means. An `EgressPolicy` is
 *      default-deny by construction: only explicitly listed `host[:port]`
 *      or CIDR entries are allowed, loopback is an explicit allow/deny
 *      choice (deny by default), and any ambiguous entry (wildcard, URL,
 *      userinfo, out-of-range port, whole-internet /0, duplicate) throws at
 *      configuration time rather than being silently ignored at exec time.
 *
 *   2. What a tier is allowed to claim. `SANDBOX_EGRESS_MATRIX` records the
 *      honest answer per tier. No shipped tier filters by destination today:
 *      bwrap, Seatbelt and containers can deny network wholesale or allow it
 *      wholesale, but none can honour "only these hosts". They therefore
 *      report `not-enforced`, never `enforced`. Tiers that do not run at all
 *      report `unavailable`.
 *
 * Fail-closed behaviour when a policy meets a tier that cannot filter it:
 * `planEgress()` narrows the request to a full network deny instead of
 * widening it to unrestricted egress. A caller that asks for an allowlist
 * never gets *more* network than it asked for. The adapters (bwrap,
 * Seatbelt, container) consume `effectiveNetworkAllowed` so the narrowing is
 * real, and Noop refuses such a request outright because it cannot narrow
 * anything.
 *
 * A future tier that genuinely filters egress must say `enforced` AND pass an
 * egress probe; `assertEgressClaimHonest()` (used by `describeSandboxAdapter`)
 * rejects the claim otherwise. That is the planted test that keeps the matrix
 * honest.
 *
 * No DNS resolution happens here: host entries match the literal target
 * string, CIDR entries match IP literals. A hostname that resolves to an
 * allowed address is not "allowed" unless the hostname itself is listed.
 * That is deliberate - resolving names inside the policy layer would make the
 * decision depend on a resolver the sandbox does not control.
 */

import { BlockList, isIP } from "node:net";
import type { SandboxTier } from "./iface.js";

/** Configuration-time egress policy error. Never thrown from a spawn path. */
export class EgressPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressPolicyError";
  }
}

export type EgressLoopbackMode = "allow" | "deny";

/** One validated allow entry. Plain data so a policy serializes to JSON. */
export interface EgressAllowEntry {
  readonly kind: "host" | "cidr";
  /** Canonical text form, e.g. `api.example.com:443` or `10.0.0.0/8`. */
  readonly value: string;
  readonly host?: string;
  readonly port?: number;
  readonly network?: string;
  readonly prefix?: number;
  readonly family?: 4 | 6;
  /** True when the entry itself is a loopback target. */
  readonly loopback: boolean;
}

/**
 * A resolved egress policy. `defaultDeny` is always true: the type has no
 * "allow everything" mode, so a policy can only ever narrow connectivity.
 */
export interface EgressPolicy {
  readonly defaultDeny: true;
  readonly allow: readonly EgressAllowEntry[];
  readonly loopback: EgressLoopbackMode;
  /** True when the policy permits some egress and therefore needs a filter. */
  readonly permitsEgress: boolean;
}

export interface EgressPolicyInputObject {
  allow?: string | readonly string[] | readonly EgressAllowEntry[];
  loopback?: EgressLoopbackMode | boolean | string;
}

export type EgressPolicyInput =
  | undefined
  | null
  | string
  | readonly string[]
  | EgressPolicy
  | EgressPolicyInputObject;

export type EgressEnforcement = "enforced" | "not-enforced" | "unavailable";

export const EGRESS_ENFORCEMENT_VALUES: readonly EgressEnforcement[] = [
  "enforced",
  "not-enforced",
  "unavailable",
];

/** The policy actually applied by a tier, when one was supplied. */
export interface EgressReport {
  readonly enforcement: EgressEnforcement;
  readonly reason: string;
  readonly policy?: EgressPolicy;
  /** True when a requested allowlist was narrowed to a full deny. */
  readonly narrowedToDeny?: boolean;
}

// ---------------------------------------------------------------------------
// Parsing and validation
// ---------------------------------------------------------------------------

const LOOPBACK_BLOCKLIST = (() => {
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addAddress("::1", "ipv6");
  list.addSubnet("::ffff:127.0.0.0", 104, "ipv6");
  return list;
})();

function isLoopbackLiteral(value: string): boolean {
  const family = isIP(value);
  if (family === 4) return LOOPBACK_BLOCKLIST.check(value, "ipv4");
  if (family === 6) return LOOPBACK_BLOCKLIST.check(value, "ipv6");
  return value === "localhost";
}

function isValidHostname(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  const labels = value.split(".");
  return labels.every(
    (label) => label.length > 0 && label.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label),
  );
}

function parsePort(text: string, raw: string): number {
  if (!/^\d{1,5}$/.test(text)) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" has an invalid port "${text}": expected an integer from 1 to 65535.`,
    );
  }
  const port = Number(text);
  if (port < 1 || port > 65535) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" has an out-of-range port ${port}: expected 1-65535.`,
    );
  }
  return port;
}

function parseCidr(raw: string, match: RegExpMatchArray): EgressAllowEntry {
  const address = match[1];
  const prefix = Number(match[2]);
  const family = isIP(address);
  if (family === 0) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" is not a host, host:port or CIDR: the network part "${address}" is not an IP address.`,
    );
  }
  const maxPrefix = family === 4 ? 32 : 128;
  if (prefix < 1 || prefix > maxPrefix) {
    throw new EgressPolicyError(
      prefix === 0
        ? `Egress allow entry "${raw}" is /0 and would allow every address; a default-deny policy refuses it.`
        : `Egress allow entry "${raw}" has prefix /${prefix}; valid range for IPv${family} is /1-/${maxPrefix}.`,
    );
  }
  const normalized = address.toLowerCase();
  const loopback =
    family === 4
      ? prefix >= 8 && normalized.startsWith("127.")
      : prefix === 128 && (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1");
  return {
    kind: "cidr",
    value: `${normalized}/${prefix}`,
    network: normalized,
    prefix,
    family: family as 4 | 6,
    loopback,
  };
}

function parseHostEntry(raw: string): EgressAllowEntry {
  let host: string;
  let port: number | undefined;

  const bracketed = raw.match(/^\[([^\]]+)\](?::([^:]*))?$/);
  if (bracketed) {
    if (isIP(bracketed[1]) !== 6) {
      throw new EgressPolicyError(
        `Egress allow entry "${raw}" brackets "${bracketed[1]}", which is not an IPv6 address.`,
      );
    }
    host = bracketed[1].toLowerCase();
    if (bracketed[2] !== undefined) port = parsePort(bracketed[2], raw);
  } else {
    const colons = (raw.match(/:/g) ?? []).length;
    if (colons === 0) {
      host = raw.toLowerCase();
    } else if (colons === 1) {
      const [hostPart, portPart] = raw.split(":");
      if (!hostPart || !portPart) {
        throw new EgressPolicyError(
          `Egress allow entry "${raw}" is missing a host or port around ":".`,
        );
      }
      host = hostPart.toLowerCase();
      port = parsePort(portPart, raw);
    } else {
      if (isIP(raw) !== 6) {
        throw new EgressPolicyError(
          `Egress allow entry "${raw}" is not a valid host or CIDR. Bare IPv6 addresses are accepted; IPv6 with a port needs brackets, e.g. "[::1]:443".`,
        );
      }
      host = raw.toLowerCase();
    }
  }

  if (host.endsWith(".")) host = host.slice(0, -1);
  const family = isIP(host);
  if (family === 0 && !isValidHostname(host)) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" has an invalid host "${host}": expected a DNS name, IPv4/IPv6 literal, host:port or CIDR.`,
    );
  }
  if (host.length === 0) {
    throw new EgressPolicyError(`Egress allow entry "${raw}" has an empty host.`);
  }
  const loopback = isLoopbackLiteral(host);
  const canonicalHost = family === 6 ? `[${host}]` : host;
  return {
    kind: "host",
    value: port === undefined ? canonicalHost : `${canonicalHost}:${port}`,
    host,
    ...(port === undefined ? {} : { port }),
    loopback,
  };
}

function parseEgressEntry(rawInput: string): EgressAllowEntry {
  const raw = rawInput.trim();
  if (raw.length === 0) {
    throw new EgressPolicyError("Egress allow entries must not be empty.");
  }
  if (/[*?]/.test(raw)) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" contains a wildcard. Wildcards are refused (fail closed); list each host or CIDR explicitly.`,
    );
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" is a URL. Only host[:port] or CIDR entries are accepted; schemes and paths are refused.`,
    );
  }
  if (raw.includes("@")) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" contains userinfo ("@"), which is not a host and is refused.`,
    );
  }
  const cidr = raw.match(/^([^/]+)\/(\d{1,3})$/);
  if (cidr) return parseCidr(raw, cidr);
  if (raw.includes("/")) {
    throw new EgressPolicyError(
      `Egress allow entry "${raw}" contains "/" but is not a valid CIDR, and paths are not accepted.`,
    );
  }
  return parseHostEntry(raw);
}

function normalizeAllowInput(allow: EgressPolicyInputObject["allow"]): string[] {
  if (allow === undefined) return [];
  if (typeof allow === "string") {
    return allow
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (!Array.isArray(allow)) {
    throw new EgressPolicyError(
      "Egress policy `allow` must be a comma/space separated string or an array of entries.",
    );
  }
  return allow.flatMap((entry) => {
    if (typeof entry === "string") {
      return entry
        .split(/[\s,]+/)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
    }
    // A pre-parsed entry object is only accepted through a resolved policy,
    // where the shape was already validated by this module.
    if (entry && typeof entry === "object" && !isEgressPolicy(entry)) {
      throw new EgressPolicyError(
        "Egress policy `allow` entries must be strings; pre-parsed entries are only accepted on a resolved policy.",
      );
    }
    return [];
  });
}

function parseLoopbackMode(value: EgressPolicyInputObject["loopback"]): EgressLoopbackMode {
  if (value === undefined) return "deny";
  if (value === true) return "allow";
  if (value === false) return "deny";
  switch (String(value).trim().toLowerCase()) {
    case "allow":
    case "allowed":
    case "true":
    case "1":
    case "yes":
      return "allow";
    case "deny":
    case "denied":
    case "false":
    case "0":
    case "no":
      return "deny";
    default:
      throw new EgressPolicyError(
        `Unrecognised loopback setting "${String(value)}": expected "allow" or "deny" (default deny).`,
      );
  }
}

/** Narrowing predicate: does this value already look like a resolved policy? */
export function isEgressPolicy(value: unknown): value is EgressPolicy {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<EgressPolicy>;
  return (
    candidate.defaultDeny === true &&
    Array.isArray(candidate.allow) &&
    (candidate.loopback === "allow" || candidate.loopback === "deny") &&
    typeof candidate.permitsEgress === "boolean"
  );
}

/**
 * Parse and validate an egress policy.
 *
 * Throws `EgressPolicyError` for every ambiguous or widening entry. Called at
 * configuration time (policy resolution), never from an adapter's exec path.
 * Input that is absent or empty resolves to the strictest policy: nothing
 * allowed, loopback denied.
 */
export function parseEgressPolicy(input?: EgressPolicyInput): EgressPolicy {
  if (input === undefined || input === null) return makeEgressPolicy([], "deny");
  if (isEgressPolicy(input)) return input;
  if (typeof input === "string" || Array.isArray(input)) {
    return makeEgressPolicy(normalizeAllowInput(input as string | readonly string[]), "deny");
  }
  if (typeof input !== "object") {
    throw new EgressPolicyError(
      `Egress policy must be a string, an array of entries, or an object; got ${typeof input}.`,
    );
  }
  // `Array.isArray` does not exclude `readonly string[]` in its type
  // predicate, so the remaining union member is asserted after the guards.
  const policyInput = input as EgressPolicyInputObject;
  const allow = normalizeAllowInput(policyInput.allow);
  const loopback = parseLoopbackMode(policyInput.loopback);
  return makeEgressPolicy(allow, loopback);
}

function makeEgressPolicy(rawAllow: readonly string[], loopback: EgressLoopbackMode): EgressPolicy {
  const entries: EgressAllowEntry[] = [];
  const seen = new Set<string>();
  for (const raw of rawAllow) {
    const entry = parseEgressEntry(raw);
    if (seen.has(entry.value)) {
      throw new EgressPolicyError(`Duplicate egress allow entry "${entry.value}".`);
    }
    if (entry.loopback && loopback !== "allow") {
      throw new EgressPolicyError(
        `Egress allow entry "${entry.value}" is a loopback target but loopback is denied. Set loopback: "allow" explicitly to permit it.`,
      );
    }
    seen.add(entry.value);
    entries.push(Object.freeze({ ...entry }));
  }
  const policy: EgressPolicy = {
    defaultDeny: true,
    allow: Object.freeze(entries),
    loopback,
    permitsEgress: entries.length > 0 || loopback === "allow",
  };
  return Object.freeze(policy);
}

// ---------------------------------------------------------------------------
// Default-deny evaluation (the policy layer's contract)
// ---------------------------------------------------------------------------

export interface EgressDecisionTarget {
  host: string;
  port?: number;
}

export interface EgressDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly matched?: EgressAllowEntry;
}

const CIDR_BLOCKLISTS = new WeakMap<EgressPolicy, BlockList>();

function blockListFor(policy: EgressPolicy): BlockList {
  const cached = CIDR_BLOCKLISTS.get(policy);
  if (cached) return cached;
  const list = new BlockList();
  for (const entry of policy.allow) {
    if (entry.kind !== "cidr" || !entry.network || entry.prefix === undefined) continue;
    list.addSubnet(entry.network, entry.prefix, entry.family === 6 ? "ipv6" : "ipv4");
  }
  CIDR_BLOCKLISTS.set(policy, list);
  return list;
}

/**
 * Evaluate one target against a policy. Default deny: anything not matched by
 * an explicit entry (or by an explicit loopback allow) is refused.
 */
export function decideEgress(
  policy: EgressPolicy,
  target: EgressDecisionTarget,
): EgressDecision {
  if (!isEgressPolicy(policy)) {
    throw new EgressPolicyError("decideEgress requires a policy produced by parseEgressPolicy().");
  }
  const host = target.host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (host.length === 0) {
    return { allowed: false, reason: "empty target host (default deny)" };
  }
  if (isLoopbackLiteral(host)) {
    return policy.loopback === "allow"
      ? { allowed: true, reason: "loopback explicitly allowed by policy" }
      : { allowed: false, reason: "loopback denied by default; set loopback: \"allow\" to permit it" };
  }
  const family = isIP(host);
  const list = blockListFor(policy);
  for (const entry of policy.allow) {
    if (entry.kind === "cidr") {
      if (family !== 0 && entry.family === family && list.check(host, family === 6 ? "ipv6" : "ipv4")) {
        return { allowed: true, reason: `matched CIDR entry ${entry.value}`, matched: entry };
      }
      continue;
    }
    if (entry.host !== host) continue;
    if (entry.port !== undefined && (target.port === undefined || target.port !== entry.port)) {
      continue;
    }
    return { allowed: true, reason: `matched host entry ${entry.value}`, matched: entry };
  }
  return { allowed: false, reason: "not in the allowlist (default deny)" };
}

// ---------------------------------------------------------------------------
// Per-tier enforcement claims
// ---------------------------------------------------------------------------

/**
 * Honest per-tier answer for the allowlist layer.
 *
 * `enforced` requires a tier that actually filters destinations. None does
 * today: bwrap unshares the network namespace (all-or-nothing), Seatbelt
 * allows/denies `network*` wholesale, and a container runs `--network none`
 * or `--network bridge`. Those tiers therefore report `not-enforced`: the
 * policy is recorded and reported, but the tier cannot honour it.
 */
export const SANDBOX_EGRESS_MATRIX: Readonly<Record<SandboxTier, EgressEnforcement>> = Object.freeze({
  off: "unavailable",
  bwrap: "not-enforced",
  seatbelt: "not-enforced",
  "landlock-stub": "unavailable",
  "windows-unavailable": "unavailable",
  container: "not-enforced",
});

export const SANDBOX_EGRESS_REASONS: Readonly<Record<SandboxTier, string>> = Object.freeze({
  off: "tier off runs the command with no containment; no egress policy is enforced",
  bwrap:
    "bubblewrap unshares the network namespace for an all-or-nothing deny; per-destination allowlist filtering is not implemented (planned)",
  seatbelt:
    "Seatbelt allows or denies network wholesale; per-destination allowlist filtering is not implemented (planned)",
  "landlock-stub": "native Landlock helper not shipped; no egress policy is enforced",
  "windows-unavailable": "no Windows containment helper has shipped; no egress policy is enforced",
  container:
    "container network mode is none or bridge; per-destination allowlist filtering is not implemented (planned)",
});

const SANDBOX_TIER_LIST: readonly SandboxTier[] = [
  "off",
  "bwrap",
  "seatbelt",
  "landlock-stub",
  "windows-unavailable",
  "container",
];

export function isEgressEnforcement(value: unknown): value is EgressEnforcement {
  return typeof value === "string" && (EGRESS_ENFORCEMENT_VALUES as readonly string[]).includes(value);
}

function assertTier(tier: SandboxTier): void {
  if (!SANDBOX_TIER_LIST.includes(tier)) {
    throw new Error(`Unknown sandbox tier: ${String(tier)}`);
  }
}

export function egressEnforcementForTier(tier: SandboxTier): EgressEnforcement {
  assertTier(tier);
  return SANDBOX_EGRESS_MATRIX[tier];
}

export function egressReportForTier(tier: SandboxTier): EgressReport {
  assertTier(tier);
  return {
    enforcement: SANDBOX_EGRESS_MATRIX[tier],
    reason: SANDBOX_EGRESS_REASONS[tier],
  };
}

/**
 * A tier may claim `enforced` only when a probe actually proved it. Every
 * other claim is honest by construction. A liar (claim without proof, or a
 * probe that fails) is refused here rather than printed in a capability
 * matrix.
 */
export function assertEgressClaimHonest(
  tier: SandboxTier,
  claim: EgressEnforcement,
  probeProved: boolean | undefined,
): void {
  assertTier(tier);
  if (!isEgressEnforcement(claim)) {
    throw new Error(`Unknown egress enforcement claim: ${String(claim)}`);
  }
  if (claim !== "enforced") return;
  if (probeProved !== true) {
    throw new Error(
      `Sandbox tier "${tier}" claims egress "enforced" but ${
        probeProved === undefined ? "no egress probe was run" : "its egress probe did not prove enforcement"
      }. Refusing the claim (fail closed).`,
    );
  }
}

// ---------------------------------------------------------------------------
// Planning: policy + tier -> effective network flag
// ---------------------------------------------------------------------------

export interface EgressPlanInput {
  tier: SandboxTier;
  networkAllowed: boolean;
  policy?: EgressPolicy;
}

export interface EgressPlan {
  readonly tier: SandboxTier;
  readonly requestedNetworkAllowed: boolean;
  readonly effectiveNetworkAllowed: boolean;
  /** True when the requested network access had to be narrowed to deny. */
  readonly narrowed: boolean;
  readonly enforcement: EgressEnforcement;
  readonly reason: string;
  readonly policy?: EgressPolicy;
}

/**
 * Resolve what a tier may actually do with a request.
 *
 * With no policy, the existing `networkAllowed` flag is unchanged (nothing to
 * enforce). With a policy, only a tier that reports `enforced` may keep
 * network access; every other tier narrows to deny. The request can only
 * narrow, never widen.
 */
export function planEgress(input: EgressPlanInput): EgressPlan {
  const enforcement = egressEnforcementForTier(input.tier);
  const policy = input.policy;
  if (policy === undefined) {
    return {
      tier: input.tier,
      requestedNetworkAllowed: input.networkAllowed,
      effectiveNetworkAllowed: input.networkAllowed,
      narrowed: false,
      enforcement,
      reason: `no egress policy supplied; network follows the sandbox network flag (tier egress: ${enforcement})`,
    };
  }
  const effectiveNetworkAllowed = enforcement === "enforced" ? input.networkAllowed : false;
  const narrowed = effectiveNetworkAllowed !== input.networkAllowed;
  const base = SANDBOX_EGRESS_REASONS[input.tier];
  return {
    tier: input.tier,
    requestedNetworkAllowed: input.networkAllowed,
    effectiveNetworkAllowed,
    narrowed,
    enforcement,
    policy,
    reason: narrowed
      ? `${base}; the requested network access is narrowed to a full deny (fail closed)`
      : `${base}; the policy narrows nothing because network access was not requested`,
  };
}

/** Convenience for adapters: the network flag they must hand the OS. */
export function effectiveNetworkAllowed(
  tier: SandboxTier,
  networkAllowed: boolean,
  policy?: EgressPolicy,
): boolean {
  return planEgress({ tier, networkAllowed, policy }).effectiveNetworkAllowed;
}
