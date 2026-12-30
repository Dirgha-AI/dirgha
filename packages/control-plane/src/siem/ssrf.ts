/**
 * SIEM destination policy: an SSRF allowlist checked when a sink is configured
 * and again before every delivery.
 *
 * Defaults are fail-closed for internal targets: loopback, private, link-local
 * (including the cloud metadata address 169.254.169.254), CGNAT, multicast and
 * reserved addresses are refused unless the host is named in
 * `DIRGHA_SIEM_ALLOWED_HOSTS` (hostname, IP literal or CIDR) or
 * `DIRGHA_SIEM_ALLOW_PRIVATE_NETWORK=1` is set for a local collector. Public
 * destinations must use HTTPS (webhook) or TLS (syslog); plain HTTP/TCP/UDP is
 * only allowed for loopback or private destinations the operator allowed.
 *
 * Hostnames are resolved before delivery and every answer is checked, so a
 * DNS record that changes to an internal address after configuration is
 * refused instead of followed. The validated addresses are returned so the
 * caller can pin the delivery connection to them. Link-local and reserved
 * answers are refused unless the resolved IP/CIDR itself is allowlisted, even
 * when the hostname is.
 */

import { isIP } from "node:net";
import { ApiError } from "../http/errors.ts";

export interface SiemDestinationPolicy {
  /** Hostnames, IP literals or CIDR ranges allowed to receive exports. */
  allowedHosts: string[];
  /** Allow loopback/private destinations without naming them in allowedHosts. */
  allowPrivateNetwork: boolean;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

export async function defaultHostLookup(hostname: string): Promise<ResolvedAddress[]> {
  const dns = await import("node:dns/promises");
  return dns.lookup(hostname, { all: true, verbatim: true });
}

export type AddressClass = "public" | "loopback" | "private" | "link_local" | "reserved";

export function normalizeHostname(hostname: string): string {
  let normalized = hostname.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.slice(1, -1);
  const zone = normalized.indexOf("%");
  if (zone !== -1) normalized = normalized.slice(0, zone);
  if (isIP(normalized) === 6) {
    try {
      normalized = new URL(`http://[${normalized}]`).hostname.replace(/^\[|\]$/g, "");
    } catch {
      // Keep the original value; classification will treat it as non-public.
    }
  }
  return isIP(normalized) === 4 ? normalized : normalized.replace(/\.$/, "");
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function expandIpv6(host: string): number[] | null {
  let raw = host;
  const zone = raw.indexOf("%");
  if (zone !== -1) raw = raw.slice(0, zone);
  if (isIP(raw) !== 6) return null;
  const lastColon = raw.lastIndexOf(":");
  const last = raw.slice(lastColon + 1);
  if (last.includes(".")) {
    const octets = parseIpv4(last);
    if (!octets) return null;
    const high = ((octets[0] as number) << 8) | (octets[1] as number);
    const low = ((octets[2] as number) << 8) | (octets[3] as number);
    raw = `${raw.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const left = parseGroups(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseGroups(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function classifyIpv4(octets: number[]): AddressClass {
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 127) return "loopback";
  if (a === 0) return "reserved";
  if (a === 169 && b === 254) return "link_local";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private";
  if (a === 192 && b === 0 && c === 0) return "reserved";
  if (a === 192 && b === 0 && c === 2) return "reserved";
  if (a === 198 && b === 51 && c === 100) return "reserved";
  if (a === 203 && b === 0 && c === 113) return "reserved";
  if (a === 198 && (b === 18 || b === 19)) return "reserved";
  if (a >= 224) return "reserved";
  return "public";
}

function classifyIpv6(hextets: number[]): AddressClass {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [number, number, number, number, number, number, number, number];
  if (hextets.every((value) => value === 0)) return "reserved";
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) return "loopback";
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return classifyIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
  }
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return "reserved";
  if (h0 === 0x2002) return classifyIpv4([h1 >> 8, h1 & 0xff, h2 >> 8, h2 & 0xff]);
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return classifyIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
  }
  if ((h0 & 0xfe00) === 0xfc00) return "private";
  if ((h0 & 0xffc0) === 0xfe80) return "link_local";
  if ((h0 & 0xffc0) === 0xfec0) return "private";
  if ((h0 & 0xff00) === 0xff00) return "reserved";
  if (h0 === 0x2001 && h1 === 0x0db8) return "reserved";
  return "public";
}

export function classifyAddress(address: string): AddressClass {
  const normalized = normalizeHostname(address);
  const ipv4 = parseIpv4(normalized);
  if (ipv4) return classifyIpv4(ipv4);
  if (isIP(normalized) === 6) {
    const hextets = expandIpv6(normalized);
    return hextets ? classifyIpv6(hextets) : "reserved";
  }
  return "reserved";
}

export function classifyHostname(hostname: string): AddressClass {
  const normalized = normalizeHostname(hostname);
  if (isIP(normalized) !== 0) return classifyAddress(normalized);
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return "loopback";
  if (normalized.endsWith(".local") || normalized.endsWith(".internal") || !normalized.includes(".")) return "private";
  return "public";
}

/** True when the host is loopback, private, link-local or reserved. */
export function isPrivateNetworkHost(hostname: string): boolean {
  return classifyHostname(hostname) !== "public";
}

export function isValidDestinationHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (normalized.length === 0 || normalized.length > 253) return false;
  if (isIP(normalized) !== 0) return true;
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(normalized);
}

interface ParsedAllowlistEntry {
  kind: "hostname" | "wildcard" | "ip" | "cidr";
  host?: string;
  suffix?: string;
  address?: string;
  family?: 4 | 6;
  prefix?: number;
  network?: bigint;
}

function ipToBigInt(address: string): { family: 4 | 6; value: bigint } | null {
  const normalized = normalizeHostname(address);
  const ipv4 = parseIpv4(normalized);
  if (ipv4) {
    return { family: 4, value: ipv4.reduce((acc, octet) => (acc << 8n) | BigInt(octet), 0n) };
  }
  if (isIP(normalized) === 6) {
    const hextets = expandIpv6(normalized);
    if (!hextets) return null;
    return { family: 6, value: hextets.reduce((acc, hextet) => (acc << 16n) | BigInt(hextet), 0n) };
  }
  return null;
}

function parseAllowlistEntry(raw: string): ParsedAllowlistEntry | null {
  const entry = raw.trim().toLowerCase();
  if (!entry) return null;
  if (entry.includes("/")) {
    const [addressPart, prefixPart, ...rest] = entry.split("/");
    if (rest.length > 0 || !addressPart || !prefixPart || !/^\d{1,3}$/.test(prefixPart)) return null;
    const ip = ipToBigInt(addressPart);
    if (!ip) return null;
    const prefix = Number(prefixPart);
    const bits = ip.family === 4 ? 32 : 128;
    if (prefix < 0 || prefix > bits) return null;
    const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
    return { kind: "cidr", family: ip.family, prefix, network: ip.value & mask };
  }
  if (isIP(normalizeHostname(entry)) !== 0) {
    const ip = ipToBigInt(entry);
    if (!ip) return null;
    return { kind: "ip", address: normalizeHostname(entry), family: ip.family };
  }
  if (entry.startsWith("*.")) {
    const suffix = entry.slice(2);
    if (!isValidDestinationHost(suffix) || isIP(suffix) !== 0) return null;
    return { kind: "wildcard", suffix };
  }
  if (!isValidDestinationHost(entry) || isIP(entry) !== 0) return null;
  return { kind: "hostname", host: normalizeHostname(entry) };
}

/** Validate one `DIRGHA_SIEM_ALLOWED_HOSTS` entry; throws a named error when malformed. */
export function validateSiemAllowlistEntry(raw: string): string {
  const entry = raw.trim().toLowerCase();
  if (!entry || !parseAllowlistEntry(entry)) {
    throw new Error(
      `DIRGHA_SIEM_ALLOWED_HOSTS entry ${JSON.stringify(raw)} is not a hostname, wildcard (*.example.com), IP or CIDR`,
    );
  }
  return entry;
}

function hostMatchesEntry(host: string, entry: ParsedAllowlistEntry): boolean {
  const normalized = normalizeHostname(host);
  if (entry.kind === "hostname") return normalized === entry.host;
  if (entry.kind === "wildcard") return normalized.endsWith(`.${entry.suffix}`);
  const ip = ipToBigInt(normalized);
  if (!ip || ip.family !== entry.family) return false;
  if (entry.kind === "ip") return normalized === entry.address;
  const bits = ip.family === 4 ? 32 : 128;
  const mask = entry.prefix === 0 ? 0n : ((1n << BigInt(entry.prefix as number)) - 1n) << BigInt(bits - (entry.prefix as number));
  return (ip.value & mask) === entry.network;
}

function ipMatchesEntry(address: string, entry: ParsedAllowlistEntry): boolean {
  if (entry.kind !== "ip" && entry.kind !== "cidr") return false;
  return hostMatchesEntry(address, entry);
}

export interface SiemDestination {
  kind: "webhook" | "syslog";
  url?: string | null;
  host?: string | null;
  transport?: "tcp" | "udp" | "tls" | null;
}

export interface DestinationCheckOptions {
  /** Resolve hostnames and check every answer (default true). */
  resolve?: boolean;
  lookup?: HostLookup;
}

export interface DestinationCheckResult {
  host: string;
  addresses: string[];
}

function refused(message: string): ApiError {
  return new ApiError(400, "siem_destination_not_allowed", message);
}

function insecure(message: string): ApiError {
  return new ApiError(400, "siem_destination_insecure", message);
}

/**
 * Enforce the SIEM destination policy. Throws 400 `siem_destination_not_allowed`
 * or `siem_destination_insecure` for policy violations, and 502
 * `siem_destination_unresolvable` when a hostname has no DNS answer.
 */
export async function assertSiemDestinationAllowed(
  policy: SiemDestinationPolicy,
  destination: SiemDestination,
  options: DestinationCheckOptions = {},
): Promise<DestinationCheckResult> {
  let host: string;
  let protocol: string | null = null;
  let transport: string | null = null;
  if (destination.kind === "webhook") {
    if (!destination.url) throw refused("SIEM webhook destination has no url");
    let url: URL;
    try {
      url = new URL(destination.url);
    } catch {
      throw refused("SIEM webhook destination is not a valid URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw refused("SIEM webhook destination must use http or https");
    }
    if (url.username || url.password) {
      throw refused("SIEM webhook destination must not embed credentials");
    }
    protocol = url.protocol;
    host = normalizeHostname(url.hostname);
  } else {
    if (!destination.host) throw refused("SIEM syslog destination has no host");
    host = normalizeHostname(destination.host);
    transport = destination.transport ?? "tcp";
  }
  if (!isValidDestinationHost(host)) throw refused(`SIEM destination host ${JSON.stringify(host)} is not valid`);

  const allowlist = policy.allowedHosts
    .map(parseAllowlistEntry)
    .filter((entry): entry is ParsedAllowlistEntry => entry !== null);
  const hostAllowlisted = allowlist.some((entry) => hostMatchesEntry(host, entry));
  const hostClass = classifyHostname(host);
  const insecureScheme =
    (destination.kind === "webhook" && protocol === "http:") ||
    (destination.kind === "syslog" && transport !== "tls");

  // A public literal IP is known to be public now; a public hostname that the
  // operator explicitly allowlisted is checked against its resolved address
  // below, so an in-VPC hostname with a public-looking name can still use
  // plain HTTP/TCP when it resolves to a private address.
  if (insecureScheme && hostClass === "public" && (isIP(host) !== 0 || !hostAllowlisted)) {
    throw insecure(
      destination.kind === "webhook"
        ? "Public SIEM webhook destinations must use https"
        : "Public SIEM syslog destinations must use tls",
    );
  }

  if (!hostAllowlisted) {
    if (hostClass === "public") {
      // public hostnames and IPs are allowed; resolved answers are checked below
    } else if ((hostClass === "loopback" || hostClass === "private") && policy.allowPrivateNetwork) {
      // operator opted into local/in-VPC collectors
    } else {
      throw refused(
        `SIEM destination ${host} is a ${hostClass} address; add it to DIRGHA_SIEM_ALLOWED_HOSTS or set DIRGHA_SIEM_ALLOW_PRIVATE_NETWORK=1`,
      );
    }
  }

  if (isIP(host) !== 0) {
    return { host, addresses: [host] };
  }
  if (options.resolve === false) {
    return { host, addresses: [] };
  }

  const lookup = options.lookup ?? defaultHostLookup;
  let resolved: ResolvedAddress[];
  try {
    resolved = await lookup(host);
  } catch {
    throw new ApiError(502, "siem_destination_unresolvable", `SIEM destination host ${host} could not be resolved`);
  }
  if (resolved.length === 0) {
    throw new ApiError(502, "siem_destination_unresolvable", `SIEM destination host ${host} resolved to no addresses`);
  }
  const addresses: string[] = [];
  for (const entry of resolved) {
    const address = normalizeHostname(entry.address);
    const addressClass = classifyAddress(address);
    addresses.push(address);
    if (allowlist.some((allowed) => ipMatchesEntry(address, allowed))) continue;
    if (addressClass === "public") {
      if (insecureScheme) {
        throw insecure(
          destination.kind === "webhook"
            ? `SIEM destination ${host} resolves to public address ${address}; use https`
            : `SIEM destination ${host} resolves to public address ${address}; use tls`,
        );
      }
      continue;
    }
    if ((addressClass === "loopback" || addressClass === "private") && (policy.allowPrivateNetwork || hostAllowlisted)) {
      continue;
    }
    throw refused(
      `SIEM destination ${host} resolves to ${address} (${addressClass}); add the address or CIDR to DIRGHA_SIEM_ALLOWED_HOSTS`,
    );
  }
  return { host, addresses };
}
