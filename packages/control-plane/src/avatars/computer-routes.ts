/**
 * Per-Avatar connected-device registry routes (Wave 2 + Wave 4). Registered
 * from `routes.ts`.
 *
 * Each Avatar owns a workspace-scoped registry of devices (local worktree,
 * local dir, Docker container, remote host, laptop, workstation, server, GPU
 * box or robot) with liveness heartbeat, leases, human takeover/release,
 * revocation, structured capabilities, owner scoping and SSH-config import
 * (preview then explicit confirm). Reads need `viewer`; mutations need
 * `approver` plus CSRF (cookie sessions). An Avatar belonging to another
 * workspace is a 404, and a device from another workspace or Avatar is
 * indistinguishable from a missing one.
 *
 * Connection references are sanitized: host/port/user/identity-file path only.
 * Private key material is rejected and never stored.
 */

import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import { badRequest, conflict, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { avatarById } from "./store.ts";
import { newId } from "../lib/crypto.ts";
import { parseSshConfig, resolveIdentityFileRef } from "./ssh-config.ts";
import {
  COMPUTER_HEARTBEAT_STATUSES,
  COMPUTER_KINDS,
  ComputerConflictError,
  acquireAvatarComputerLease,
  computerDto,
  createAvatarComputer,
  deleteAvatarComputer,
  heartbeatAvatarComputer,
  listAvatarComputers,
  releaseAvatarComputer,
  releaseAvatarComputerLease,
  revokeAvatarComputer,
  takeoverAvatarComputer,
  type ComputerConnection,
  type ComputerHeartbeatStatus,
  type ComputerKind,
} from "./computer-store.ts";

const MAX_LABEL_LENGTH = 120;
const MAX_ROOT_PATH_LENGTH = 1000;
const MAX_CAPABILITIES = 32;
const MAX_TEXT_FIELD_LENGTH = 120;
const MAX_SSH_CONFIG_BYTES = 256 * 1024;
const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
const MIN_LEASE_TTL_MS = 1_000;
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000;

const SAFE_HOST = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]*$/;
const SAFE_USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SAFE_PROXY_JUMP = /^[A-Za-z0-9_.:@,\[\]-]+$/;

const BASE = "/api/v1/workspaces/:wid/avatars/:aid/computers";

const CONNECTION_KEYS = new Set([
  "protocol",
  "host",
  "port",
  "user",
  "identityFile",
  "proxyJump",
  "knownHostsFile",
  "alias",
  "source",
]);

const FORBIDDEN_KEY_FIELDS = [
  "privateKey",
  "privateKeyPem",
  "privateKeyPath",
  "identityContent",
  "keyContent",
  "passphrase",
  "password",
  "secret",
];

function bodyRecord(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

function withConflict<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ComputerConflictError) throw conflict(error.message);
    throw error;
  }
}

function readKind(value: unknown, fallback: ComputerKind = "worktree"): ComputerKind {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !(COMPUTER_KINDS as readonly string[]).includes(value)) {
    throw badRequest(`Field "kind" must be one of ${COMPUTER_KINDS.join(", ")}`);
  }
  return value as ComputerKind;
}

/** Optional workspace-relative or absolute path; blank/null stores as null. */
function readRootPath(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw badRequest('Field "rootPath" must be a string or null');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_ROOT_PATH_LENGTH) {
    throw badRequest(`Field "rootPath" exceeds ${MAX_ROOT_PATH_LENGTH} characters`);
  }
  return trimmed;
}

function readOptionalText(value: unknown, field: string, maxLength = MAX_TEXT_FIELD_LENGTH): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw badRequest(`Field "${field}" must be a string or null`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw badRequest(`Field "${field}" exceeds ${maxLength} characters`);
  }
  return trimmed;
}

function readStringArray(value: unknown, field: string, maxItems = MAX_CAPABILITIES): string[] {
  if (!Array.isArray(value)) {
    throw badRequest(`Field "${field}" must be an array of strings`);
  }
  if (value.length > maxItems) {
    throw badRequest(`Field "${field}" may contain at most ${maxItems} entries`);
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw badRequest(`Field "${field}" must be an array of non-empty strings`);
    }
    const trimmed = item.trim();
    if (trimmed.length > MAX_TEXT_FIELD_LENGTH) {
      throw badRequest(`Field "${field}" entries must be at most ${MAX_TEXT_FIELD_LENGTH} characters`);
    }
    items.push(trimmed);
  }
  return items;
}

interface CapabilityFields {
  capabilities: string[];
  arch: string | null;
  gpu: string | null;
  tools: string[];
}

/**
 * Accept both shapes: the legacy `capabilities: string[]` tag list, or a
 * structured `capabilities: { arch, gpu, tools }` object. Top-level `arch`,
 * `gpu` and `tools` override the structured object.
 */
