/**
 * MCP transport. JSON-RPC runs over stdio subprocesses or streamable HTTP.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { IncomingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { safeEnvironment } from "../utils/env.js";
import { resolveSafeFetchTarget, type DnsLookupFn } from "../utils/url-guard.js";
import {
  isRedirectStatus,
  safeFetchStream,
  type SafeFetchStreamResponse,
  type StreamConnectorFn,
} from "../utils/safe-fetch.js";
import { McpError } from "./errors.js";

/** Diagnostics must never take down a stdio transport or corrupt its JSON stream. */
function writeMcpStderr(message: string): void {
  try { process.stderr.write(message); } catch { /* closed/spied diagnostic sink */ }
}

export interface Transport {
  send(message: unknown, timeoutMs?: number): Promise<void>;
  onMessage(handler: (message: unknown) => void): void;
  /** Subscribe to transport-level close (server crash, pipe broken, etc.). */
  onClose?(handler: (reason?: McpError) => void): void;
  close(reason?: McpError): Promise<void>;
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
  /** Maximum bytes retained across all stdout chunks, not merely one parsed line. */
  maxMessageBytes?: number;
  /** Maximum time spent awaiting child exit during close(). */
  shutdownTimeoutMs?: number;
  /** One-shot inspection must not respawn a crashed or exited server. */
  respawn?: boolean;
}

export class StdioTransport implements Transport {
  private child: ChildProcess | null = null;
  private handlers: Array<(message: unknown) => void> = [];
  private closeHandlers: Array<(reason?: McpError) => void> = [];
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");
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

  private notifyClose(reason?: McpError): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.closeHandlers) cb(reason);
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
          writeMcpStderr(`[mcp:${this.opts.command}] ${buf.toString("utf8")}`);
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
            if (this.closedByUser) this.notifyClose();
          }
          reject(err);
        });
        child.on("exit", () => {
          this.child = null;
          if (this.closedByUser) {
            this.notifyClose();
            return;
          }
          if (this.opts.respawn === false) {
            this.notifyClose(new McpError(`MCP server ${this.opts.command} exited`, "transport-error"));
            return;
          }
          const now = Date.now();
          this.respawnTimes = this.respawnTimes.filter((t) => now - t < 60_000);
          if (this.respawnTimes.length >= 3) {
              writeMcpStderr(`[mcp:${this.opts.command}] exceeded respawn limit; marking dead\n`);
            this.notifyClose(new McpError(`MCP server ${this.opts.command} exceeded its respawn limit`, "transport-error"));
            return;
          }
          this.respawnTimes.push(now);
          writeMcpStderr(`[mcp:${this.opts.command}] crashed; respawning (attempt ${this.respawnTimes.length})\n`);
          this.ready = this.start();
        });
        child.on("spawn", () => resolve());
      } catch (err) {
        reject(err);
      }
    });
  }

  private onData(buf: Buffer): void {
    if (this.closedByUser) return;
    if (this.opts.maxMessageBytes !== undefined
      && Buffer.byteLength(this.buffer, "utf8") + buf.length > this.opts.maxMessageBytes) {
      writeMcpStderr(
        `[mcp:${this.opts.command}] message exceeded its ${this.opts.maxMessageBytes}-byte bound; closing transport\n`,
      );
      this.buffer = "";
      void this.close(new McpError(
        `MCP response exceeded its ${this.opts.maxMessageBytes}-byte bound`,
        "discovery-output-limit",
      ));
      return;
    }
    this.buffer += this.decoder.write(buf);
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trimEnd();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.length > this.maxLineBytes) {
        this.abortOversized();
        return;
      }
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        if (this.opts.maxMessageBytes === undefined) continue; // Legacy agents tolerate diagnostic noise.
        void this.close(new McpError("MCP server returned malformed discovery JSON", "protocol-error", { cause: error }));
        return;
      }
      try {
        for (const h of this.handlers) h(parsed);
      } catch {
        /* one subscriber must not stop the other protocol consumers */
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
    this.notifyClose(new McpError("MCP server exceeded its line size limit", "transport-error"));
  }

  async send(message: unknown, _timeoutMs?: number): Promise<void> {
    if (this.closedByUser) throw new McpError("Transport is closed", "transport-error");
    await this.ready;
    if (this.closedByUser || !this.child || !this.child.stdin)
      throw new McpError("Transport is closed", "transport-error");
    await new Promise<void>((resolve, reject) => {
      const child = this.child;
      if (!child?.stdin) {
        reject(new McpError("Transport is closed", "transport-error"));
        return;
      }
      child.stdin.write(
        JSON.stringify(message) + "\n",
        (err) => (err ? reject(err) : resolve()),
      );
    });
  }

  onMessage(handler: (message: unknown) => void): void {
    this.handlers.push(handler);
  }

  onClose(handler: (reason?: McpError) => void): void {
    this.closeHandlers.push(handler);
  }

  close(reason?: McpError): Promise<void> {
    this.closedByUser = true;
    this.closePromise ??= this.closeChild(reason);
    return this.closePromise;
  }

  private async closeChild(reason?: McpError): Promise<void> {
    this.buffer = "";
    this.notifyClose(reason);
    const child = this.child;
    this.child = null;
    if (!child || (!child.exitCode && !child.signalCode)) {
      // An early close must not leave the initial spawn rejection unhandled.
      await this.ready.catch(() => {});
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      await new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        let finishing = false;
        const finish = () => {
          if (finishing) return;
          finishing = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        child.once("exit", finish);
        timer = setTimeout(() => {
          child.kill("SIGKILL");
        }, this.opts.shutdownTimeoutMs ?? 1_000);
        timer.unref();
        if (child.exitCode !== null || child.signalCode !== null || !child.kill("SIGTERM")) finish();
      });
    } finally {
      if (this.child === null) this.closeNotified = true;
    }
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
  /** Optional bound for one discovery reply; persistent tool sessions keep the default. */
  maxResponseBytes?: number;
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

