/**
 * Settings state backed entirely by SQLite. No example rows, no sample counts.
 * A fresh workspace returns empty lists and zeros until the user creates data.
 */

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import type { AppContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { canonicalizeJcs, newId, sha256Hex } from "../lib/crypto.ts";
import { lokahiCheck } from "../workspaces/files.ts";
import type {
  DeviceRow,
  DeviceTaskAction,
  DeviceTaskRow,
  WorkspaceInstructionRow,
  WorkspaceIssueRow,
  WorkspaceSkillRow,
} from "../types.ts";
import type { Router } from "../http/router.ts";

const INSTRUCTION_SCOPES = ["workspace", "personal"] as const;
const ISSUE_STATUSES = ["todo", "in_progress", "in_review", "done", "cancelled"] as const;
const ISSUE_PRIORITIES = ["low", "medium", "high", "urgent"] as const;

function parseList(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function instructionDto(row: WorkspaceInstructionRow): Record<string, unknown> {
  return {
    workspaceId: row.workspaceId,
    scope: row.scope,
    content: row.content,
    updatedAt: row.updatedAt,
    tokenCount: Math.ceil(row.content.length / 4),
  };
}

export function skillDto(row: WorkspaceSkillRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    trigger: row.trigger,
    body: row.body,
    enabled: row.enabled === 1,
    createdAt: row.createdAt,
  };
}

export function issueDto(row: WorkspaceIssueRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    key: row.key,
    title: row.title,
    status: row.status,
    priority: row.priority,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function deviceDto(row: DeviceRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    hostname: row.hostname,
    platform: row.platform,
    repo: row.repo,
    branch: row.branch,
    models: parseList(row.modelsJson),
    lastSeenAt: row.lastSeenAt,
  };
}

const DEVICE_TASK_ACTIONS = ["git_status", "git_diff", "npm_test", "read_file"] as const;

function parseRecord(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function deviceTaskDto(row: DeviceTaskRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    deviceId: row.deviceId,
    action: row.action,
    args: parseRecord(row.argsJson),
    status: row.status,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    output: row.output,
    reason: row.reason,
    verdict: row.verdict,
    signerFingerprint: row.signerFingerprint,
    signerPublicKeyPem: row.signerPublicKeyPem,
    signedTrace: row.signedTraceJson ? parseRecord(row.signedTraceJson) : null,
  };
}

function readFilePath(args: Record<string, unknown>): string {
  if (typeof args.path === "string") return args.path;
  if (typeof args.target === "string") return args.target;
  return "";
}

/** Lokahi decides before a task is persisted; an absent path fails closed. */
function lokahiTaskCheck(action: DeviceTaskAction, args: Record<string, unknown>) {
  if (action === "read_file") {
    const path = readFilePath(args);
    if (!path) return { verdict: "REFUSE" as const, reason: 'Field "args.path" is required for read_file' };
    return lokahiCheck("read", path);
  }
  // The three checks are fixed in-process commands with no caller-supplied path.
  return lokahiCheck("read", ".");
}

/**
 * Verify the bridge's RFC-8785 + Ed25519 trace entry against the supplied
 * public key. The signature, digest and fingerprint must all agree; malformed
 * input is refused rather than ignored.
 */
function verifySignedBridgeTrace(entry: unknown, publicKeyPem: string): { valid: boolean; reason: string } {
  if (!isRecord(entry)) return { valid: false, reason: "trace_missing" };
  if (entry.signature_algorithm !== "RFC8785-Ed25519") {
    return { valid: false, reason: "signature_algorithm_unsupported" };
  }
  if (typeof entry.signature !== "string" || !entry.signature.startsWith("ed25519:")) {
    return { valid: false, reason: "signature_format_invalid" };
  }
  if (typeof entry.sha256 !== "string" || typeof entry.signer_key_fingerprint !== "string") {
    return { valid: false, reason: "trace_metadata_invalid" };
  }
  const unsigned: Record<string, unknown> = { ...entry };
  delete unsigned.signature;
  delete unsigned.signer_key_fingerprint;
  delete unsigned.sha256;
  let canonical: string;
  try {
    canonical = canonicalizeJcs(unsigned);
  } catch (error) {
    return { valid: false, reason: `canonicalization_failed:${error instanceof Error ? error.message : String(error)}` };
  }
  if (sha256Hex(canonical) !== entry.sha256) return { valid: false, reason: "sha256_mismatch" };
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    return { valid: false, reason: "public_key_invalid" };
  }
  const fingerprint = sha256Hex(publicKey.export({ type: "spki", format: "der" }));
  if (entry.signer_key_fingerprint !== fingerprint) {
    return { valid: false, reason: "signer_fingerprint_mismatch" };
  }
  const signatureBytes = Buffer.from(entry.signature.slice("ed25519:".length), "base64");
  if (signatureBytes.length === 0) return { valid: false, reason: "signature_empty" };
  let ok = false;
  try {
    ok = cryptoVerify(null, Buffer.from(canonical, "utf8"), publicKey, signatureBytes);
  } catch {
    ok = false;
  }
  return ok ? { valid: true, reason: "verified" } : { valid: false, reason: "ed25519_verification_failed" };
}