function readCapabilityFields(body: unknown): CapabilityFields {
  const record = bodyRecord(body);
  let capabilities: string[] = [];
  let arch: string | null = null;
  let gpu: string | null = null;
  let tools: string[] = [];

  const raw = record.capabilities;
  if (raw !== undefined) {
    if (Array.isArray(raw)) {
      capabilities = readStringArray(raw, "capabilities");
    } else if (isRecord(raw)) {
      if (raw.arch !== undefined) arch = readOptionalText(raw.arch, "capabilities.arch");
      if (raw.gpu !== undefined) gpu = readOptionalText(raw.gpu, "capabilities.gpu");
      if (raw.tools !== undefined) tools = readStringArray(raw.tools, "capabilities.tools");
      if (raw.tags !== undefined) capabilities = readStringArray(raw.tags, "capabilities.tags");
    } else {
      throw badRequest('Field "capabilities" must be an array of strings or an object with arch, gpu and tools');
    }
  }

  if (record.arch !== undefined) arch = readOptionalText(record.arch, "arch");
  if (record.gpu !== undefined) gpu = readOptionalText(record.gpu, "gpu");
  if (record.tools !== undefined) tools = readStringArray(record.tools, "tools");

  return { capabilities, arch, gpu, tools };
}

function rejectKeyMaterial(value: unknown, field: string): void {
  if (typeof value !== "string") return;
  if (/[\0\r\n]/.test(value) || /private\s+key/i.test(value) || value.includes("BEGIN ")) {
    throw badRequest(`Field "${field}" must be a path reference, not key material`);
  }
}

function readConnection(value: unknown): ComputerConnection | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw badRequest('Field "connection" must be an object or null');
  }
  for (const forbidden of FORBIDDEN_KEY_FIELDS) {
    if (forbidden in value) {
      throw badRequest(`Field "connection.${forbidden}" is not accepted; store identity file paths only`);
    }
  }
  for (const key of Object.keys(value)) {
    if (!CONNECTION_KEYS.has(key)) {
      throw badRequest(`Field "connection.${key}" is not supported`);
    }
  }
  if (value.protocol !== undefined && value.protocol !== "ssh") {
    throw badRequest('Field "connection.protocol" must be "ssh"');
  }
  if (typeof value.host !== "string" || !SAFE_HOST.test(value.host.trim()) || value.host.trim().length > 255) {
    throw badRequest('Field "connection.host" must be a valid hostname or IP address');
  }
  const host = value.host.trim();
  let port = 22;
  if (value.port !== undefined && value.port !== null) {
    if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
      throw badRequest('Field "connection.port" must be an integer between 1 and 65535');
    }
    port = value.port;
  }
  const user = readOptionalText(value.user, "connection.user", 64);
  if (user !== null && !SAFE_USER.test(user)) {
    throw badRequest('Field "connection.user" contains unsupported characters');
  }
  const identityFile = readOptionalText(value.identityFile, "connection.identityFile", 4096);
  if (identityFile !== null) rejectKeyMaterial(identityFile, "connection.identityFile");
  const knownHostsFile = readOptionalText(value.knownHostsFile, "connection.knownHostsFile", 4096);
  if (knownHostsFile !== null) rejectKeyMaterial(knownHostsFile, "connection.knownHostsFile");
  const proxyJump = readOptionalText(value.proxyJump, "connection.proxyJump", 512);
  if (proxyJump !== null && !SAFE_PROXY_JUMP.test(proxyJump)) {
    throw badRequest('Field "connection.proxyJump" contains unsupported characters');
  }
  const alias = readOptionalText(value.alias, "connection.alias", MAX_LABEL_LENGTH);
  const source = readOptionalText(value.source, "connection.source", 64) ?? "manual";
  return {
    protocol: "ssh",
    host,
    port,
    user,
    identityFile,
    proxyJump,
    knownHostsFile,
    alias,
    source,
  };
}

/** An absent heartbeat status defaults to "online"; anything else must be allowed. */
function readHeartbeatStatus(body: unknown): ComputerHeartbeatStatus {
  const record = bodyRecord(body);
  if (record.status === undefined) return "online";
  const value = record.status;
  if (typeof value !== "string" || !(COMPUTER_HEARTBEAT_STATUSES as readonly string[]).includes(value)) {
    throw badRequest(`Field "status" must be one of ${COMPUTER_HEARTBEAT_STATUSES.join(", ")}`);
  }
  return value as ComputerHeartbeatStatus;
}

function readTtlMs(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_LEASE_TTL_MS ||
    value > MAX_LEASE_TTL_MS
  ) {
    throw badRequest(`Field "ttlMs" must be an integer between ${MIN_LEASE_TTL_MS} and ${MAX_LEASE_TTL_MS}`);
  }
  return value;
}

