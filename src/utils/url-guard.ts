/**
 * URL safety guard for SSRF prevention.
 *
 * Blocks HTTP requests to private / loopback / link-local / metadata
 * addresses unless the user explicitly opts out via
 * `DIRGHA_ALLOW_PRIVATE_FETCH=1`.
 *
 * `assertSafeFetchUrl` — sync literal-IP fast path.
 * `assertSafeFetchUrlAsync` — async variant that also resolves the
 * hostname via DNS and checks every resolved address against the same
 * private/loopback/link-local/RFC1918 blocks (DNS-rebind defence).
 */

import { lookup } from "node:dns/promises";

const LOCAL_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "0.0.0.0",
  "127.1",
  "[::1]",
]);

/**
 * Parse the hostname from a URL string. Returns null on parse failure.
 */
function parseHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Return the first octet of an IPv4 address string, or -1.
 */
function firstOctet(ip: string): number {
  const dot = ip.indexOf(".");
  if (dot === -1) return -1;
  const octet = Number.parseInt(ip.slice(0, dot), 10);
  return Number.isFinite(octet) ? octet : -1;
}

/**
 * Parse an IPv4-mapped IPv6 suffix (e.g. `::ffff:127.0.0.1` or `::ffff:7f00:1`)
 * into a dotted IPv4 string, or return null if not IPv4-mapped.
 */
function extractMappedIpv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const rest = lower.slice("::ffff:".length);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) return rest;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Extract the embedded IPv4 from a NAT64 address in the well-known prefix
 * `64:ff9b::/96`, or null when the address is not NAT64. Handles the compressed
 * and expanded forms (`64:ff9b::7f00:1`, `64:ff9b:0:0:0:0:7f00:1`) and the
 * dotted tail (`64:ff9b::127.0.0.1`).
 */
function embeddedIpv4FromNat64(ip: string): string | null {
  if (!ip.startsWith("64:ff9b:")) return null;
  const dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip);
  if (dotted) return dotted[1];
  const parts = ip.split(":");
  const lo = parts[parts.length - 1];
  const hi = parts[parts.length - 2];
  if (!/^[0-9a-f]{1,4}$/.test(hi ?? "") || !/^[0-9a-f]{1,4}$/.test(lo ?? "")) return null;
  const hiValue = Number.parseInt(hi, 16);
  const loValue = Number.parseInt(lo, 16);
  return `${(hiValue >> 8) & 0xff}.${hiValue & 0xff}.${(loValue >> 8) & 0xff}.${loValue & 0xff}`;
}

/**
 * Extract the embedded IPv4 from a 6to4 address (`2002::/16`), where the IPv4
 * lives in the two hextets after `2002`, or null when not 6to4.
 */
