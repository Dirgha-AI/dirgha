/**
 * Egress policy for remote sandboxes and browser sessions (DI8).
 *
 * A binary allow/deny network switch is not enough: allowed hosts can proxy
 * arbitrary traffic, and cloud metadata endpoints are reachable on link-local
 * addresses. This module defines an explicit domain allowlist contract with:
 *
 *   - exact hosts (`api.example.com`) and subdomain wildcards (`*.example.com`)
 *   - optional port pinning (`api.example.com:443`)
 *   - fail-closed defaults: an empty/unknown allowlist denies everything
 *   - unconditional metadata blocks: link-local IPv4/IPv6, well-known cloud
 *     metadata IPs/hostnames, including IPv4-mapped IPv6 forms
 *   - proxy environment construction for adapters that route sandbox traffic
 *     through an operator-provided proxy
 *
 * Adapters call `EgressGate.assertUrl()` / `checkHost()` before any sandbox
 * network request (exec network command, browser navigation). The gate never
 * puts URL query strings into error messages, so secret-bearing URLs are not
 * echoed into logs or error strings.
 */

export type EgressMode = "deny-all" | "allowlist";

export interface EgressPolicyInput {
  mode?: EgressMode;
  allowlist?: string[];
  /** Strict mode forces fail-closed on empty or malformed allowlists. */
  strict?: boolean;
  /** Optional HTTP proxy URL given to the sandbox for egress routing. */
  proxyUrl?: string;
}

export interface EgressPolicy {
  mode: EgressMode;
  allowlist: string[];
  strict: boolean;
  blockMetadata: true;
  proxyUrl?: string;
}

export interface EgressDecision {
  allowed: boolean;
  reason: string;
}

export class EgressPolicyError extends Error {
  readonly code = "egress_policy_invalid";
  constructor(message: string) {
    super(message);
    this.name = "EgressPolicyError";
  }
}

export class EgressBlockedError extends Error {
  readonly code = "egress_blocked";
  readonly host: string;
  readonly reason: string;
  constructor(host: string, reason: string) {
    super(`Egress blocked for host "${host}": ${reason}`);
    this.name = "EgressBlockedError";
    this.host = host;
    this.reason = reason;
  }
}

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
]);

function stripHostDecorations(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  const zone = host.indexOf("%");
  if (zone >= 0) host = host.slice(0, zone);
  return host;
}

function parseIPv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function expandIPv6(host: string): number[] | null {
  if (!host.includes(":")) return null;
  let text = host;
  // Embedded IPv4 tail, e.g. ::ffff:169.254.169.254
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  const v4 = parseIPv4(tail);
  if (v4) {
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 && missing < 0) return null;
  const groups = [
    ...left,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return null;
  const nums: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    nums.push(parseInt(group, 16));
  }
  return nums;
}

function ipv4IsMetadata(octets: number[]): boolean {
  const [a, b, c, d] = octets;
  // Link-local 169.254.0.0/16 (includes 169.254.169.254 and 169.254.170.2).
  if (a === 169 && b === 254) return true;
  // Alibaba metadata.
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  // Oracle legacy metadata.
  if (a === 192 && b === 0 && c === 0 && d === 192) return true;
  return false;
}

export function isMetadataHost(rawHost: string): boolean {
  const host = stripHostDecorations(rawHost);
  if (METADATA_HOSTNAMES.has(host)) return true;
  const v4 = parseIPv4(host);
  if (v4) return ipv4IsMetadata(v4);
  const v6 = expandIPv6(host);
  if (v6) {
    // Link-local fe80::/10.
    if ((v6[0] & 0xffc0) === 0xfe80) return true;
    // IPv4-mapped ::ffff:0:0/96.
    if (
      v6[0] === 0 &&
      v6[1] === 0 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0xffff
    ) {
      const octets = [v6[6] >> 8, v6[6] & 0xff, v6[7] >> 8, v6[7] & 0xff];
      if (ipv4IsMetadata(octets)) return true;
    }
    // fd00:ec2::254 (AWS IPv6 metadata).
    if (
      v6[0] === 0xfd00 &&
      v6[1] === 0x0ec2 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0 &&
      v6[6] === 0 &&
      v6[7] === 0x0254
    ) {
      return true;
    }
  }
  return false;
}