function requireAvatar(ctx: AppContext, workspaceId: string, avatarId: string): void {
  if (!avatarById(ctx.repo, workspaceId, avatarId)) {
    throw notFound("Avatar not found");
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

interface SshConfigSource {
  text: string;
  source: { kind: "inline" } | { kind: "file"; path: string };
}

async function readSshConfigSource(body: unknown): Promise<SshConfigSource> {
  const record = bodyRecord(body);
  if (record.configText !== undefined) {
    if (typeof record.configText !== "string") {
      throw badRequest('Field "configText" must be a string');
    }
    if (Buffer.byteLength(record.configText, "utf8") > MAX_SSH_CONFIG_BYTES) {
      throw badRequest(`SSH config exceeds ${MAX_SSH_CONFIG_BYTES} bytes`);
    }
    return { text: record.configText, source: { kind: "inline" } };
  }
  let configPath: string;
  if (record.configPath !== undefined) {
    if (typeof record.configPath !== "string" || record.configPath.trim().length === 0) {
      throw badRequest('Field "configPath" must be a non-empty string');
    }
    configPath = resolveIdentityFileRef(record.configPath.trim(), homedir());
  } else {
    configPath = join(homedir(), ".ssh", "config");
  }
  if (!isAbsolute(configPath)) {
    throw badRequest('Field "configPath" must resolve to an absolute path');
  }
  if (!isWithin(homedir(), configPath) && !isWithin(tmpdir(), configPath)) {
    throw badRequest('Field "configPath" must be under the home or temporary directory');
  }
  let text: string;
  try {
    const buffer = await readFile(configPath);
    if (buffer.byteLength > MAX_SSH_CONFIG_BYTES) {
      throw badRequest(`SSH config exceeds ${MAX_SSH_CONFIG_BYTES} bytes`);
    }
    text = buffer.toString("utf8");
  } catch (error) {
    if (error instanceof Error && error.name === "ApiError") throw error;
    throw badRequest(`Could not read SSH config at ${configPath}`);
  }
  return { text, source: { kind: "file", path: configPath } };
}

export function registerAvatarComputerRoutes(router: Router, _ctx: AppContext): void {
  // ── list ──────────────────────────────────────────────────────────────────
  router.get(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const computers = listAvatarComputers(ctx.repo, workspaceId, avatarId).map(computerDto);
    return { body: { computers, count: computers.length } };
  });

  // ── register ──────────────────────────────────────────────────────────────
  router.post(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const body = bodyRecord(ctx.body);
    const label = requireString(ctx.body, "label", { maxLength: MAX_LABEL_LENGTH });
    const kind = readKind(body.kind);
    const rootPath = readRootPath(body.rootPath);
    const fields = readCapabilityFields(ctx.body);
    const connection = readConnection(body.connection);
    const nowIso = ctx.now().toISOString();
    const row = createAvatarComputer(ctx.repo, {
      id: newId("cmp"),
      workspaceId,
      avatarId,
      ownerId: identity.userId,
      label,
      kind,
      rootPath,
      capabilities: fields.capabilities,
      arch: fields.arch,
      gpu: fields.gpu,
      tools: fields.tools,
      connection,
      nowIso,
    });
    return { status: 201, body: { computer: computerDto(row) } };
  });

  // ── SSH config import: preview ────────────────────────────────────────────
  router.post(`${BASE}/ssh-import/preview`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const { text, source } = await readSshConfigSource(ctx.body);
    const parsed = parseSshConfig(text);
    return {
      body: {
        source,
        candidates: parsed.candidates,
        rejected: parsed.rejected,
        warnings: parsed.warnings,
        count: parsed.count,
        requiresConfirmation: true,
      },
    };
  });

  // ── SSH config import: explicit confirm ───────────────────────────────────
  router.post(`${BASE}/ssh-import/confirm`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const body = bodyRecord(ctx.body);
    for (const forbidden of FORBIDDEN_KEY_FIELDS) {
      if (forbidden in body) {
        throw badRequest(`Field "${forbidden}" is not accepted; import stores identity file paths only`);
      }
    }
    if (body.confirm !== true) {
      throw badRequest('Field "confirm" must be true to import SSH config devices');
    }
    const { text, source } = await readSshConfigSource(body);
    const parsed = parseSshConfig(text);
    let selected = parsed.candidates;
    const skipped: Array<{ alias: string; reason: string }> = [];
    if (body.hosts !== undefined) {
      const hosts = readStringArray(body.hosts, "hosts", 500);
      const wanted = new Set(hosts);
      selected = parsed.candidates.filter((candidate) => wanted.has(candidate.alias));
      for (const alias of hosts) {
        if (!parsed.candidates.some((candidate) => candidate.alias === alias)) {
          skipped.push({ alias, reason: "not_found_or_rejected" });
        }
      }
    }
    const kind = readKind(body.kind, "server");
    const rootPath = readRootPath(body.rootPath);
    const fields = readCapabilityFields(body);
    const existing = listAvatarComputers(ctx.repo, workspaceId, avatarId);
    const nowIso = ctx.now().toISOString();
    const imported: Record<string, unknown>[] = [];
    for (const candidate of selected) {
      const duplicate = existing.some(
        (row) =>
          row.connection !== null &&
          row.connection.host === candidate.host &&
          row.connection.port === candidate.port &&
          row.connection.user === candidate.user &&
          row.connection.alias === candidate.alias,
      );
      if (duplicate) {
        skipped.push({ alias: candidate.alias, reason: "duplicate" });
        continue;
      }
      const row = createAvatarComputer(ctx.repo, {
        id: newId("cmp"),
        workspaceId,
        avatarId,
        ownerId: identity.userId,
        label: candidate.alias.slice(0, MAX_LABEL_LENGTH),
        kind,
        rootPath,
        capabilities: fields.capabilities,
        arch: fields.arch,
        gpu: fields.gpu,
        tools: fields.tools,
        connection: {
          protocol: "ssh",
          host: candidate.host,
          port: candidate.port,
          user: candidate.user,
          identityFile: candidate.identityFile,
          proxyJump: candidate.proxyJump,
          knownHostsFile: candidate.knownHostsFile,
          alias: candidate.alias,
          source: "ssh-config",
        },
        nowIso,
      });
      imported.push(computerDto(row));
    }
    return {
      status: imported.length > 0 ? 201 : 200,
      body: {
        source,
        imported,
        skipped,
        rejected: parsed.rejected,
        warnings: parsed.warnings,
        count: imported.length,
      },
    };
  });

  // ── heartbeat ─────────────────────────────────────────────────────────────
  router.post(`${BASE}/:cid/heartbeat`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const status = readHeartbeatStatus(ctx.body);
    const body = bodyRecord(ctx.body);
    const leaseOwner = readOptionalText(body.leaseOwner, "leaseOwner");
    const row = withConflict(() =>
      heartbeatAvatarComputer(ctx.repo, workspaceId, avatarId, ctx.params.cid as string, {
        status,
        nowIso: ctx.now().toISOString(),
        leaseOwner,
      }),
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── lease acquire / renew ─────────────────────────────────────────────────
  router.post(`${BASE}/:cid/lease`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const body = bodyRecord(ctx.body);
    const owner = readOptionalText(body.owner, "owner") ?? identity.userId;
    const ttlMs = readTtlMs(body.ttlMs);
    const row = withConflict(() =>
      acquireAvatarComputerLease(ctx.repo, workspaceId, avatarId, ctx.params.cid as string, {
        owner,
        ttlMs,
        nowIso: ctx.now().toISOString(),
      }),
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── lease release ─────────────────────────────────────────────────────────
  router.post(`${BASE}/:cid/lease/release`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const owner = readOptionalText(bodyRecord(ctx.body).owner, "owner");
    const row = withConflict(() =>
      releaseAvatarComputerLease(ctx.repo, workspaceId, avatarId, ctx.params.cid as string, {
        owner,
        nowIso: ctx.now().toISOString(),
      }),
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── human takeover ────────────────────────────────────────────────────────
  router.post(`${BASE}/:cid/takeover`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const ttlMs = readTtlMs(bodyRecord(ctx.body).ttlMs);
    const row = withConflict(() =>
      takeoverAvatarComputer(ctx.repo, workspaceId, avatarId, ctx.params.cid as string, {
        userId: identity.userId,
        ttlMs,
        nowIso: ctx.now().toISOString(),
      }),
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── release back to the Avatar ────────────────────────────────────────────
  router.post(`${BASE}/:cid/release`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const row = withConflict(() =>
      releaseAvatarComputer(
        ctx.repo,
        workspaceId,
        avatarId,
        ctx.params.cid as string,
        ctx.now().toISOString(),
      ),
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── revoke ────────────────────────────────────────────────────────────────
  router.post(`${BASE}/:cid/revoke`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const row = revokeAvatarComputer(
      ctx.repo,
      workspaceId,
      avatarId,
      ctx.params.cid as string,
      ctx.now().toISOString(),
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── delete ────────────────────────────────────────────────────────────────
  router.delete(`${BASE}/:cid`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    if (!deleteAvatarComputer(ctx.repo, workspaceId, avatarId, ctx.params.cid as string)) {
      throw notFound("Computer not found");
    }
    return { body: { ok: true } };
  });
}