function embeddedIpv4From6to4(ip: string): string | null {
  const match = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})/.exec(ip);
  if (!match) return null;
  const hi = Number.parseInt(match[1], 16);
  const lo = Number.parseInt(match[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/** Human-readable label for a classification returned by {@link classifyIp}. */
const CLASSIFICATION_LABELS: Record<string, string> = {
  loopback: "loopback",
  linklocal: "link-local",
  rfc1918: "private (RFC1918)",
  zero: "zero-config (0.0.0.0/8)",
  ula: "private IPv6 ULA (fc00::/7)",
  teredo: "Teredo-tunneled (2001::/32)",
};

/**
 * Returns one of: "loopback", "linklocal", "rfc1918", "zero", "ula", "teredo",
 * or null for an address that is not classifiably private.
 * Handles both bracketed (`[::1]`) and raw unbracketed IPv6 (`::1`, `fe80::1`,
 * `fc00::1`, `fd00::1`, `::ffff:127.0.0.1`, `::ffff:7f00:1`, `64:ff9b::7f00:1`,
 * `2002:7f00:1::`, `2001:0::1`) returned by `dns.lookup`.
 */
function classifyIp(hostname: string): string | null {
  const raw = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  const lower = raw.toLowerCase();

  // IPv6 (bracketed or raw from DNS)
  if (lower.includes(":")) {
    const withoutZone = lower.split("%")[0];
    if (withoutZone === "::1" || withoutZone === "0:0:0:0:0:0:0:1") {
      return "loopback";
    }
    if (withoutZone === "::" || withoutZone === "0:0:0:0:0:0:0:0") {
      return "zero";
    }
    // IPv4-mapped IPv6 (::ffff:127.0.0.1, ::ffff:169.254.169.254, ::ffff:7f00:1)
    const mapped = extractMappedIpv4(withoutZone);
    if (mapped) {
      return classifyIp(mapped);
    }
    // Link-local fe80::/10 (fe80..febf)
    if (/^fe[89ab][0-9a-f]:/.test(withoutZone)) {
      return "linklocal";
    }
    // Unique Local Address fc00::/7 (fc00..fdff, includes AWS IMDSv2 fd00:ec2::254)
    if (/^f[cd][0-9a-f]{2}:/.test(withoutZone)) {
      return "ula";
    }
    // NAT64 well-known prefix 64:ff9b::/96 - classify the embedded IPv4 so a
    // NAT64 spelling of 127.0.0.1 or 169.254.169.254 is still blocked.
    const nat64 = embeddedIpv4FromNat64(withoutZone);
    if (nat64) return classifyIp(nat64);
    // 6to4 2002::/16 - classify the embedded IPv4.
    const sixToFour = embeddedIpv4From6to4(withoutZone);
    if (sixToFour) return classifyIp(sixToFour);
    // Teredo 2001:0000::/32 - tunnelled traffic, never a legitimate outbound
    // destination for this client; block outright. The URL parser compresses
    // `2001:0::1` to `2001::1`, so match both the explicit and elided forms of
    // the all-zero second group.
    if (/^2001:(?:0{1,4}:|:)/.test(withoutZone)) {
      return "teredo";
    }
    return null;
  }

  // IPv4
  const first = firstOctet(lower);
  if (first < 0) return null;

  // 0.0.0.0/8 (0.x.x.x)
  if (first === 0) return "zero";

  // 10.0.0.0/8
  if (first === 10) return "rfc1918";

  // 127.0.0.0/8
  if (first === 127) return "loopback";

  // 169.254.0.0/16
  const parts = lower.split(".");
  if (first === 169 && parts.length >= 2) {
    const second = Number.parseInt(parts[1], 10);
    if (second === 254) return "linklocal";
  }

  // 172.16.0.0/12
  if (first === 172 && parts.length >= 2) {
    const second = Number.parseInt(parts[1], 10);
    if (second >= 16 && second <= 31) return "rfc1918";
  }

  // 192.168.0.0/16
  if (first === 192 && parts.length >= 2) {
    const second = Number.parseInt(parts[1], 10);
    if (second === 168) return "rfc1918";
  }

  // 100.64.0.0/10 (CGNAT / shared internal cloud networks)
  if (first === 100 && parts.length >= 2) {
    const second = Number.parseInt(parts[1], 10);
    if (second >= 64 && second <= 127) return "rfc1918";
  }

  return null;
}

/** Throw unless `url` is a parseable http(s) URL. */
function assertHttpScheme(url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `SSRF guard: blocked non-http(s) scheme "${parsed.protocol}" in URL "${url}"`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("SSRF guard")) throw err;
    throw new Error(`SSRF guard: invalid URL "${url}"`);
  }
}

/**
 * Throw if `url` resolves to a private / loopback / link-local / metadata
 * address. Checks the literal hostname only (no DNS). Opt out with
 * DIRGHA_ALLOW_PRIVATE_FETCH=1.
 *
 * @throws Error if the URL targets a blocked address.
 */
