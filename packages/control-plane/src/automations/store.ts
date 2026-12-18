/**
 * Automations persistence and the due-run scheduler.
 *
 * The tables belong to this slice, so the statements live here beside the row
 * mappers instead of widening the shared repository (`repo.db` is exposed for
 * exactly this). Every read that a caller can reach over HTTP is
 * workspace-scoped: an automation from another workspace is indistinguishable
 * from a missing one.
 *
 * The scheduler is intentionally small: `runDueAutomations` does one due check
 * inside a write transaction, and the timer is opt-in through
 * `DIRGHA_AUTOMATIONS_ENABLED=1`, unref'd so it never holds the process open.
 */

import type { AppContext } from "../http/context.ts";
import type { Repository } from "../db/repository.ts";
import { newId } from "../lib/crypto.ts";
import { nextRunAt, type AutomationTriggerType } from "./schedule.ts";

export type AutomationRunStatus = "queued" | "running" | "succeeded" | "failed" | "skipped";
export type AutomationRunTrigger = "schedule" | "manual" | "webhook";

export interface AutomationRow {
  id: string;
  workspaceId: string;
  name: string;
  prompt: string;
  triggerType: AutomationTriggerType;
  schedule: string | null;
  timezone: string | null;
  enabled: number;
  hookTokenHash: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

export interface AutomationRunRow {
  id: string;
  automationId: string;
  workspaceId: string;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  runId: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function toAutomation(row: Row): AutomationRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    prompt: str(row.prompt),
    triggerType: str(row.trigger_type) as AutomationTriggerType,
    schedule: nullableStr(row.schedule),
    timezone: nullableStr(row.timezone),
    enabled: num(row.enabled),
    hookTokenHash: nullableStr(row.hook_token_hash),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    lastRunAt: nullableStr(row.last_run_at),
    nextRunAt: nullableStr(row.next_run_at),
  };
}

function toAutomationRun(row: Row): AutomationRunRow {
  return {
    id: str(row.id),
    automationId: str(row.automation_id),
    workspaceId: str(row.workspace_id),
    status: str(row.status) as AutomationRunStatus,
    trigger: str(row.trigger) as AutomationRunTrigger,
    runId: nullableStr(row.run_id),
    error: nullableStr(row.error),
    createdAt: str(row.created_at),
    startedAt: nullableStr(row.started_at),
    finishedAt: nullableStr(row.finished_at),
  };
}

/** The public shape: the hook hash is never serialised, only the token once. */
export function automationDto(row: AutomationRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    prompt: row.prompt,
    triggerType: row.triggerType,
    schedule: row.schedule,
    timezone: row.timezone,
    enabled: row.enabled === 1,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastRunAt: row.lastRunAt,
    nextRunAt: row.nextRunAt,
  };
}