interface ParsedAllowlistEntry {
  host: string;
  wildcard: boolean;
  port?: string;
}

function parseAllowlistEntry(raw: string): ParsedAllowlistEntry {
  if (typeof raw !== "string") throw new EgressPolicyError("Allowlist entry must be a string");
  const entry = raw.trim().toLowerCase();
  if (!entry) throw new EgressPolicyError("Allowlist entry must not be empty");
  if (entry.includes("://") || entry.includes("/") || /\s/.test(entry)) {
    throw new EgressPolicyError(`Invalid egress allowlist entry: "${raw}"`);
  }
  let hostPart = entry;
  let port: string | undefined;
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]");
    if (close < 0) throw new EgressPolicyError(`Invalid egress allowlist entry: "${raw}"`);
    hostPart = entry.slice(1, close);
    const rest = entry.slice(close + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) throw new EgressPolicyError(`Invalid egress allowlist entry: "${raw}"`);
      port = rest.slice(1);
    }
  } else {
    const colons = (entry.match(/:/g) ?? []).length;
    if (colons === 1) {
      const idx = entry.lastIndexOf(":");
      const maybePort = entry.slice(idx + 1);
      if (!/^\d{1,5}$/.test(maybePort)) {
        throw new EgressPolicyError(`Invalid egress allowlist entry: "${raw}"`);
      }
      hostPart = entry.slice(0, idx);
      port = maybePort;
    } else if (colons > 1) {
      // Bare IPv6 literal; hostPart is the whole entry.
      hostPart = entry;
    }
  }
  if (!hostPart) throw new EgressPolicyError(`Invalid egress allowlist entry: "${raw}"`);
  if (port !== undefined) {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new EgressPolicyError(`Invalid egress allowlist port in "${raw}"`);
    }
    port = String(p);
  }
  let wildcard = false;
  let host = hostPart;
  if (host.startsWith("*.")) {
    wildcard = true;
    host = host.slice(2);
  }
  if (host.includes("*") || host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    throw new EgressPolicyError(`Invalid egress allowlist entry: "${raw}"`);
  }
  const isIpv6 = host.includes(":");
  if (!isIpv6 && !/^[a-z0-9.-]+$/.test(host)) {
    throw new EgressPolicyError(`Invalid egress allowlist entry: "${raw}"`);
  }
  if (wildcard && (isIpv6 || parseIPv4(host))) {
    throw new EgressPolicyError(`Wildcard egress entry must be a domain: "${raw}"`);
  }
  return { host, wildcard, port };
}