export function assertSafeFetchUrl(url: string): void {
  if (process.env.DIRGHA_ALLOW_PRIVATE_FETCH === "1") return;

  const hostname = parseHostname(url);
  if (hostname === null) {
    throw new Error(`SSRF guard: cannot parse URL "${url}"`);
  }

  assertHttpScheme(url);

  // Check well-known hostnames & cloud metadata hostnames
  const lowerHost = hostname.toLowerCase();
  if (
    LOCAL_HOSTNAMES.has(lowerHost) ||
    lowerHost === "metadata.google.internal" ||
    lowerHost.endsWith(".localhost")
  ) {
    throw new Error(
      `SSRF guard: blocked fetch to loopback/metadata address "${hostname}" (set DIRGHA_ALLOW_PRIVATE_FETCH=1 to override)`,
    );
  }

  // Check IP ranges
  const classification = classifyIp(hostname);
  if (classification !== null) {
    throw new Error(
      `SSRF guard: blocked fetch to ${CLASSIFICATION_LABELS[classification] ?? classification} address "${hostname}" (set DIRGHA_ALLOW_PRIVATE_FETCH=1 to override)`,
    );
  }
}

/**
 * True when the hostname looks like a raw IPv4 or IPv6 address.
 */
function isLiteralIp(hostname: string): boolean {
  if (hostname.startsWith("[")) return true;
  if (hostname.includes(":")) return true;
  return /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
}

/**
 * Async variant that additionally resolves the hostname via DNS and
 * re-runs the private/loopback/link-local/RFC1918/IPv6 checks against
 * EVERY resolved address. Rejects if any resolved address is private,
 * if DNS resolution fails, or if the resolver returns an empty answer
 * (fail-closed).
 *
 * Callers MUST also use `redirect: 'manual'` on their fetch call, OR
 * re-validate the final URL after redirects — otherwise a 301 to a
 * private address can bypass this guard. Prefer `resolveSafeFetchTarget`
 * over this function when the caller is about to dial the host: it
 * returns the validated addresses so the socket can be pinned and the
 * connect-time resolution cannot rebind.
 *
 * @throws Error if the URL or any resolved address targets a blocked address.
 */
export type DnsLookupFn = (
  hostname: string,
  options?: { all?: boolean; family?: number },
) => Promise<Array<{ address: string; family: number }>>;

/**
 * The result of validating an outbound URL: the hostname to keep for TLS SNI
 * and the HTTP `Host` header, plus the addresses a connector is allowed to
 * dial. Every address in `addresses` has passed the private/loopback/metadata
 * classification.
 */
export interface SafeFetchTarget {
  hostname: string;
  addresses: Array<{ address: string; family: number }>;
}

function resolveLookupFn(lookupOrOpts: DnsLookupFn | { lookupFn?: DnsLookupFn }): DnsLookupFn {
  if (typeof lookupOrOpts === "function") return lookupOrOpts;
  return lookupOrOpts.lookupFn ?? (lookup as unknown as DnsLookupFn);
}

/** Resolve a hostname, failing closed with a clear message on any resolver error. */
async function safeLookup(
  hostname: string,
  lookupFn: DnsLookupFn,
): Promise<Array<{ address: string; family: number }>> {
  try {
    const addresses = await lookupFn(hostname, { all: true, family: 0 });
    return Array.isArray(addresses) ? addresses : [];
  } catch (err) {
    // Fail-closed on DNS resolution failure so an attacker cannot bypass
    // checks via transient/split-horizon DNS errors.
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `SSRF guard: DNS resolution failed for "${hostname}" (${msg}); refusing outbound fetch fail-closed`,
    );
  }
}

/** The validated target for a literal IP that already passed the sync guard. */
function literalTarget(hostname: string): SafeFetchTarget {
  const raw = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return { hostname, addresses: [{ address: raw, family: raw.includes(":") ? 6 : 4 }] };
}

