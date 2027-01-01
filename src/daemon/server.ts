/**
 * Daemon server. Reads JSON-RPC messages from stdin, dispatches to
 * method handlers, writes responses + event notifications to stdout.
 * The stream id returned by prompt.submit correlates notifications for
 * the client.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { stdin, stdout } from "node:process";
import type {
  ControlPlaneServiceInfo,
  DaemonRequest,
  DaemonResponse,
  EventNotification,
  HealthResult,
  PromptSubmitParams,
  PromptSubmitResult,
  SessionListResult,
  SessionMessagesResult,
  SessionResumeParams,
  SessionResumeResult,
  SessionStartParams,
  SessionStartResult,
} from "./protocol.js";
import type { Message, UsageTotal } from "../kernel/types.js";
import { createEventStream } from "../kernel/event-stream.js";
import { runAgentLoop } from "../kernel/agent-loop.js";
import type { ProviderRegistry } from "../providers/index.js";
import type { ToolRegistry } from "../tools/registry.js";
import { createToolExecutor } from "../tools/exec.js";
import { createRuntimePermissionEngine } from "../safety/lokahi-runtime.js";
import { createDefaultGuardDecisionLog } from "../safety/guard/default-log.js";
import type { GuardDecisionLog } from "../safety/guard/decision-log.js";
import type { SessionStore, Session } from "../context/session.js";
import type { DirghaConfig } from "../cli/config.js";

interface ActiveSession {
  session: Session;
  history: Message[];
  usage: UsageTotal;
}

export interface DaemonServerOptions {
  registry: ToolRegistry;
  providers: ProviderRegistry;
  sessions: SessionStore;
  config: DirghaConfig;
  cwd: string;
  /** Shared Guard decision log; defaults to the product entry-point log. */
  guardLog?: GuardDecisionLog;
}

type ServerState = "running" | "shuttingDown" | "exited";

