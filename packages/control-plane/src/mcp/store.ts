/**
 * The workspace MCP server registry.
 *
 * A registered server is a command this deployment is allowed to spawn on a
 * workspace's behalf. Environment values are sealed with the master key before
 * they touch the database and are never returned by any endpoint, so a token a
 * user pastes into a server's environment cannot be read back out of the API or
 * out of a database dump.
 *
 * Nothing here decides whether a tool may run. That is `gate.ts`, which is the
 * only path from a registry entry to a call.
 */

import type { AppContext } from "../http/context.ts";
import { decryptSecret, encryptSecret, newId } from "../lib/crypto.ts";
import { ApiError } from "../http/errors.ts";
import type { McpServerSpec } from "./client.ts";

export interface McpServerRow {
  id: string;
  workspaceId: string;
  name: string;
  command: string;
  args: string[];
  /** Names only. Values never leave the store. */
  envKeys: string[];
  createdBy: string | null;
  createdAt: string;
}

interface RawServerRow {
  id: string;
  workspace_id: string;
  name: string;
  command: string;
  args_json: string;
  env_sealed: string | null;
  created_by: string | null;
  created_at: string;
}

export interface CreateMcpServerInput {
  workspaceId: string;
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  createdBy?: string | null;
  createdAt: string;
}

function parseArgs(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function sealedKeys(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
  } catch {
    return [];
  }
}

function toRow(raw: RawServerRow): McpServerRow {
  return {
    id: raw.id,
    workspaceId: raw.workspace_id,
    name: raw.name,
    command: raw.command,
    args: parseArgs(raw.args_json),
    envKeys: sealedKeys(raw.env_sealed),
    createdBy: raw.created_by,
    createdAt: raw.created_at,
  };
}

/** Env values are only encryptable when a master key exists; storing them in the clear is not an option. */
function sealEnv(env: Record<string, string>, masterKey: string | null): string {
  if (!masterKey) {
    throw new ApiError(
      400,
      "master_key_required",
      "DIRGHA_MASTER_KEY must be set before a server with environment values can be registered",
    );
  }
  const sealed: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    sealed[key] = encryptSecret(value, masterKey);
  }
  return JSON.stringify(sealed);
}

export function createMcpServer(ctx: AppContext, input: CreateMcpServerInput): McpServerRow {
  const id = newId("mcp");
  const envSealed =
    input.env && Object.keys(input.env).length > 0 ? sealEnv(input.env, ctx.config.masterKey) : null;
  ctx.repo.db
    .prepare(
      `INSERT INTO mcp_servers (id, workspace_id, name, command, args_json, env_sealed, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.workspaceId,
      input.name,
      input.command,
      JSON.stringify(input.args ?? []),
      envSealed,
      input.createdBy ?? null,
      input.createdAt,
    );
  const created = findMcpServer(ctx, input.workspaceId, id);
  if (!created) throw new ApiError(500, "mcp_registry_error", "The server could not be read back after insert");
  return created;
}

export function listMcpServers(ctx: AppContext, workspaceId: string): McpServerRow[] {
  const rows = ctx.repo.db
    .prepare("SELECT * FROM mcp_servers WHERE workspace_id = ? ORDER BY created_at ASC")
    .all(workspaceId) as unknown as RawServerRow[];
  return rows.map(toRow);
}

export function findMcpServer(ctx: AppContext, workspaceId: string, id: string): McpServerRow | undefined {
  const raw = ctx.repo.db
    .prepare("SELECT * FROM mcp_servers WHERE workspace_id = ? AND id = ?")
    .get(workspaceId, id) as unknown as RawServerRow | undefined;
  return raw ? toRow(raw) : undefined;
}

export function findMcpServerByName(ctx: AppContext, workspaceId: string, name: string): McpServerRow | undefined {
  const raw = ctx.repo.db
    .prepare("SELECT * FROM mcp_servers WHERE workspace_id = ? AND name = ?")
    .get(workspaceId, name) as unknown as RawServerRow | undefined;
  return raw ? toRow(raw) : undefined;
}

export function deleteMcpServer(ctx: AppContext, workspaceId: string, id: string): boolean {
  const result = ctx.repo.db
    .prepare("DELETE FROM mcp_servers WHERE workspace_id = ? AND id = ?")
    .run(workspaceId, id);
  return Number(result.changes) > 0;
}

/**
 * The spawnable spec for a registry row. This is the one place a sealed value is
 * opened, and it happens in memory for the child process only.
 */
export function serverSpec(ctx: AppContext, row: McpServerRow): McpServerSpec {
  let env: Record<string, string> | undefined;
  if (row.envKeys.length > 0) {
    if (!ctx.config.masterKey) {
      throw new ApiError(500, "master_key_required", "The server has sealed environment values but no master key");
    }
    const raw = ctx.repo.db
      .prepare("SELECT env_sealed FROM mcp_servers WHERE workspace_id = ? AND id = ?")
      .get(row.workspaceId, row.id) as unknown as { env_sealed: string | null } | undefined;
    if (raw?.env_sealed) {
      const sealed = JSON.parse(raw.env_sealed) as unknown as Record<string, string>;
      env = {};
      for (const [key, value] of Object.entries(sealed)) {
        env[key] = decryptSecret(value, ctx.config.masterKey);
      }
    }
  }
  return { command: row.command, args: row.args, env };
}
