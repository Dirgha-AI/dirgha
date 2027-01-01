/**
 * MCP transport. Supports stdio (spawn subprocess, JSON-RPC over
 * stdin/stdout) for local servers. Remote HTTP/SSE transport can be
 * added later by implementing the same Transport interface.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { IncomingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";
import { safeEnvironment } from "../utils/env.js";
import { resolveSafeFetchTarget, type DnsLookupFn } from "../utils/url-guard.js";
import {
  isRedirectStatus,
  safeFetchStream,
  type SafeFetchStreamResponse,
  type StreamConnectorFn,
} from "../utils/safe-fetch.js";

export interface Transport {
  send(message: unknown): Promise<void>;
  onMessage(handler: (message: unknown) => void): void;
  /** Subscribe to transport-level close (server crash, pipe broken, etc.). */
  onClose?(handler: () => void): void;
  close(): Promise<void>;
}

/** Default cap for one stdio line, SSE event or HTTP response body. */
export const MCP_STREAM_MAX_BYTES = 1_048_576;

export interface StdioTransportOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Maximum bytes per JSON-RPC line; an oversized line kills the child. */
  maxLineBytes?: number;
}

export class StdioTransport implements Transport {
  private child: ChildProcess | null = null;
  private handlers: Array<(message: unknown) => void> = [];
  private closeHandlers: Array<() => void> = [];
  private buffer = "";
  private closedByUser = false;
  private respawnTimes: number[] = [];
  private closeNotified = false;
  private closePromise: Promise<void> | undefined;
  private ready: Promise<void>;
  private readonly maxLineBytes: number;

  constructor(private opts: StdioTransportOptions) {
    this.maxLineBytes = opts.maxLineBytes ?? MCP_STREAM_MAX_BYTES;
    this.ready = this.start();
  }

  private start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const child = spawn(this.opts.command, this.opts.args ?? [], {
          env: { ...safeEnvironment(), ...this.opts.env },
          cwd: this.opts.cwd,
          stdio: ["pipe", "pipe", "pipe"],
        });
        this.child = child;
        if (!child.stdout || !child.stdin) {
          reject(
            new Error(`MCP server ${this.opts.command} stdio is not piped`),
          );
          return;
        }
        child.stdout.on("data", (buf: Buffer) => this.onData(buf));
        child.stderr.on("data", (buf: Buffer) => {
          process.stderr.write(
            `[mcp:${this.opts.command}] ${buf.toString("utf8")}`,
          );
        });
        child.stdin.on("error", () => {
          /* swallow EPIPE / ECONNRESET */
        });
        child.on("error", (err) => {
          // A spawn failure has no child to reap and need not emit `exit`.
          // Clear the handle so loader cleanup cannot wait for that event.
          if (child.pid === undefined) {
            if (this.child === child) this.child = null;
            child.stdout?.destroy();
            child.stderr?.destroy();
            if (this.closedByUser) this.notifyClosed();
          }
          reject(err);
        });
        child.on("exit", () => {
          this.child = null;
          if (this.closedByUser) {
            this.notifyClosed();
            return;
          }
          const now = Date.now();
          this.respawnTimes = this.respawnTimes.filter((t) => now - t < 60_000);
          if (this.respawnTimes.length >= 3) {
            process.stderr.write(`[mcp:${this.opts.command}] exceeded respawn limit; marking dead\n`);
            this.notifyClosed();
            return;
          }
          this.respawnTimes.push(now);
          process.stderr.write(`[mcp:${this.opts.command}] crashed; respawning (attempt ${this.respawnTimes.length})\n`);
          this.ready = this.start();
        });
        child.on("spawn", () => resolve());
      } catch (err) {
        reject(err);
      }
    });
  }

  private onData(buf: Buffer): void {
    this.buffer += buf.toString("utf8");
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trimEnd();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.length > this.maxLineBytes) {
        this.abortOversized();
        return;
      }
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        for (const h of this.handlers) h(parsed);
      } catch {
        /* skip malformed */
      }
    }
    // A newline-free stream is bounded here, not left to grow.
    if (this.buffer.length > this.maxLineBytes) this.abortOversized();
  }

  /** Kill a child that exceeded the line bound and do not respawn it. */
  private abortOversized(): void {
    this.buffer = "";
    this.closedByUser = true;
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    this.notifyClosed();
  }

  async send(message: unknown): Promise<void> {
    await this.ready;
    if (!this.child || !this.child.stdin)
      throw new Error("Transport is closed");
    await new Promise<void>((resolve, reject) => {
      (this.child as ChildProcess).stdin!.write(
        JSON.stringify(message) + "\n",
        (err) => (err ? reject(err) : resolve()),
      );
    });
  }

  onMessage(handler: (message: unknown) => void): void {
    this.handlers.push(handler);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  private notifyClosed(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.closeHandlers) cb();
  }

  close(): Promise<void> {
    this.closedByUser = true;
    this.closePromise ??= this.closeChild();
    return this.closePromise;
  }

  private async closeChild(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.notifyClosed();
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      this.notifyClosed();
      return;
    }
    // A kill request is not shutdown evidence. Give stdin first, then SIGTERM
    // and SIGKILL; resolve only after this exact child has actually exited.
    await new Promise<void>((resolve) => {
      let sigterm: NodeJS.Timeout | undefined;
      let sigkill: NodeJS.Timeout | undefined;
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (sigterm) clearTimeout(sigterm);
        if (sigkill) clearTimeout(sigkill);
        child.off("exit", finish);
        child.off("error", onError);
        if (this.child === child) this.child = null;
        resolve();
      };
      const onError = (): void => {
        if (child.pid === undefined) finish();
      };
      child.once("exit", finish);
      child.on("error", onError);
      child.stdin?.end();
      sigterm = setTimeout(() => child.kill("SIGTERM"), 50);
      sigkill = setTimeout(() => child.kill("SIGKILL"), 250);
      // Keep the shutdown driver alive while a child ignores both stdin EOF
      // and SIGTERM. An unref'd timer cannot guarantee a bounded close.
    });
    child.stdout?.destroy();
    child.stderr?.destroy();
    this.notifyClosed();
  }
}