export class DaemonServer {
  private active = new Map<string, ActiveSession>();
  private inFlight = new Set<Promise<void>>();
  private state: ServerState = "running";
  private abort = new AbortController();
  private started = Date.now();
  private totalUsage: UsageTotal = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };
  private defaultGuardLog?: GuardDecisionLog;
  private notifications = new Set<(method: string, params: unknown) => void>();

  constructor(private opts: DaemonServerOptions) {}

  private resolveGuardLog(): GuardDecisionLog {
    if (this.opts.guardLog !== undefined) return this.opts.guardLog;
    this.defaultGuardLog ??= createDefaultGuardDecisionLog();
    return this.defaultGuardLog;
  }

  start(): void {
    let buffer = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const raw = JSON.parse(line) as DaemonRequest;
          void this.handle(raw);
        } catch (err) {
          this.writeError(null, -32700, `Parse error: ${String(err)}`);
        }
      }
    });
  }

  /**
   * Handle one JSON-RPC request and return its response without touching
   * stdout. Transports that are not stdin/stdout (the phase-1 HTTP/SSE
   * control plane) drive the same method handlers through this seam.
   */
  async dispatch(req: DaemonRequest): Promise<DaemonResponse> {
    if (this.state !== "running" && req.method !== "daemon.shutdown") {
      return this.errorResponse(req.id, -32000, "Server is shutting down");
    }

    try {
      switch (req.method) {
        case "daemon.health":
          return this.resultResponse(req.id, this.healthResult());
        case "daemon.shutdown": {
          const response = this.resultResponse(req.id, { ok: true });
          void this.gracefulShutdown();
          return response;
        }
        case "session.start":
          return this.resultResponse(
            req.id,
            await this.sessionStart(
              req.params as SessionStartParams | undefined,
            ),
          );
        case "session.resume":
          return this.resultResponse(
            req.id,
            await this.sessionResume(req.params as SessionResumeParams),
          );
        case "session.list":
          return this.resultResponse(req.id, await this.sessionList());
        case "session.messages":
          return this.resultResponse(
            req.id,
            await this.sessionMessages(req.params as { sessionId: string }),
          );
        case "prompt.submit":
          return this.resultResponse(
            req.id,
            await this.promptSubmit(req.params as PromptSubmitParams),
          );
        default:
          return this.errorResponse(req.id, -32601, `Method not found: ${req.method}`);
      }
    } catch (err) {
      return this.errorResponse(
        req.id,
        -32000,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async handle(req: DaemonRequest): Promise<void> {
    const response = await this.dispatch(req);
    stdout.write(`${JSON.stringify(response)}\n`);
  }

  /** Observe every notification the server emits (control-plane SSE bridge). */
  onNotification(
    listener: (method: string, params: unknown) => void,
  ): () => void {
    this.notifications.add(listener);
    return () => {
      this.notifications.delete(listener);
    };
  }

  private async gracefulShutdown(): Promise<void> {
    if (this.state !== "running") return;
    this.state = "shuttingDown";

    // 1. Signal all in-flight agent loops to abort.
    this.abort.abort();

    // 2. Stop accepting new stdin.
    stdin.pause();

    // 3. Wait for in-flight agent loops to finish (with timeout).
    if (this.inFlight.size > 0) {
      const deadline = Date.now() + 10_000;
      const pending = [...this.inFlight];
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((r) => {
            const check = setInterval(() => {
              if (Date.now() > deadline) {
                clearInterval(check);
                r();
              }
            }, 100);
          }),
        ]);
      } catch {
        // Agent loops may reject after abort — expected.
      }
    }

    // 4. Sessions are stateless JSONL files — no close needed.
    // Clear the active map so GC can collect in-flight agent results.
    this.active.clear();

    this.state = "exited";
    process.exit(0);
  }

  private healthResult(): HealthResult {
    return {
      uptimeMs: Date.now() - this.started,
      sessionsActive: this.active.size,
      usage: this.totalUsage,
    };
  }

  private async sessionStart(
    params?: SessionStartParams,
  ): Promise<SessionStartResult> {
    const sessionId = randomUUID();
    const session = await this.opts.sessions.create(sessionId);
    const model = params?.model ?? this.opts.config.model;
    const history: Message[] = [];
    if (params?.system)
      history.push({ role: "system", content: params.system });
    this.active.set(sessionId, { session, history, usage: emptyUsage() });
    return { sessionId, model };
  }

  private async sessionResume(
    params: SessionResumeParams,
  ): Promise<SessionResumeResult> {
    const session = await this.opts.sessions.open(params.sessionId);
    if (!session) throw new Error(`Unknown session: ${params.sessionId}`);
    const messages = await session.messages();
    this.active.set(params.sessionId, {
      session,
      history: messages,
      usage: emptyUsage(),
    });
    return {
      sessionId: params.sessionId,
      turns: messages.filter((m) => m.role === "assistant").length,
    };
  }

  private async sessionList(): Promise<SessionListResult> {
    const ids = await this.opts.sessions.list();
    const out: SessionListResult["sessions"] = [];
    for (const id of ids) {
      const session = await this.opts.sessions.open(id);
      if (!session) continue;
      const messages = await session.messages();
      out.push({
        id,
        createdAt: "",
        turns: messages.filter((m) => m.role === "assistant").length,
      });
    }
    return { sessions: out };
  }

  private async sessionMessages(params: {
    sessionId: string;
  }): Promise<SessionMessagesResult> {
    const active = this.active.get(params.sessionId);
    if (active)
      return { sessionId: params.sessionId, messages: active.history };
    const session = await this.opts.sessions.open(params.sessionId);
    if (!session) throw new Error(`Unknown session: ${params.sessionId}`);
    return { sessionId: params.sessionId, messages: await session.messages() };
  }

  private async promptSubmit(
    params: PromptSubmitParams,
  ): Promise<PromptSubmitResult> {
    const active = this.active.get(params.sessionId);
    if (!active) throw new Error(`Unknown session: ${params.sessionId}`);
    const streamId = randomUUID();
    const events = createEventStream();
    events.subscribe((event) => {
      const notif: EventNotification = { streamId, sessionId: params.sessionId, event };
      this.writeNotification("event.stream", notif);
      if (event.type === "usage") {
        active.usage.inputTokens += event.inputTokens;
        active.usage.outputTokens += event.outputTokens;
        this.totalUsage.inputTokens += event.inputTokens;
        this.totalUsage.outputTokens += event.outputTokens;
      }
    });

    active.history.push({ role: "user", content: params.prompt });
    await active.session.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "user", content: params.prompt },
    });

    const provider = this.opts.providers.forModel(this.opts.config.model);
    const guardLog = this.resolveGuardLog();
    const permission = createRuntimePermissionEngine({
      cwd: this.opts.cwd,
      modules: this.opts.config.modules,
      guardLog,
    });
    const executor = createToolExecutor({
      registry: this.opts.registry,
      cwd: this.opts.cwd,
      sessionId: params.sessionId,
      permission,
      guardLog,
      sandboxMode: this.opts.config.sandbox ?? "off",
    });
    const sanitized = this.opts.registry.sanitize({ descriptionLimit: 200 });

    const done = (async (): Promise<void> => {
      try {
        const savedCount = active.history.length;
        const result = await runAgentLoop({
          sessionId: params.sessionId,
          model: this.opts.config.model,
          messages: active.history,
          tools: sanitized.definitions,
          maxTurns: this.opts.config.maxTurns,
          provider,
          toolExecutor: executor,
          events,
          signal: this.abort.signal,
        });
        active.history.length = 0;
        active.history.push(...result.messages);
        // If compaction occurred inside runAgentLoop, result.messages may be
        // shorter than savedCount (old index is invalid). In that case persist
        // the entire post-compaction history so nothing is lost.
        //
        // Length comparison alone is unreliable: compaction could remove N
        // messages while the loop adds N new ones, leaving result.messages.length
        // equal to savedCount even though the content changed entirely (Q3 case).
        // Safe rule: only take the slice when result strictly grew (pure append).
        // If result.messages.length <= savedCount, either compaction occurred or
        // the turn produced zero net messages — re-persist everything to be safe.
        // The session append is idempotent for duplicates, so the cost is low.
        const newMessages = result.messages.length > savedCount
          ? result.messages.slice(savedCount)
          : result.messages;  // compaction or no-op: re-persist full post-loop history
        for (const msg of newMessages) {
          await active.session.append({
            type: "message",
            ts: new Date().toISOString(),
            message: msg,
          });
        }
      } catch (err) {
        if (this.abort.signal.aborted) return;
        this.writeNotification("event.stream", {
          streamId,
          event: {
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          },
        } as EventNotification);
      }
    })();
    const tracked = done;
    this.inFlight.add(tracked);
    tracked.finally(() => {
      this.inFlight.delete(tracked);
    });
    return { streamId };
  }

  private resultResponse<T>(id: DaemonRequest["id"] | null, result: T): DaemonResponse<T> {
    return { jsonrpc: "2.0", id: id as DaemonRequest["id"], result };
  }

  private errorResponse(
    id: DaemonRequest["id"] | null,
    code: number,
    message: string,
  ): DaemonResponse {
    return {
      jsonrpc: "2.0",
      id: id as DaemonRequest["id"],
      error: { code, message },
    };
  }

  private writeError(
    id: DaemonRequest["id"] | null,
    code: number,
    message: string,
  ): void {
    if (id === null) return;
    const out: DaemonResponse = {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    };
    stdout.write(`${JSON.stringify(out)}\n`);
  }

  private writeNotification(method: string, params: unknown): void {
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    for (const listener of this.notifications) {
      try {
        listener(method, params);
      } catch {
        // A failing observer must never break the JSON-RPC stream.
      }
    }
  }
}

