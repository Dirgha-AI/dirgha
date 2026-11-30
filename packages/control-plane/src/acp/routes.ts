/**
 * ACP host endpoints.
 *
 * Start a session against a configured agent, send a prompt and read the turn
 * as Server-Sent Events in the console's existing chat shape, and abort. Every
 * agent has the same power here: none, except what the gate grants.
 */

import type { ServerResponse } from "node:http";

import { isRecord, optionalString, requireString } from "../http/context.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { AcpPolicyEngine, AcpEngineUnavailable, resolveCliRoot } from "./engine.ts";
import { AcpGate } from "./gate.ts";
import { AcpHost } from "./host.ts";
import { AcpRpcError } from "./protocol.ts";
import type { AcpAgentCommand } from "./transport.ts";

/** ACP failures are the caller's to fix, not a 500. */
function asApiError(error: unknown): unknown {
  if (error instanceof AcpRpcError) {
    const status = error.code === -32602 ? 400 : error.code === -32601 ? 501 : 409;
    return new ApiError(status, "acp_error", error.message);
  }
  return error;
}

function sendEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function buildHost(ctx: AppContext): Promise<AcpHost> {
  const engine = await AcpPolicyEngine.load(resolveCliRoot(ctx.config.acp.cliRoot)).catch((error: unknown) => {
    throw new ApiError(
      503,
      "acp_engine_unavailable",
      error instanceof AcpEngineUnavailable ? error.message : `policy engine unavailable: ${String(error)}`,
    );
  });
  const defaultCwd = ctx.config.acp.defaultCwd ?? process.cwd();
  const agent: AcpAgentCommand = {
    command: ctx.config.acp.agentCommand ?? "",
    args: ctx.config.acp.agentArgs,
  };
  return new AcpHost(ctx, new AcpGate(engine, ctx), {
    cliRoot: resolveCliRoot(ctx.config.acp.cliRoot),
    agent,
    defaultCwd,
    sessionTtlMs: ctx.config.acp.sessionTtlMs,
    maxSessions: ctx.config.acp.maxSessions,
    requestTimeoutMs: ctx.config.acp.requestTimeoutMs,
  });
}

/** The agent a request names, with the deployment default as the fallback. */
function agentFor(ctx: AppContext, body: unknown): AcpAgentCommand {
  const record = isRecord(body) ? body : {};
  const command = optionalString(record, "agentCommand") ?? ctx.config.acp.agentCommand;
  if (!command) {
    throw new ApiError(
      503,
      "acp_agent_unconfigured",
      "No ACP agent is configured: set DIRGHA_ACP_AGENT_COMMAND or name one in the request",
    );
  }
  const args = Array.isArray(record.agentArgs)
    ? record.agentArgs.filter((value): value is string => typeof value === "string")
    : ctx.config.acp.agentArgs;
  return { command, args };
}

function sessionFor(host: AcpHost, ctx: RequestContext, id: string) {
  const snapshot = host.get(id);
  if (!snapshot) throw notFound("ACP session not found");
  requireWorkspaceRole(ctx, requireIdentity(ctx), snapshot.workspaceId, "viewer");
  return snapshot;
}

export function registerAcpRoutes(router: Router, ctx: AppContext): void {
  // One host per mounted app: sessions are processes, and they must not be
  // duplicated across requests.
  let hostPromise: Promise<AcpHost> | null = null;
  const hostFor = (_request: RequestContext): Promise<AcpHost> =>
    (hostPromise ??= buildHost(ctx));
  router.post("/api/v1/acp/sessions", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = requireString(request.body, "workspaceId");
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const host = await hostFor(request);
    const agent = agentFor(request, request.body);
    const cwd = (() => {
      try {
        return host.resolveCwd(optionalString(request.body, "cwd"));
      } catch (error) {
        throw asApiError(error);
      }
    })();
    const session = await host
      .create({ workspaceId, userId: identity.userId, cwd, agent })
      .catch((error: unknown) => {
        throw asApiError(error);
      });
    return { status: 201, body: { session } };
  });

  router.get("/api/v1/acp/sessions", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const host = await hostFor(request);
    return {
      body: { sessions: host.list().filter((session) => session.workspaceId === workspaceId) },
    };
  });

  router.get("/api/v1/acp/sessions/:id", async (request) => {
    const host = await hostFor(request);
    const session = sessionFor(host, request, request.params.id as string);
    return { body: { session } };
  });

  router.get("/api/v1/acp/sessions/:id/events", async (request) => {
    const host = await hostFor(request);
    const session = sessionFor(host, request, request.params.id as string);
    const { req, res } = request;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();
    sendEvent(res, "ready", { sessionId: session.id, phase: session.phase });
    const unsubscribe = host.subscribe(session.id, (event, data) => sendEvent(res, event, data));
    const ping = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 15_000);
    ping.unref?.();
    const cleanup = (): void => {
      clearInterval(ping);
      unsubscribe?.();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    // Outlives the handler; see approvals/routes.ts for the same contract.
    Object.defineProperty(res, "writableEnded", { value: true, configurable: true });
    return undefined;
  });

  /**
   * One prompt turn, streamed. The response is the turn: frames arrive as the
   * agent works, `done` closes it with the stop reason and the trace id.
   */
  router.post("/api/v1/acp/sessions/:id/prompt", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const host = await hostFor(request);
    const session = sessionFor(host, request, request.params.id as string);
    requireWorkspaceRole(request, identity, session.workspaceId, "approver");
    const text = requireString(request.body, "text", { maxLength: 32_000 });

    const { res } = request;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();
    sendEvent(res, "ready", { sessionId: session.id, phase: session.phase });

    let closed = false;
    const unsubscribe = host.subscribe(session.id, (event, data) => sendEvent(res, event, data));
    const ping = setInterval(() => {
      if (!closed) res.write(": ping\n\n");
    }, 15_000);
    ping.unref?.();

    try {
      const result = await host.prompt(session.id, text);
      sendEvent(res, "done", { ...result, stopReason: result.stopReason });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendEvent(res, "error", { code: "turn_failed", message, retryable: false });
    } finally {
      closed = true;
      clearInterval(ping);
      unsubscribe?.();
      res.end();
    }
    return undefined;
  });

  router.post("/api/v1/acp/sessions/:id/abort", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const host = await hostFor(request);
    const session = sessionFor(host, request, request.params.id as string);
    requireWorkspaceRole(request, identity, session.workspaceId, "approver");
    const aborted = await host.abort(session.id);
    return { body: { session: aborted } };
  });
}