/** Drain a response stream to a UTF-8 string with an optional pre-parse bound. */
async function readStreamText(stream: Readable, maxBytes?: number): Promise<string> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of stream) {
    received += Buffer.byteLength(chunk as Buffer);
    if (maxBytes !== undefined && received > maxBytes) {
      stream.destroy();
      throw new McpError(
        "MCP HTTP response exceeded its size limit",
        "discovery-output-limit",
      );
    }
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function boundedTransportError(error: unknown, message: string): McpError {
  return McpError.from(error, message, "transport-error");
}

function isRpcNotification(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  return "method" in message && !("id" in message);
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
  private readonly activeStreams = new Set<Readable>();
  private readonly activeControllers = new Set<AbortController>();
  private closeHandlers: Array<(reason?: McpError) => void> = [];

  constructor(private opts: HttpTransportOptions) {}

  private get maxResponseBytes(): number {
    return this.opts.maxResponseBytes ?? MCP_STREAM_MAX_BYTES;
  }

  private emitSseBlock(block: string, dispatch: (message: unknown) => void): void {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        dispatch(JSON.parse(payload) as unknown);
      } catch (error) {
        if (this.opts.maxResponseBytes !== undefined) {
          const protocolError = new McpError(
            "MCP server returned malformed SSE JSON",
            "protocol-error",
            { cause: error },
          );
          void this.close(protocolError).catch(() => { /* preserve the primary protocol error */ });
          throw protocolError;
        }
        /* Persistent legacy sessions tolerate non-JSON SSE comments. */
      }
    }
  }

  async send(message: unknown, deadlineMs?: number): Promise<void> {
    if (this.closed) throw new Error("HttpTransport is closed");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.opts.headers ?? {}),
    };
    if (this.sessionId && !headers["mcp-session-id"]) {
      headers["mcp-session-id"] = this.sessionId;
    }
    const timeoutMs = deadlineMs ?? this.opts.timeoutMs ?? 60_000;
    const ac = new AbortController();
    this.activeControllers.add(ac);
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref();
    let resp: SafeFetchStreamResponse | undefined;
    let stream: Readable | undefined;
    let readTimedOut = false;
    const inspectorTimeout = setTimeout(() => {
      readTimedOut = true;
      stream?.destroy(boundedTransportError(
        new Error("response deadline"),
        `MCP HTTP response exceeded its ${timeoutMs}ms deadline`,
      ));
    }, timeoutMs);
    inspectorTimeout.unref();
    const aborted = new Promise<never>((_resolve, reject) => {
      ac.signal.addEventListener("abort", () => reject(
        boundedTransportError(new Error("request aborted"), "MCP HTTP request was closed or timed out"),
      ), { once: true });
    });
    try {
      const token = this.opts.bearerProvider
        ? await Promise.race([Promise.resolve(this.opts.bearerProvider()), aborted])
        : this.opts.bearerToken;
      if (this.closed || ac.signal.aborted) {
        throw boundedTransportError(new Error("transport closed"), "MCP HTTP transport is closed");
      }
      if (token) headers.Authorization = `Bearer ${token}`;
      // Loopback is the one named policy that allows a private MCP target. Any
      // other non-public target is refused by the guard unless the caller made
      // an explicit allowPrivate decision. Either way we resolve once and dial
      // the validated address, so a second resolution cannot rebind.
      const local = classifyLocalMcpTarget(this.opts.url);
      const target = await Promise.race([resolveSafeFetchTarget(this.opts.url, {
        ...(this.opts.lookupFn ? { lookupFn: this.opts.lookupFn } : {}),
        allowPrivate: local || this.opts.allowPrivate === true,
      }), aborted]);
      if (this.closed || ac.signal.aborted) {
        throw boundedTransportError(new Error("transport closed"), "MCP HTTP transport is closed");
      }
      resp = await safeFetchStream(this.opts.url, target, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        signal: ac.signal,
        timeoutMs,
        ...(this.opts.streamConnector ? { streamConnector: this.opts.streamConnector } : {}),
      });
      if (this.closed) {
        resp.stream.destroy();
        throw boundedTransportError(new Error("transport closed"), "MCP HTTP transport is closed");
      }
      stream = resp.stream;
      this.activeStreams.add(stream);

      if (isRedirectStatus(resp.status)) {
        resp.stream.destroy();
        throw boundedTransportError(
          new Error(`redirect ${resp.status}`),
          `MCP HTTP refused redirect (status ${resp.status})`,
        );
      }
      if (resp.status < 200 || resp.status >= 300) {
        await readStreamText(resp.stream, this.maxResponseBytes).catch(() => "");
        throw boundedTransportError(new Error(`HTTP ${resp.status}`), `MCP HTTP request failed (status ${resp.status})`);
      }

      const nextSessionId = headerValue(resp.headers, "mcp-session-id");
      if (nextSessionId) {
        this.sessionId = nextSessionId;
      }

      const ctype = headerValue(resp.headers, "content-type") ?? "";
      // Streamable HTTP acknowledges a notification with 202 and no JSON-RPC
      // reply. Do not turn that acknowledgement into a bogus content-type error.
      if (resp.status === 202 && isRpcNotification(message)) {
        resp.stream.destroy();
        return;
      }
      if (ctype.includes("application/json")) {
        let body: unknown;
        try {
          body = JSON.parse(await readStreamText(resp.stream, this.maxResponseBytes));
        } catch (error) {
          throw McpError.from(error, "MCP HTTP response was not valid bounded JSON", "protocol-error");
        }
        for (const h of this.handlers) h(body);
        return;
      }
      if (ctype.includes("text/event-stream")) {
        // Parse SSE: each block is `event: foo\ndata: {...}\n\n`.
        // Normalize CRLF and flush any trailing data block at EOF (e.g. Exa MCP).
        // Persistent tool sessions keep reading for server notifications.
        // Read-only discovery instead owns one request per POST: once the
        // correlated response arrives (including id 0), close only this
        // response so a keepalive cannot outlive its request or hide an
        // oversized tail. Other stream handlers must still see the message.
        const requestId = typeof message === "object" && message !== null && "id" in message
          ? (message as { id: unknown }).id
          : undefined;
        let replied = false;
        const dispatch = (incoming: unknown): void => {
          if (this.opts.maxResponseBytes !== undefined && requestId !== undefined
            && typeof incoming === "object" && incoming !== null
            && "id" in incoming && (incoming as { id: unknown }).id === requestId
            && ("result" in incoming || "error" in incoming)) replied = true;
          for (const handler of this.handlers) handler(incoming);
        };
        const decoder = new TextDecoder();
        let buf = "";
        let received = 0;
        for await (const chunk of resp.stream) {
          received += Buffer.byteLength(chunk as Buffer);
          if (received > this.maxResponseBytes) {
            resp.stream.destroy();
            throw new McpError(
              "MCP HTTP response exceeded its size limit",
              "discovery-output-limit",
            );
          }
          buf += decoder.decode(chunk as Buffer, { stream: true }).replace(/\r\n/g, "\n");
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            this.emitSseBlock(block, dispatch);
            if (replied) {
              resp.stream.destroy();
              return;
            }
          }
        }
        if (buf.trim().length > 0) {
          this.emitSseBlock(buf, dispatch);
        }
        return;
      }
      resp.stream.destroy();
      throw boundedTransportError(new Error("unexpected content-type"), "MCP HTTP response has an unsupported content-type");
    } catch (error) {
      // These messages are produced locally by the URL/DNS policy, before a
      // request is sent. Preserve that diagnostic; never include a peer's
      // response body in a transport error.
      if (error instanceof Error && error.message.startsWith("SSRF guard:")) throw error;
      // Closing a transport must not turn its explicit validation failure into
      // a generic transport error or dismiss the pending request as a timeout.
      if (this.closed && error instanceof McpError && error.code === "protocol-error") throw error;
      if (readTimedOut || ac.signal.aborted || this.closed) {
        resp?.stream.destroy();
        throw new McpError(
          this.closed
            ? "MCP HTTP transport is closed"
            : `MCP HTTP request timed out after ${timeoutMs}ms`,
          "transport-error",
          { cause: error },
        );
      }
      throw McpError.from(error, "MCP HTTP transport failed", "transport-error");
    } finally {
      clearTimeout(timer);
      clearTimeout(inspectorTimeout);
      if (stream) this.activeStreams.delete(stream);
      this.activeControllers.delete(ac);
    }
  }

  onMessage(handler: (message: unknown) => void): void {
    this.handlers.push(handler);
  }

  onClose(handler: (reason?: McpError) => void): void {
    this.closeHandlers.push(handler);
  }

  async close(reason?: McpError): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sessionId = null;
    for (const controller of this.activeControllers) controller.abort();
    this.activeControllers.clear();
    for (const stream of this.activeStreams) {
      stream.destroy(boundedTransportError(new Error("transport closed"), "MCP HTTP transport is closed"));
    }
    this.activeStreams.clear();
    this.handlers = [];
    for (const cb of this.closeHandlers) cb(reason);
  }
}