export interface HttpTransportOptions {
  /** MCP server endpoint, e.g. https://mcp.example.com/v1 */
  url: string;
  /** Static bearer token / API key. Mutually exclusive with `bearerProvider`. */
  bearerToken?: string;
  /**
   * Async bearer-token provider. Called before every request so OAuth
   * tokens can refresh without recreating the transport. Cache the
   * token inside the callback and only re-mint on expiry.
   */
  bearerProvider?: () => Promise<string | undefined> | string | undefined;
  /** Extra headers (Origin, X-Project, etc.). */
  headers?: Record<string, string>;
  /** Per-request timeout in ms. Default 60s. */
  timeoutMs?: number;
  /**
   * Explicit, trusted policy: allow a *non-loopback* private target. Default
   * false. Loopback MCP servers are always allowed (they are the common local
   * case); this only widens it to RFC1918/link-local, which must never be set
   * from an untrusted request body.
   */
  allowPrivate?: boolean;
  /** Injected streaming connector (tests). Defaults to a pinned http/https dial. */
  streamConnector?: StreamConnectorFn;
  /** Injected DNS resolver (tests). */
  lookupFn?: DnsLookupFn;
  /** Maximum bytes buffered for one HTTP response body or SSE stream. */
  maxResponseBytes?: number;
}

/** Loopback hostnames a local MCP server may legitimately use. */
const LOCAL_MCP_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "127.1"]);

/**
 * True when `url` names a loopback destination. `0.0.0.0` is a *bind* address,
 * not a destination, so it is deliberately not treated as local. This is the
 * single named policy that allows an otherwise-blocked private MCP target; the
 * transport still dials the pinned address, so a rebinding answer cannot move
 * the connection off loopback.
 */
