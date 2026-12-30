/**
 * SIEM delivery sinks: HTTPS webhook (JSON or CEF) and RFC 5424 syslog over
 * TCP, UDP or TLS.
 *
 * Delivery returns a classified result instead of throwing: a 2xx is an ack,
 * a 429/5xx/network error is retryable (the checkpoint stays put and the next
 * flush retries the same batch), and any other 4xx or a 3xx redirect is
 * permanent (the batch is dead-lettered for operator replay). Redirects are
 * never followed, and the connection goes only to the addresses the SSRF
 * policy validated (`SinkTarget.addresses`), never a second DNS lookup. The
 * exact bytes sent are the bytes the optional HMAC signature covers.
 */

import { createHmac } from "node:crypto";
import { request as httpRequest, type ClientRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP, type LookupFunction } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { createSocket } from "node:dgram";
import { formatBatch, formatSyslogRfc5424, frameOctetCounting, type SiemEvent } from "./schema.ts";

export interface DeliveryResult {
  ok: boolean;
  retryable: boolean;
  error?: string;
  status?: number;
}

export interface SinkTarget {
  sinkType: "webhook" | "syslog";
  format: "json" | "cef";
  url: string | null;
  host: string | null;
  port: number | null;
  transport: "tcp" | "udp" | "tls" | null;
  /** Decrypted HMAC secret for webhook signatures; null when unsigned. */
  secret: string | null;
  timeoutMs: number;
  /**
   * Addresses validated by the SSRF policy. When present, delivery resolves
   * the hostname only through this list (no second OS lookup), so a DNS
   * answer that changes between the policy check and the connection cannot
   * redirect the batch to an internal address.
   */
  addresses?: string[];
}

export function signSiemBody(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

/** Resolve a hostname to the already-validated addresses only. */
function pinnedLookup(addresses: string[]): LookupFunction {
  const entries = addresses.map((address) => ({
    address,
    family: isIP(address) === 6 ? 6 : 4,
  }));
  return ((hostname: string, options: { all?: boolean; family?: number | string }, callback: (error: Error | null, address: unknown, family?: number) => void): void => {
    const requested = options?.family;
    const family =
      requested === 6 || requested === "IPv6"
        ? 6
        : requested === 4 || requested === "IPv4"
          ? 4
          : undefined;
    const candidates = family ? entries.filter((entry) => entry.family === family) : entries;
    if (candidates.length === 0) {
      callback(new Error(`no validated address for ${hostname}`), "");
      return;
    }
    const first = candidates[0] as { address: string; family: number };
    if (options?.all) callback(null, candidates);
    else callback(null, first.address, first.family);
  }) as LookupFunction;
}

function classifyWebhookStatus(status: number): DeliveryResult {
  if (status >= 200 && status < 300) return { ok: true, retryable: false, status };
  if (status >= 300 && status < 400) {
    // A redirect would send the signed batch to a destination the SSRF
    // policy never checked, so it is a permanent refusal, not a retry.
    return {
      ok: false,
      retryable: false,
      status,
      error: `webhook returned HTTP ${status}; redirects are not followed`,
    };
  }
  const retryable = status === 429 || status >= 500;
  return {
    ok: false,
    retryable,
    status,
    error: `webhook returned HTTP ${status}`,
  };
}

function deliverWebhookRequest(
  url: string,
  headers: Record<string, string>,
  body: string,
  addresses: string[],
  signal: AbortSignal,
): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DeliveryResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      finish({ ok: false, retryable: false, error: "webhook sink has an invalid url" });
      return;
    }
    const options: RequestOptions = {
      method: "POST",
      headers: { ...headers, "content-length": String(Buffer.byteLength(body, "utf8")) },
      signal,
      lookup: pinnedLookup(addresses),
    };
    let request: ClientRequest;
    try {
      const send = parsed.protocol === "https:" ? httpsRequest : httpRequest;
      request = send(parsed, options, (response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        finish(classifyWebhookStatus(status));
      });
    } catch (error) {
      finish({
        ok: false,
        retryable: true,
        error: `webhook delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    request.on("error", (error: Error) => {
      finish({ ok: false, retryable: true, error: `webhook delivery failed: ${error.message}` });
    });
    request.end(body);
  });
}

async function deliverWebhook(
  target: SinkTarget,
  events: SiemEvent[],
  workspaceId: string,
  addresses: string[],
  fetchImpl?: typeof fetch,
): Promise<DeliveryResult> {
  if (!target.url) return { ok: false, retryable: false, error: "webhook sink has no url" };
  const formatted = formatBatch(events, target.format, workspaceId);
  const headers: Record<string, string> = {
    "content-type": formatted.contentType,
    "user-agent": "dirgha-siem/1",
    "x-dirgha-workspace": workspaceId,
    "x-dirgha-format": target.format,
    "x-dirgha-event-count": String(events.length),
    "x-dirgha-batch-id": events[0]?.id ?? "empty",
  };
  if (target.secret) headers["x-dirgha-signature"] = signSiemBody(formatted.body, target.secret);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), target.timeoutMs);
  try {
    if (fetchImpl) {
      const response = await fetchImpl(target.url, {
        method: "POST",
        headers,
        body: formatted.body,
        signal: controller.signal,
        redirect: "manual",
      });
      return classifyWebhookStatus(response.status);
    }
    return await deliverWebhookRequest(target.url, headers, formatted.body, addresses, controller.signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, retryable: true, error: `webhook delivery failed: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

function deliverTcp(
  host: string,
  port: number,
  messages: string[],
  timeoutMs: number,
  useTls: boolean,
  addresses: string[],
): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DeliveryResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const socket = useTls
      ? tlsConnect({
          host,
          port,
          lookup: pinnedLookup(addresses),
          // SNI/certificate verification stays on the hostname; an IP literal
          // must not be sent as SNI (RFC 6066, Node DEP0123).
          ...(isIP(host) === 0 ? { servername: host } : {}),
        })
      : netConnect({ host, port, lookup: pinnedLookup(addresses) });
    const timer = setTimeout(() => finish({ ok: false, retryable: true, error: "syslog delivery timed out" }), timeoutMs);
    socket.once("error", (error: Error) => {
      finish({ ok: false, retryable: true, error: `syslog delivery failed: ${error.message}` });
    });
    socket.once(useTls ? "secureConnect" : "connect", () => {
      const payload = Buffer.concat(messages.map((message) => frameOctetCounting(message)));
      socket.write(payload, (error?: Error | null) => {
        if (error) {
          finish({ ok: false, retryable: true, error: `syslog write failed: ${error.message}` });
          return;
        }
        socket.end(() => finish({ ok: true, retryable: false }));
      });
    });
  });
}