export function resolveEgressPolicy(input: EgressPolicyInput = {}): EgressPolicy {
  const strict = input.strict === true;
  if (input.mode !== undefined && input.mode !== "deny-all" && input.mode !== "allowlist") {
    throw new EgressPolicyError(`Unknown egress policy mode: ${String(input.mode)}`);
  }
  const rawAllowlist = input.allowlist ?? [];
  if (!Array.isArray(rawAllowlist)) {
    throw new EgressPolicyError("Egress allowlist must be an array of hosts");
  }
  const allowlist: string[] = [];
  for (const entry of rawAllowlist) {
    const parsed = parseAllowlistEntry(entry);
    allowlist.push(
      `${parsed.wildcard ? "*." : ""}${parsed.host}${parsed.port ? `:${parsed.port}` : ""}`,
    );
  }
  let mode: EgressMode;
  if (input.mode === "deny-all") {
    mode = "deny-all";
  } else if (input.mode === "allowlist") {
    // Empty allowlist in strict (or any) allowlist mode fails closed.
    mode = allowlist.length > 0 ? "allowlist" : "deny-all";
  } else {
    mode = allowlist.length > 0 ? "allowlist" : "deny-all";
  }
  if (strict && allowlist.length === 0) mode = "deny-all";

  let proxyUrl: string | undefined;
  if (input.proxyUrl !== undefined && input.proxyUrl !== "") {
    let parsed: URL;
    try {
      parsed = new URL(input.proxyUrl);
    } catch {
      throw new EgressPolicyError("Invalid egress proxy URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new EgressPolicyError("Egress proxy URL must use http or https");
    }
    proxyUrl = parsed.toString();
  }
  return {
    mode,
    allowlist,
    strict,
    blockMetadata: true,
    ...(proxyUrl ? { proxyUrl } : {}),
  };
}

function splitHostPort(rawHost: string, port?: string): { host: string; port?: string } {
  const host = stripHostDecorations(rawHost);
  return { host, port };
}

function matchAllowlistEntry(entry: ParsedAllowlistEntry, host: string, port?: string): boolean {
  if (entry.port !== undefined && entry.port !== port) return false;
  if (entry.wildcard) {
    return host.length > entry.host.length + 1 && host.endsWith(`.${entry.host}`);
  }
  return host === entry.host;
}

export class EgressGate {
  readonly policy: EgressPolicy;
  private readonly entries: ParsedAllowlistEntry[];

  constructor(policy: EgressPolicy) {
    this.policy = { ...policy, allowlist: [...policy.allowlist] };
    this.entries = policy.allowlist.map((entry) => parseAllowlistEntry(entry));
  }

  /** Check a hostname/IP (and optional port) against metadata blocks + allowlist. */
  checkHost(rawHost: string, rawPort?: string | number): EgressDecision {
    const port = rawPort === undefined ? undefined : String(rawPort);
    const { host } = splitHostPort(rawHost, port);
    if (!host) return { allowed: false, reason: "empty host" };
    if (this.policy.blockMetadata && isMetadataHost(host)) {
      return { allowed: false, reason: "metadata/link-local endpoint is blocked" };
    }
    if (this.policy.mode === "deny-all") {
      return {
        allowed: false,
        reason: this.policy.strict
          ? "strict egress policy denies all hosts (empty or missing allowlist)"
          : "egress allowlist is empty; all hosts are denied",
      };
    }
    for (const entry of this.entries) {
      if (matchAllowlistEntry(entry, host, port)) {
        return { allowed: true, reason: "host is allowlisted" };
      }
    }
    return { allowed: false, reason: "host is not in the egress allowlist" };
  }

  assertHost(rawHost: string, rawPort?: string | number): void {
    const decision = this.checkHost(rawHost, rawPort);
    if (!decision.allowed) {
      const { host } = splitHostPort(rawHost, rawPort === undefined ? undefined : String(rawPort));
      throw new EgressBlockedError(host, decision.reason);
    }
  }

  /** Parse and check a URL. Non-http(s), credential-bearing and malformed URLs fail closed. */
  checkUrl(rawUrl: string): EgressDecision {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: "invalid URL" };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { allowed: false, reason: "only http and https egress is allowed" };
    }
    if (url.username || url.password) {
      return { allowed: false, reason: "URL credentials are not allowed" };
    }
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return this.checkHost(url.hostname, port);
  }

  assertUrl(rawUrl: string): URL {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new EgressBlockedError("invalid-url", "invalid URL");
    }
    const decision = this.checkUrl(rawUrl);
    if (!decision.allowed) {
      const host = stripHostDecorations(url.hostname) || "invalid-url";
      throw new EgressBlockedError(host, decision.reason);
    }
    return url;
  }

  /** Environment variables for routing sandbox egress through an operator proxy. */
  proxyEnv(): Record<string, string> {
    if (!this.policy.proxyUrl) return {};
    const proxy = this.policy.proxyUrl;
    return {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      ALL_PROXY: proxy,
      NO_PROXY: "",
      http_proxy: proxy,
      https_proxy: proxy,
      all_proxy: proxy,
      no_proxy: "",
    };
  }
}

export interface SerializedEgressPolicy {
  mode: EgressMode;
  allowlist: string[];
  strict: boolean;
  blockMetadata: true;
  proxyUrl?: string;
}

/** Wire-safe policy description sent to remote providers. Contains no credentials. */
export function serializeEgressPolicy(policy: EgressPolicy): SerializedEgressPolicy {
  return {
    mode: policy.mode,
    allowlist: [...policy.allowlist],
    strict: policy.strict,
    blockMetadata: true,
    ...(policy.proxyUrl ? { proxyUrl: policy.proxyUrl } : {}),
  };
}
