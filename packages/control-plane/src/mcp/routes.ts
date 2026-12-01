/**
 * MCP server registry and gated tool calls.
 *
 * Adding a server is an administrative act on a workspace because it decides
 * which commands this deployment may spawn. Using one is an `approver` act,
 * because a tool the gate cannot vouch for will open a real 45-second approval
 * rather than running. Listing tools never calls one: the risk class shown is
 * the verdict that tool would get with empty arguments, and it is labelled as
 * such so nobody reads it as a result.
 */

import { isRecord, requireString } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { McpStdioClient, type McpToolDefinition } from "./client.ts";
import { McpError, errorMessage } from "./errors.ts";
import { callToolGated } from "./gate.ts";
import { applyFileRules, classifyTool, type McpRiskClass, type McpVerdict } from "./risk.ts";
import {
  createMcpServer,
  deleteMcpServer,
  findMcpServer,
  findMcpServerByName,
  listMcpServers,
  serverSpec,
  type McpServerRow,
} from "./store.ts";

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_ARGS = 32;
const MAX_ENV_KEYS = 16;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type McpServerDto = {
  id: string;
  workspaceId: string;
  name: string;
  command: string;
  args: string[];
  /** Names only; values are sealed and never returned. */
  envKeys: string[];
  createdBy: string | null;
  createdAt: string;
}

export type McpToolSummary = {
  name: string;
  description: string | null;
  riskClass: McpRiskClass;
  /** The verdict this tool would get with empty arguments. Not a result. */
  defaultVerdict: McpVerdict;
  ruleId: string;
  reason: string;
}

function serverDto(row: McpServerRow): McpServerDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    command: row.command,
    args: row.args,
    envKeys: row.envKeys,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

function workspaceIdOf(ctx: RequestContext): string {
  const fromQuery = typeof ctx.query.workspaceId === "string" ? ctx.query.workspaceId : undefined;
  if (fromQuery && fromQuery.trim().length > 0) return fromQuery.trim();
  return requireString(ctx.body, "workspaceId");
}

function stringArray(value: unknown, field: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw badRequest(`Field "${field}" must be an array of strings`);
  if (value.length > max) throw badRequest(`Field "${field}" accepts at most ${max} entries`);
  return value.map((item) => {
    if (typeof item !== "string" || item.length > 512) {
      throw badRequest(`Every entry in "${field}" must be a string of at most 512 characters`);
    }
    return item;
  });
}

function envRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw badRequest('Field "env" must be an object of string values');
  const entries = Object.entries(value);
  if (entries.length > MAX_ENV_KEYS) throw badRequest(`Field "env" accepts at most ${MAX_ENV_KEYS} variables`);
  const env: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) throw badRequest(`"${key}" is not a valid environment variable name`);
    if (typeof raw !== "string" || raw.length > 4096) {
      throw badRequest(`Environment variable "${key}" must be a string of at most 4096 characters`);
    }
    env[key] = raw;
  }
  return env;
}

function toolSummaries(tools: McpToolDefinition[]): McpToolSummary[] {
  return tools.map((tool) => {
    const risk = classifyTool(tool);
    const operation = risk.riskClass === "read-only" ? "read" : "write";
    const applied = applyFileRules(risk, {}, operation);
    return {
      name: tool.name,
      description: tool.description ?? null,
      riskClass: risk.riskClass,
      defaultVerdict: applied.verdict,
      ruleId: applied.ruleId,
      reason: applied.reason,
    };
  });
}

/** Connect, run one operation against the child, and always stop it. */
async function withServer<T>(spec: ReturnType<typeof serverSpec>, run: (client: McpStdioClient) => Promise<T>): Promise<T> {
  const client = new McpStdioClient(spec);
  try {
    await client.connect();
    return await run(client);
  } catch (error) {
    if (error instanceof McpError) {
      throw new ApiError(502, error.code, errorMessage(error));
    }
    throw error;
  } finally {
    await client.shutdown().catch(() => undefined);
  }
}

export function registerMcpRoutes(router: Router, ctx: AppContext): void {
  router.post("/api/v1/mcp/servers", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId");
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");

    const name = requireString(ctx.body, "name", { maxLength: 40 });
    if (!NAME_PATTERN.test(name)) {
      throw badRequest('Field "name" must be lowercase letters, digits or dashes, up to 40 characters');
    }
    const command = requireString(ctx.body, "command", { maxLength: 512 });
    const args = stringArray(isRecord(ctx.body) ? ctx.body.args : undefined, "args", MAX_ARGS);
    const env = envRecord(isRecord(ctx.body) ? ctx.body.env : undefined);
    const allowed = ctx.config.mcp.allowedServers.find(
      (server) => server.name === name && server.command === command && JSON.stringify(server.args) === JSON.stringify(args),
    );
    if (!allowed) {
      throw new ApiError(403, "mcp_server_not_allowed", "This MCP server is not approved by the deployment operator");
    }
    if (Object.keys(env ?? {}).some((key) => !allowed.envKeys.includes(key))) {
      throw badRequest("The MCP server environment contains a key the operator has not approved");
    }

    if (findMcpServerByName(ctx, workspaceId, name)) {
      throw new ApiError(409, "mcp_server_exists", `A server named "${name}" is already registered in this workspace`);
    }

    const created = createMcpServer(ctx, {
      workspaceId,
      name,
      command,
      args,
      env,
      createdBy: identity.userId,
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { server: serverDto(created) } };
  });

  router.get("/api/v1/mcp/servers", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = workspaceIdOf(ctx);
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    return { body: { servers: listMcpServers(ctx, workspaceId).map(serverDto) } };
  });

  router.delete("/api/v1/mcp/servers/:id", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = workspaceIdOf(ctx);
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    const removed = deleteMcpServer(ctx, workspaceId, ctx.params.id as string);
    if (!removed) throw notFound("No such MCP server in this workspace");
    return { body: { deleted: true, id: ctx.params.id } };
  });

  router.post("/api/v1/mcp/servers/:id/probe", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId");
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const row = findMcpServer(ctx, workspaceId, ctx.params.id as string);
    if (!row) throw notFound("No such MCP server in this workspace");

    const spec = serverSpec(ctx, row);
    const probed = await withServer(spec, async (client) => {
      const tools = await client.listTools();
      return { info: client.info, tools: toolSummaries(tools) };
    });
    return { body: { server: serverDto(row), info: probed.info, tools: probed.tools } };
  });

  router.post("/api/v1/mcp/servers/:id/tools/:tool/call", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId");
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const row = findMcpServer(ctx, workspaceId, ctx.params.id as string);
    if (!row) throw notFound("No such MCP server in this workspace");

    const args = isRecord(ctx.body) && ctx.body.args !== undefined ? ctx.body.args : {};
    let approvalId: string | undefined;
    if (isRecord(ctx.body) && ctx.body.approvalId !== undefined) {
      if (typeof ctx.body.approvalId !== "string") {
        throw badRequest('Field "approvalId" must be a string');
      }
      const trimmed = ctx.body.approvalId.trim();
      if (trimmed.length > 0) approvalId = trimmed;
    }
    const tool = ctx.params.tool as string;
    const spec = serverSpec(ctx, row);

    const decision = await withServer(spec, async (client) => {
      const tools = await client.listTools();
      return callToolGated(ctx, client, tools, {
        workspaceId,
        tool,
        args,
        approvalId,
        requestedBy: identity.userId,
      });
    });
    return { body: { decision } };
  });
}