function deliverUdp(
  host: string,
  port: number,
  messages: string[],
  timeoutMs: number,
  addresses: string[],
): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    let settled = false;
    // Prefer an IPv4 answer when both families were validated: a UDP socket
    // cannot fall through between families the way TCP's happy eyeballs does.
    const targetHost = addresses.find((address) => isIP(address) === 4) ?? addresses[0] ?? host;
    const socket = createSocket(isIP(targetHost) === 6 ? "udp6" : "udp4");
    const finish = (result: DeliveryResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, retryable: true, error: "syslog delivery timed out" }), timeoutMs);
    socket.once("error", (error: Error) => {
      finish({ ok: false, retryable: true, error: `syslog delivery failed: ${error.message}` });
    });
    let remaining = messages.length;
    for (const message of messages) {
      socket.send(Buffer.from(message, "utf8"), port, targetHost, (error) => {
        if (error) {
          finish({ ok: false, retryable: true, error: `syslog send failed: ${error.message}` });
          return;
        }
        remaining -= 1;
        if (remaining === 0) finish({ ok: true, retryable: false });
      });
    }
  });
}

async function deliverSyslog(
  target: SinkTarget,
  events: SiemEvent[],
  addresses: string[],
): Promise<DeliveryResult> {
  if (!target.host || !target.port) return { ok: false, retryable: false, error: "syslog sink has no host/port" };
  const messages = events.map((event) => formatSyslogRfc5424(event, { format: target.format }));
  const transport = target.transport ?? "tcp";
  if (transport === "udp") return deliverUdp(target.host, target.port, messages, target.timeoutMs, addresses);
  return deliverTcp(target.host, target.port, messages, target.timeoutMs, transport === "tls", addresses);
}

export async function deliverBatch(
  target: SinkTarget,
  events: SiemEvent[],
  workspaceId: string,
  fetchImpl?: typeof fetch,
): Promise<DeliveryResult> {
  if (events.length === 0) return { ok: true, retryable: false };
  const addresses = (target.addresses ?? []).filter((address) => isIP(address) !== 0);
  // Never fall back to a fresh DNS lookup: a caller that did not pass the
  // validated addresses would silently lose the rebinding protection. Only an
  // injected fetch (tests, custom transports) may deliver without them.
  if (addresses.length === 0 && (target.sinkType === "syslog" || !fetchImpl)) {
    return { ok: false, retryable: false, error: "SIEM destination was not validated; refusing to deliver" };
  }
  if (target.sinkType === "webhook") return deliverWebhook(target, events, workspaceId, addresses, fetchImpl);
  return deliverSyslog(target, events, addresses);
}
