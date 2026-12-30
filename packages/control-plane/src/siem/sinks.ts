/**
 * SIEM delivery sinks: HTTPS webhook (JSON or CEF) and RFC 5424 syslog over
 * TCP, UDP or TLS.
 *
 * Delivery returns a classified result instead of throwing: a 2xx is an ack,
 * a 429/5xx/network error is retryable (the checkpoint stays put and the next
 * flush retries the same batch), and any other 4xx is permanent (the batch is
 * dead-lettered for operator replay). The exact bytes sent are the bytes the
 * optional HMAC signature covers.
 */

import { createHmac } from "node:crypto";
import { connect as netConnect } from "node:net";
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
}

export function signSiemBody(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

async function deliverWebhook(
  target: SinkTarget,
  events: SiemEvent[],
  workspaceId: string,
  fetchImpl: typeof fetch,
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
    const response = await fetchImpl(target.url, {
      method: "POST",
      headers,
      body: formatted.body,
      signal: controller.signal,
    });
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, retryable: false, status: response.status };
    }
    const retryable = response.status === 429 || response.status >= 500;
    return {
      ok: false,
      retryable,
      status: response.status,
      error: `webhook returned HTTP ${response.status}`,
    };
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
      ? tlsConnect({ host, port, servername: host })
      : netConnect({ host, port });
    const timer = setTimeout(() => finish({ ok: false, retryable: true, error: "syslog delivery timed out" }), timeoutMs);
    socket.once("error", (error: Error) => {
      finish({ ok: false, retryable: true, error: `syslog delivery failed: ${error.message}` });
    });
    socket.once("connect", () => {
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

function deliverUdp(host: string, port: number, messages: string[], timeoutMs: number): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createSocket("udp4");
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
      socket.send(Buffer.from(message, "utf8"), port, host, (error) => {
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

async function deliverSyslog(target: SinkTarget, events: SiemEvent[]): Promise<DeliveryResult> {
  if (!target.host || !target.port) return { ok: false, retryable: false, error: "syslog sink has no host/port" };
  const messages = events.map((event) => formatSyslogRfc5424(event, { format: target.format }));
  const transport = target.transport ?? "tcp";
  if (transport === "udp") return deliverUdp(target.host, target.port, messages, target.timeoutMs);
  return deliverTcp(target.host, target.port, messages, target.timeoutMs, transport === "tls");
}

export async function deliverBatch(
  target: SinkTarget,
  events: SiemEvent[],
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DeliveryResult> {
  if (events.length === 0) return { ok: true, retryable: false };
  if (target.sinkType === "webhook") return deliverWebhook(target, events, workspaceId, fetchImpl);
  return deliverSyslog(target, events);
}