/** Throw when a resolved address is private/loopback/link-local/metadata. */
function throwIfPrivateAddress(address: string, hostname: string): void {
  const classification = classifyIp(address);
  if (classification === null) return;
  const label = CLASSIFICATION_LABELS[classification] ?? classification;
  throw new Error(
    `SSRF guard: DNS-resolved address ${address} is ${label} for hostname "${hostname}" (set DIRGHA_ALLOW_PRIVATE_FETCH=1 to override)`,
  );
}

/**
 * Validate an outbound URL and return the hostname plus the addresses a
 * connector may dial. Fails closed when the URL is unparseable or not http(s),
 * the hostname is a known loopback/metadata name, any resolved address is
 * private/loopback/link-local/metadata, the resolver throws, or the resolver
 * returns an empty answer list (a hostname that resolves to nothing must not be
 * treated as safe). The opt-out `DIRGHA_ALLOW_PRIVATE_FETCH=1` skips the private
 * classification but still resolves, so a caller can pin the socket.
 *
 * `hostname` is what the caller keeps for TLS SNI and the `Host` header;
 * `addresses` is what the socket must be pinned to, so a connect-time
 * re-resolution cannot rebind to a private address.
 *
 * @throws Error when the target cannot be proven safe.
 */
export interface SafeFetchResolveOptions {
  lookupFn?: DnsLookupFn;
  /**
   * An explicit, trusted policy decision to allow private/loopback targets.
   * Never set this from an untrusted request body. It is OR-ed with the
   * process-wide `DIRGHA_ALLOW_PRIVATE_FETCH=1` override.
   */
  allowPrivate?: boolean;
}

export async function resolveSafeFetchTarget(
  url: string,
  lookupOrOpts: DnsLookupFn | SafeFetchResolveOptions = lookup as unknown as DnsLookupFn,
): Promise<SafeFetchTarget> {
  const allowPrivate =
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH === "1" ||
    (typeof lookupOrOpts === "object" && lookupOrOpts !== null && lookupOrOpts.allowPrivate === true);

  if (allowPrivate) {
    // Policy explicitly allows private fetch: still parse and resolve so the
    // caller can pin the socket, but skip the private classification.
    const hostname = parseHostname(url);
    if (hostname === null) throw new Error(`SSRF guard: cannot parse URL "${url}"`);
    assertHttpScheme(url);
    if (isLiteralIp(hostname)) return literalTarget(hostname);
    const addresses = await safeLookup(hostname, resolveLookupFn(lookupOrOpts));
    if (addresses.length === 0) {
      throw new Error(
        `SSRF guard: DNS resolution returned no addresses for "${hostname}"; refusing outbound fetch fail-closed`,
      );
    }
    return { hostname, addresses };
  }

  // Sync fast-path first (catches literal IPs + known hostnames immediately).
  assertSafeFetchUrl(url);

  const hostname = parseHostname(url);
  if (hostname === null) throw new Error(`SSRF guard: cannot parse URL "${url}"`);
  if (isLiteralIp(hostname)) return literalTarget(hostname);

  const addresses = await safeLookup(hostname, resolveLookupFn(lookupOrOpts));
  if (addresses.length === 0) {
    throw new Error(
      `SSRF guard: DNS resolution returned no addresses for "${hostname}"; refusing outbound fetch fail-closed`,
    );
  }
  for (const addr of addresses) throwIfPrivateAddress(addr.address, hostname);
  return { hostname, addresses };
}

/**
 * Compatibility wrapper: validate the URL and discard the addresses. Kept so
 * existing callers keep their signature; new callers that are about to dial the
 * host should use {@link resolveSafeFetchTarget}.
 */
export async function assertSafeFetchUrlAsync(
  url: string,
  lookupOrOpts: DnsLookupFn | { lookupFn?: DnsLookupFn } = lookup as unknown as DnsLookupFn,
): Promise<void> {
  if (process.env.DIRGHA_ALLOW_PRIVATE_FETCH === "1") return;
  await resolveSafeFetchTarget(url, lookupOrOpts);
}