function emptyUsage(): UsageTotal {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
}

// ---------------------------------------------------------------------------
// Phase-1 HTTP/SSE control plane over the DaemonServer JSON-RPC seam.
// Loopback only, bearer-token auth, one shared service descriptor per user.
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_BODY_BYTES = 1024 * 1024;

export interface ControlPlaneServerOptions {
  /** JSON-RPC handler: DaemonServer.dispatch. */
  dispatch: (req: DaemonRequest) => Promise<DaemonResponse>;
  /** Session event notifications; returns an unsubscribe function. */
  subscribe?: (listener: (notification: EventNotification) => void) => () => void;
  /** Loopback host only. Defaults to 127.0.0.1. */
  host?: string;
  /** TCP port; 0 picks a free port. */
  port?: number;
  /** Bearer token; generated when omitted. */
  token?: string;
  /** Optional HTTP Basic credentials accepted alongside the bearer token. */
  basicAuth?: { username: string; password: string };
  cwd?: string;
  /** When set, the service descriptor is written here (mode 0600). */
  descriptorPath?: string;
}

export interface ControlPlaneServer {
  url: string;
  host: string;
  port: number;
  token: string;
  descriptorPath?: string;
  close(): Promise<void>;
}

function safeTokenEqual(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Start the loopback HTTP/SSE control plane: REST session routes plus an
 * SSE event stream per session, both guarded by a bearer token.
 */
export async function startControlPlaneServer(
  opts: ControlPlaneServerOptions,
): Promise<ControlPlaneServer> {
  const host = opts.host ?? "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `refusing to bind non-loopback host "${host}": the phase-1 control plane is loopback-only`,
    );
  }
  const token = opts.token ?? randomBytes(24).toString("hex");
  const expectedAuth = `Bearer ${token}`;
  const expectedBasic = opts.basicAuth
    ? `Basic ${Buffer.from(`${opts.basicAuth.username}:${opts.basicAuth.password}`).toString("base64")}`
    : undefined;

  const rpc = async (
    res: ServerResponse,
    method: string,
    params?: unknown,
  ): Promise<void> => {
    const response = await opts.dispatch({
      jsonrpc: "2.0",
      id: randomUUID(),
      method,
      ...(params !== undefined ? { params } : {}),
    });
    if (response.error) {
      sendJson(res, 400, { error: response.error.message });
      return;
    }
    sendJson(res, 200, response.result);
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const authorized =
      safeTokenEqual(req.headers.authorization, expectedAuth) ||
      (expectedBasic !== undefined &&
        safeTokenEqual(req.headers.authorization, expectedBasic));
    if (!authorized) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method ?? "GET";

    if (parts.length === 1 && parts[0] === "health" && method === "GET") {
      await rpc(res, "daemon.health");
      return;
    }
    if (parts.length === 1 && parts[0] === "sessions") {
      if (method === "GET") {
        await rpc(res, "session.list");
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        if (body === undefined) {
          sendJson(res, 400, { error: "body must be a JSON object" });
          return;
        }
        await rpc(res, "session.start", body);
        return;
      }
    }
    if (parts.length === 2 && parts[0] === "sessions" && method === "GET") {
      await rpc(res, "session.messages", { sessionId: decodeURIComponent(parts[1]!) });
      return;
    }
    if (parts.length === 3 && parts[0] === "sessions") {
      const sessionId = decodeURIComponent(parts[1]!);
      const action = parts[2]!;
      if (action === "prompt" && method === "POST") {
        const body = await readJsonBody(req);
        if (body === undefined || typeof body.prompt !== "string") {
          sendJson(res, 400, { error: "body must be { prompt: string }" });
          return;
        }
        await rpc(res, "prompt.submit", { sessionId, prompt: body.prompt });
        return;
      }
      if (action === "resume" && method === "POST") {
        await rpc(res, "session.resume", { sessionId });
        return;
      }
      if (action === "events" && method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        const unsubscribe =
          opts.subscribe?.((notification) => {
            if (notification.sessionId !== sessionId) return;
            res.write(
              `event: ${notification.event.type}\ndata: ${JSON.stringify(notification)}\n\n`,
            );
          }) ?? (() => {});
        const ping = setInterval(() => {
          res.write(": ping\n\n");
        }, 15_000);
        ping.unref?.();
        req.on("close", () => {
          clearInterval(ping);
          unsubscribe();
        });
        return;
      }
    }
    sendJson(res, 404, { error: "not found" });
  };

  const server = createServer((req, res) => {
    void handler(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : (opts.port ?? 0);
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;

  if (opts.descriptorPath) {
    const info: ControlPlaneServiceInfo = {
      schema: "dirgha.control-plane.service.v1",
      url,
      host,
      port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      cwd: opts.cwd ?? process.cwd(),
      token,
    };
    mkdirSync(dirname(opts.descriptorPath), { recursive: true, mode: 0o700 });
    writeFileSync(opts.descriptorPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
    chmodSync(opts.descriptorPath, 0o600);
  }

  return {
    url,
    host,
    port,
    token,
    ...(opts.descriptorPath ? { descriptorPath: opts.descriptorPath } : {}),
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      if (opts.descriptorPath) {
        try {
          const current = JSON.parse(readFileSync(opts.descriptorPath, "utf8")) as { token?: string };
          if (current.token === token) unlinkSync(opts.descriptorPath);
        } catch {
          // descriptor already gone or unreadable
        }
      }
    },
  };
}