/** Read an optional result string without rejecting a legitimate empty output. */
function resultField(body: unknown, field: string, maxLength: number): string | null {
  const record = isRecord(body) ? body : {};
  const value = record[field];
  return typeof value === "string" ? value.slice(0, maxLength) : null;
}

export function registerStateRoutes(router: Router, _ctx: AppContext): void {
  // ── instructions ──────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/instructions", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const instructions = ctx.repo.listInstructions(ctx.params.wid as string).map(instructionDto);
    return { body: { instructions } };
  });

  router.put("/api/v1/workspaces/:wid/instructions", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const scope = optionalString(ctx.body, "scope") ?? "workspace";
    if (!(INSTRUCTION_SCOPES as readonly string[]).includes(scope)) {
      throw badRequest(`Field "scope" must be one of ${INSTRUCTION_SCOPES.join(", ")}`);
    }
    const content = optionalString(ctx.body, "content") ?? "";
    if (content.length > 8000) throw badRequest('Field "content" exceeds 8000 characters');
    const row = ctx.repo.saveInstruction(workspaceId, scope, content, ctx.now().toISOString());
    return { body: { instruction: instructionDto(row) } };
  });

  // ── skills ────────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/skills", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const skills = ctx.repo.listSkills(ctx.params.wid as string).map(skillDto);
    return { body: { skills } };
  });

  router.post("/api/v1/workspaces/:wid/skills", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const row = ctx.repo.createSkill({
      id: newId("skl"),
      workspaceId,
      name: requireString(ctx.body, "name", { maxLength: 120 }),
      trigger: requireString(ctx.body, "trigger", { maxLength: 200 }),
      body: requireString(ctx.body, "body", { maxLength: 8000 }),
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { skill: skillDto(row) } };
  });

  router.patch("/api/v1/workspaces/:wid/skills/:sid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = isRecord(ctx.body) ? ctx.body : {};
    const patch: { name?: string; trigger?: string; body?: string; enabled?: number } = {};
    if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim().slice(0, 120);
    if (typeof body.trigger === "string" && body.trigger.trim()) patch.trigger = body.trigger.trim().slice(0, 200);
    if (typeof body.body === "string" && body.body.trim()) patch.body = body.body.trim().slice(0, 8000);
    if (typeof body.enabled === "boolean") patch.enabled = body.enabled ? 1 : 0;
    const row = ctx.repo.updateSkill(workspaceId, ctx.params.sid as string, patch);
    if (!row) throw notFound("Skill not found");
    return { body: { skill: skillDto(row) } };
  });

  router.delete("/api/v1/workspaces/:wid/skills/:sid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    if (!ctx.repo.deleteSkill(workspaceId, ctx.params.sid as string)) throw notFound("Skill not found");
    return { body: { ok: true } };
  });

  // ── issues ────────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/issues", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const issues = ctx.repo.listIssues(ctx.params.wid as string).map(issueDto);
    const counts: Record<string, number> = { todo: 0, in_progress: 0, in_review: 0, done: 0, cancelled: 0 };
    for (const issue of issues) counts[String(issue.status)] = (counts[String(issue.status)] ?? 0) + 1;
    return { body: { issues, counts } };
  });

  router.post("/api/v1/workspaces/:wid/issues", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const status = optionalString(ctx.body, "status") ?? "todo";
    if (!(ISSUE_STATUSES as readonly string[]).includes(status)) {
      throw badRequest(`Field "status" must be one of ${ISSUE_STATUSES.join(", ")}`);
    }
    const priority = optionalString(ctx.body, "priority") ?? "medium";
    if (!(ISSUE_PRIORITIES as readonly string[]).includes(priority)) {
      throw badRequest(`Field "priority" must be one of ${ISSUE_PRIORITIES.join(", ")}`);
    }
    const key = optionalString(ctx.body, "key") ?? `DIR-${Date.now().toString(36).toUpperCase().slice(-4)}`;
    const row = ctx.repo.createIssue({
      id: newId("iss"),
      workspaceId,
      key: key.slice(0, 40),
      title: requireString(ctx.body, "title", { maxLength: 300 }),
      status,
      priority,
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { issue: issueDto(row) } };
  });

  router.patch("/api/v1/workspaces/:wid/issues/:iid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = isRecord(ctx.body) ? ctx.body : {};
    const patch: { title?: string; status?: string; priority?: string } = {};
    if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim().slice(0, 300);
    if (typeof body.status === "string" && (ISSUE_STATUSES as readonly string[]).includes(body.status)) patch.status = body.status;
    if (typeof body.priority === "string" && (ISSUE_PRIORITIES as readonly string[]).includes(body.priority)) patch.priority = body.priority;
    const row = ctx.repo.updateIssue(workspaceId, ctx.params.iid as string, patch, ctx.now().toISOString());
    if (!row) throw notFound("Issue not found");
    return { body: { issue: issueDto(row) } };
  });

  router.delete("/api/v1/workspaces/:wid/issues/:iid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    if (!ctx.repo.deleteIssue(workspaceId, ctx.params.iid as string)) throw notFound("Issue not found");
    return { body: { ok: true } };
  });

  // ── devices & live usage counts ───────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/devices", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const devices = ctx.repo.listDevices(ctx.params.wid as string).map(deviceDto);
    return { body: { devices } };
  });

  router.post("/api/v1/devices/register", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId", { maxLength: 120 });
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const deviceId = optionalString(ctx.body, "deviceId") ?? newId("dev");
    const existing = ctx.repo.deviceById(deviceId);
    if (existing && existing.workspaceId !== workspaceId) throw notFound("Device not found");
    const models = isRecord(ctx.body) && Array.isArray(ctx.body.models) ? ctx.body.models : [];
    const row = ctx.repo.registerDevice({
      id: deviceId,
      workspaceId,
      userId: identity.userId,
      hostname: requireString(ctx.body, "hostname", { maxLength: 200 }),
      platform: requireString(ctx.body, "platform", { maxLength: 100 }),
      repo: optionalString(ctx.body, "repo") ?? null,
      branch: optionalString(ctx.body, "branch") ?? null,
      modelsJson: JSON.stringify(models.slice(0, 100)),
      lastSeenAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { device: deviceDto(row) } };
  });

  router.post("/api/v1/devices/heartbeat", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const deviceId = requireString(ctx.body, "deviceId", { maxLength: 120 });
    const device = ctx.repo.deviceById(deviceId);
    if (!device) throw notFound("Device not found");
    requireWorkspaceRole(ctx, identity, device.workspaceId, "approver");
    const updated = ctx.repo.heartbeatDevice(deviceId, ctx.now().toISOString());
    return { body: { device: updated ? deviceDto(updated) : null } };
  });

  // ── bidirectional device task queue ──────────────────────────────────────
  // The app queues a scoped check; the bridge polls it over an outbound-only
  // Bearer-token connection and returns a signed verdict. Every mutation is
  // workspace-scoped and Lokahi gates the queue before anything is persisted.
  router.post("/api/v1/workspaces/:wid/devices/:deviceId/tasks", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const deviceId = ctx.params.deviceId as string;
    const device = ctx.repo.deviceById(deviceId);
    if (!device || device.workspaceId !== workspaceId) throw notFound("Device not found");

    const action = requireString(ctx.body, "action", { maxLength: 40 });
    if (!(DEVICE_TASK_ACTIONS as readonly string[]).includes(action)) {
      throw badRequest(`Field "action" must be one of ${DEVICE_TASK_ACTIONS.join(", ")}`);
    }
    const args = isRecord(ctx.body) && isRecord(ctx.body.args) ? ctx.body.args : {};
    const argsJson = JSON.stringify(args);
    if (argsJson.length > 4000) throw badRequest('Field "args" is too large');

    const decision = lokahiTaskCheck(action as DeviceTaskAction, args);
    if (decision.verdict !== "ALLOW") throw forbidden(decision.reason);

    const row = ctx.repo.createDeviceTask({
      id: newId("dtsk"),
      workspaceId,
      deviceId,
      action: action as DeviceTaskAction,
      argsJson,
      createdBy: identity.userId,
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { task: deviceTaskDto(row) } };
  });

  /** Outbound poll for `dirgha connect`; the Bearer token scopes the device. */
  router.get("/api/v1/devices/:deviceId/tasks/next", async (ctx) => {
    const identity = requireIdentity(ctx);
    const deviceId = ctx.params.deviceId as string;
    const device = ctx.repo.deviceById(deviceId);
    if (!device) throw notFound("Device not found");
    requireWorkspaceRole(ctx, identity, device.workspaceId, "approver");
    const task = ctx.repo.claimNextDeviceTask(deviceId, ctx.now().toISOString());
    return { body: { task: task ? deviceTaskDto(task) : null } };
  });

  /** Submit the local execution output plus its Ed25519-signed trace verdict. */
  router.post("/api/v1/devices/:deviceId/tasks/:taskId/result", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const deviceId = ctx.params.deviceId as string;
    const device = ctx.repo.deviceById(deviceId);
    if (!device) throw notFound("Device not found");
    requireWorkspaceRole(ctx, identity, device.workspaceId, "approver");

    const task = ctx.repo.deviceTaskById(ctx.params.taskId as string);
    if (!task || task.deviceId !== deviceId) throw notFound("Device task not found");
    if (task.status !== "running") throw conflict("Device task is not running");

    const status = requireString(ctx.body, "status", { maxLength: 20 });
    if (status !== "completed" && status !== "refused") {
      throw badRequest('Field "status" must be "completed" or "refused"');
    }
    const publicKeyPem = requireString(ctx.body, "publicKeyPem", { maxLength: 20_000 });
    const verification = verifySignedBridgeTrace(isRecord(ctx.body) ? ctx.body.signedTrace : undefined, publicKeyPem);
    if (!verification.valid) throw badRequest(`Invalid signed trace: ${verification.reason}`);

    const trace = ctx.body as Record<string, unknown>;
    const signedTrace = trace.signedTrace as Record<string, unknown>;
    const expectedAction = task.action === "read_file" ? "read_file" : "check";
    if (signedTrace.action !== expectedAction) {
      throw badRequest("Signed trace action does not match the queued task");
    }
    const verdict = status === "completed" ? "ALLOW" : "REFUSE";
    if (signedTrace.verdict !== verdict) {
      throw badRequest("Signed trace verdict does not match the reported status");
    }

    const updated = ctx.repo.completeDeviceTask({
      id: task.id,
      deviceId,
      status,
      verdict,
      completedAt: ctx.now().toISOString(),
      output: resultField(ctx.body, "output", 100_000),
      reason: resultField(ctx.body, "reason", 2_000),
      signedTraceJson: JSON.stringify(signedTrace),
      signerPublicKeyPem: publicKeyPem,
      signerFingerprint: String(signedTrace.signer_key_fingerprint ?? ""),
    });
    if (!updated) throw conflict("Device task could not be completed");
    return { body: { task: deviceTaskDto(updated) } };
  });

  /** Signed verdicts for the /app device panel. */
  router.get("/api/v1/workspaces/:wid/devices/:deviceId/tasks", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const deviceId = ctx.params.deviceId as string;
    const device = ctx.repo.deviceById(deviceId);
    if (!device || device.workspaceId !== workspaceId) throw notFound("Device not found");
    const tasks = ctx.repo.listDeviceTasks(workspaceId, deviceId).map(deviceTaskDto);
    return { body: { tasks } };
  });

  router.get("/api/v1/workspaces/:wid/activity-stats", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    return { body: ctx.repo.activityStats(ctx.params.wid as string, identity.userId) };
  });
}