export function classifyLocalMcpTarget(url: string | URL): boolean {
  let host: string;
  try {
    host = (typeof url === "string" ? new URL(url) : url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "0.0.0.0" || host === "[::]") return false;
  return LOCAL_MCP_HOSTS.has(host) || host.startsWith("127.");
}

/** First value of a possibly-repeated response header. */
function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Drain a response stream to a UTF-8 string, refusing oversized bodies. */
async function readStreamText(stream: Readable, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.from(chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new Error("MCP HTTP response exceeded its size limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * HTTP transport for remote MCP servers using the streamable-HTTP
 * variant (POST per request, response is `text/event-stream` SSE).
 *
 * The send() method:
 *   - posts the JSON-RPC envelope to `${url}/messages` (or just `url`)
 *   - reads the response body as SSE; every `data:` line that parses
 *     to JSON is fanned out to handlers (notifications + the
 *     correlated response come through the same channel).
 *
 * Notifications (server-initiated `tools/list_changed`, etc.) arrive
 * on the response stream of the most recent client request, which is
 * the canonical pattern for streamable-HTTP MCP — no separate WS
 * connection.
 */
export class HttpTransport implements Transport {
  private handlers: Array<(message: unknown) => void> = [];
  private closed = false;
  private sessionId: string | null = null;

  constructor(private opts: HttpTransportOptions) {}

  private get maxResponseBytes(): number {
    return this.opts.maxResponseBytes ?? MCP_STREAM_MAX_BYTES;
  }

  private emitSseBlock(block: string): void {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        const parsed: unknown = JSON.parse(payload);
        for (const h of this.handlers) h(parsed);
      } catch {
        /* skip non-JSON SSE comments */
      }
    }
  }

  async send(message: unknown): Promise<void> {
    if (this.closed) throw new Error("HttpTransport is closed");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.opts.headers ?? {}),
    };
    if (this.sessionId && !headers["mcp-session-id"]) {
      headers["mcp-session-id"] = this.sessionId;
    }
    // Token resolution: bearerProvider beats bearerToken so OAuth
    // refresh paths keep working when the static option is also set.
    const token = this.opts.bearerProvider
      ? await Promise.resolve(this.opts.bearerProvider())
      : this.opts.bearerToken;
    if (token) headers.Authorization = `Bearer ${token}`;

    const ac = new AbortController();
    const timeoutMs = this.opts.timeoutMs ?? 60_000;
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let resp: SafeFetchStreamResponse;
    try {
      // Loopback is the one named policy that allows a private MCP target. Any
      // other non-public target is refused by the guard unless the caller made
      // an explicit allowPrivate decision. Either way we resolve once and dial
      // the validated address, so a second resolution cannot rebind.
      const local = classifyLocalMcpTarget(this.opts.url);
      const target = await resolveSafeFetchTarget(this.opts.url, {
        ...(this.opts.lookupFn ? { lookupFn: this.opts.lookupFn } : {}),
        allowPrivate: local || this.opts.allowPrivate === true,
      });
      resp = await safeFetchStream(this.opts.url, target, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        signal: ac.signal,
        timeoutMs,
        ...(this.opts.streamConnector ? { streamConnector: this.opts.streamConnector } : {}),
      });
    } finally {
      clearTimeout(timer);
    }

    if (isRedirectStatus(resp.status)) {
      resp.stream.destroy();
      throw new Error(
        `MCP HTTP refused redirect (${resp.status}${resp.location ? ` -> ${resp.location}` : ""})`,
      );
    }
    if (resp.status < 200 || resp.status >= 300) {
      const text = await readStreamText(resp.stream, this.maxResponseBytes).catch(
        () => "",
      );
      throw new Error(`MCP HTTP ${resp.status}: ${text}`);
    }

    const nextSessionId = headerValue(resp.headers, "mcp-session-id");
    if (nextSessionId) {
      this.sessionId = nextSessionId;
    }

    const ctype = headerValue(resp.headers, "content-type") ?? "";
    if (ctype.includes("application/json")) {
      const body = JSON.parse(
        await readStreamText(resp.stream, this.maxResponseBytes),
      );
      for (const h of this.handlers) h(body);
      return;
    }
    if (ctype.includes("text/event-stream")) {
      // Parse SSE: each block is `event: foo\ndata: {...}\n\n`.
      // Normalize CRLF and flush any trailing data block at EOF (e.g. Exa MCP).
      const decoder = new TextDecoder();
      const max = this.maxResponseBytes;
      let total = 0;
      let buf = "";
      for await (const chunk of resp.stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
        total += bytes;
        if (total > max) {
          resp.stream.destroy();
          throw new Error("MCP HTTP response exceeded its size limit");
        }
        buf += decoder.decode(chunk as Buffer, { stream: true }).replace(/\r\n/g, "\n");
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          this.emitSseBlock(block);
        }
      }
      if (buf.trim().length > 0) {
        this.emitSseBlock(buf);
      }
      return;
    }
    resp.stream.destroy();
    throw new Error(`MCP HTTP unexpected content-type: ${ctype}`);
  }

  onMessage(handler: (message: unknown) => void): void {
    this.handlers.push(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sessionId = null;
    this.handlers = [];
  }
}