export function automationRunDto(row: AutomationRunRow): Record<string, unknown> {
  return {
    id: row.id,
    automationId: row.automationId,
    workspaceId: row.workspaceId,
    status: row.status,
    trigger: row.trigger,
    runId: row.runId,
    error: row.error,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

// ── automations ────────────────────────────────────────────────────────────

export function listAutomations(repo: Repository, workspaceId: string): AutomationRow[] {
  const rows = repo.db
    .prepare("SELECT * FROM automations WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC")
    .all(workspaceId) as Row[];
  return rows.map(toAutomation);
}

export function countAutomations(repo: Repository, workspaceId: string): number {
  const row = repo.db
    .prepare("SELECT COUNT(*) AS total FROM automations WHERE workspace_id = ?")
    .get(workspaceId) as Row;
  return num(row.total);
}

/** Workspace-scoped lookup: another workspace's row reads as missing. */
export function automationById(repo: Repository, workspaceId: string, id: string): AutomationRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM automations WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toAutomation(row) : undefined;
}

/** Unscoped lookup for the unauthenticated hook, which knows only its token. */
export function automationByIdUnscoped(repo: Repository, id: string): AutomationRow | undefined {
  const row = repo.db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as Row | undefined;
  return row ? toAutomation(row) : undefined;
}

export interface CreateAutomationInput {
  id: string;
  workspaceId: string;
  name: string;
  prompt: string;
  triggerType: AutomationTriggerType;
  schedule: string | null;
  timezone: string | null;
  hookTokenHash: string | null;
  createdBy: string;
  createdAt: string;
  nextRunAt: string | null;
}

export function createAutomation(repo: Repository, input: CreateAutomationInput): AutomationRow {
  repo.db
    .prepare(
      `INSERT INTO automations
         (id, workspace_id, name, prompt, trigger_type, schedule, timezone, enabled,
          hook_token_hash, created_by, created_at, updated_at, last_run_at, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.name,
      input.prompt,
      input.triggerType,
      input.schedule,
      input.timezone,
      input.hookTokenHash,
      input.createdBy,
      input.createdAt,
      input.createdAt,
      input.nextRunAt,
    );
  return automationById(repo, input.workspaceId, input.id) as AutomationRow;
}

export interface AutomationPatch {
  name?: string;
  prompt?: string;
  enabled?: number;
  schedule?: string | null;
  nextRunAt?: string | null;
  updatedAt: string;
}

export function updateAutomation(
  repo: Repository,
  workspaceId: string,
  id: string,
  patch: AutomationPatch,
): AutomationRow | undefined {
  const existing = automationById(repo, workspaceId, id);
  if (!existing) return undefined;
  repo.db
    .prepare(
      `UPDATE automations
          SET name = ?, prompt = ?, enabled = ?, schedule = ?, next_run_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(
      patch.name ?? existing.name,
      patch.prompt ?? existing.prompt,
      patch.enabled ?? existing.enabled,
      patch.schedule === undefined ? existing.schedule : patch.schedule,
      patch.nextRunAt === undefined ? existing.nextRunAt : patch.nextRunAt,
      patch.updatedAt,
      id,
      workspaceId,
    );
  return automationById(repo, workspaceId, id);
}

export function deleteAutomation(repo: Repository, workspaceId: string, id: string): boolean {
  const result = repo.db.prepare("DELETE FROM automations WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
  return Number(result.changes) > 0;
}

// ── runs ───────────────────────────────────────────────────────────────────

export interface CreateAutomationRunInput {
  id: string;
  automationId: string;
  workspaceId: string;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  runId: string | null;
  error?: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export function createAutomationRun(repo: Repository, input: CreateAutomationRunInput): AutomationRunRow {
  repo.db
    .prepare(
      `INSERT INTO automation_runs
         (id, automation_id, workspace_id, status, "trigger", run_id, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.automationId,
      input.workspaceId,
      input.status,
      input.trigger,
      input.runId,
      input.error ?? null,
      input.createdAt,
      input.startedAt ?? null,
      input.finishedAt ?? null,
    );
  return automationRunById(repo, input.id) as AutomationRunRow;
}

export function automationRunById(repo: Repository, id: string): AutomationRunRow | undefined {
  const row = repo.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(id) as Row | undefined;
  return row ? toAutomationRun(row) : undefined;
}

/** Latest first, capped so one busy automation cannot flood a response. */
export function listAutomationRuns(repo: Repository, automationId: string, limit = 50): AutomationRunRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM automation_runs WHERE automation_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(automationId, Math.min(Math.max(limit, 1), 50)) as Row[];
  return rows.map(toAutomationRun);
}

// ── scheduler ──────────────────────────────────────────────────────────────

export const AUTOMATION_SCHEDULER_INTERVAL_MS = 60_000;

/**
 * Queue one run for every enabled non-webhook automation whose `next_run_at`
 * is due, and advance its clock in the same transaction. The due row is
 * re-read under `BEGIN IMMEDIATE` and re-checked, so calling this twice for
 * the same due time (or from two ticks) creates exactly one run. Returns the
 * number of runs created.
 */
export function runDueAutomations(ctx: AppContext, now: Date): number {
  const nowIso = now.toISOString();
  const due = ctx.repo.db
    .prepare(
      `SELECT id FROM automations
        WHERE enabled = 1 AND trigger_type <> 'webhook'
          AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC`,
    )
    .all(nowIso) as Row[];

  let created = 0;
  for (const row of due) {
    const id = str(row.id);
    const queued = ctx.repo.transaction(() => {
      const fresh = automationByIdUnscoped(ctx.repo, id);
      if (!fresh || fresh.enabled !== 1 || fresh.triggerType === "webhook") return false;
      if (!fresh.nextRunAt || fresh.nextRunAt > nowIso) return false;

      let next: string | null = null;
      try {
        next = nextRunAt(fresh.triggerType, fresh.schedule, now)?.toISOString() ?? null;
      } catch {
        // Stored rows are validated on write; a corrupt one stops scheduling
        // instead of spinning on the same due time forever.
        next = null;
      }

      createAutomationRun(ctx.repo, {
        id: newId("arun"),
        automationId: fresh.id,
        workspaceId: fresh.workspaceId,
        status: "queued",
        trigger: "schedule",
        runId: null,
        createdAt: nowIso,
      });
      ctx.repo.db
        .prepare("UPDATE automations SET last_run_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?")
        .run(nowIso, next, nowIso, fresh.id);
      return true;
    });
    if (queued) created += 1;
  }
  return created;
}

let schedulerTimer: NodeJS.Timeout | null = null;

export function automationsSchedulerEnabled(): boolean {
  return process.env.DIRGHA_AUTOMATIONS_ENABLED === "1";
}

export interface AutomationSchedulerHandle {
  intervalMs: number;
  stop(): void;
}

/**
 * Start the 60s due-run tick, but only when `DIRGHA_AUTOMATIONS_ENABLED=1`.
 * The timer is module-local and unref'd; `createApp` has no shutdown hook, so
 * the server (or a test) stops it through the returned handle.
 */
export function startAutomationScheduler(
  ctx: AppContext,
  options: { intervalMs?: number } = {},
): AutomationSchedulerHandle | null {
  if (!automationsSchedulerEnabled()) return null;
  const intervalMs = options.intervalMs ?? AUTOMATION_SCHEDULER_INTERVAL_MS;
  if (schedulerTimer !== null) return { intervalMs, stop: stopAutomationScheduler };
  schedulerTimer = setInterval(() => {
    try {
      runDueAutomations(ctx, new Date());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[automations] due-run sweep failed: ${message}\n`);
    }
  }, intervalMs);
  schedulerTimer.unref?.();
  return { intervalMs, stop: stopAutomationScheduler };
}

/** Idempotent: stopping twice is a no-op. */
export function stopAutomationScheduler(): void {
  if (schedulerTimer === null) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}
