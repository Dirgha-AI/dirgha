/**
 * Background / parallel agent runs and their dashboard.
 *
 * One manager owns the runs of a session: a bounded queue, per-run state,
 * token usage, the last output line, and stop/attach handles. Write-capable
 * agents run inside an isolated workspace (see worktree.ts); read-only
 * agents run in the caller's cwd.
 *
 * Records are mirrored to a dashboard store (`~/.dirgha/agents/runs.json`
 * in production) so `dirgha agents status` can show runs from another
 * process. A stop requested through that file is reconciled the next time
 * the owning manager lists or persists its runs.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentWritesFiles,
  effectiveAgentTools,
  type CustomAgentDefinition,
} from "./definitions.js";
import type { AgentWorkspace, WorkspaceIsolator } from "./worktree.js";
import { filterPersistedRecordMetadataForRead } from "../context/session-read-gate.js";
import { redactMemoryText } from "../context/memory-policy.js";

export type BackgroundAgentState =
  | "queued"
  | "running"
  | "stop-requested"
  | "completed"
  | "failed"
  | "canceled";

export interface AgentTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface BackgroundAgentRecord {
  id: string;
  name: string;
  task: string;
  state: BackgroundAgentState;
  tools: string[];
  usage: AgentTokenUsage;
  lastLine: string;
  outputTail?: string;
  sessionId?: string;
  worktree?: string;
  error?: string;
  stopRequested?: boolean;
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
}

export type BackgroundMetadataRead =
  | { kind: "ok"; metadata: BackgroundAgentReadMetadata }
  | { kind: "poisoned" | "invalid"; rules: string[] };

export interface BackgroundAgentReadMetadata {
  id: string;
  name: string;
  task: string;
  state: BackgroundAgentState;
  tools: string[];
  usage: { inputTokens: number; outputTokens: number };
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  stopRequested?: boolean;
  error?: string;
}

function publicBackgroundAgentId(value: string): string {
  // Memory redaction deliberately preserves some word characters. An email
  // embedded in an opaque id therefore needs this id-specific projection too.
  // Match the raw id internally, but expose only a bounded, inert diagnostic.
  // Keep the conventional prefix separate: the memory redactor's email match
  // can otherwise consume it along with the local part.
  const prefix = value.startsWith("agt_") ? "agt_" : "";
  const redacted = prefix + redactMemoryText(value.slice(prefix.length)).replace(
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
    "[redacted-email]",
  );
  return /^[\w.[\]-]{1,160}$/.test(redacted)
    ? redacted
    : "[redacted-agent-id]";
}

function metadataTimestamp(value: unknown): value is number {
  // JSON from another process is untyped. Bounds do not silently clamp values.
  return typeof value === "number" && Number.isFinite(value) && value >= 0 &&
    value <= Date.now() + 24 * 60 * 60 * 1000;
}

function completeMetadataShape(record: BackgroundAgentRecord): boolean {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const usage = record.usage as unknown;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return false;
  const counters = usage as Record<string, unknown>;
  return typeof record.id === "string" && record.id.length > 0 && record.id.length <= 1024 &&
    typeof record.name === "string" && typeof record.task === "string" &&
    KNOWN_STATES.has(record.state) && Array.isArray(record.tools) &&
    record.tools.every((tool) => typeof tool === "string") &&
    ["inputTokens", "outputTokens"].every((key) =>
      typeof counters[key] === "number" && Number.isSafeInteger(counters[key]) && counters[key]! >= 0) &&
    metadataTimestamp(record.createdAt) && metadataTimestamp(record.updatedAt) &&
    (record.startedAt === undefined || metadataTimestamp(record.startedAt)) &&
    (record.sessionId === undefined || typeof record.sessionId === "string") &&
    (record.sessionId === undefined || (typeof record.sessionId === "string" && record.sessionId.length <= 1024)) &&
    (record.lastLine === undefined || (typeof record.lastLine === "string" && record.lastLine.length <= 4_194_304)) &&
    (record.outputTail === undefined || (typeof record.outputTail === "string" && record.outputTail.length <= 4_194_304)) &&
    (record.error === undefined || (typeof record.error === "string" && record.error.length <= 65_536)) &&
    (record.stopRequested === undefined || typeof record.stopRequested === "boolean");
}

export interface BackgroundRunInput {
  definition: CustomAgentDefinition;
  task: string;
  cwd: string;
  knownTools: Iterable<string>;
}

export interface BackgroundRunResumeEvent {
  seq: number;
  type: string;
  at: number;
  state?: string;
  lastLine?: string;
  usage?: AgentTokenUsage;
  sessionId?: string;
}

/** Prior checkpoint handed to a runner when a durable job resumes. */
export interface BackgroundRunResume {
  attempt: number;
  fromSeq: number;
  previousLastLine: string;
  previousUsage: AgentTokenUsage;
  events: BackgroundRunResumeEvent[];
  sessionId?: string;
  outputTail?: string;
}

export interface BackgroundRunRequest {
  definition: CustomAgentDefinition;
  task: string;
  prompt: string;
  toolAllowlist: string[];
  cwd: string;
  model?: string;
  resume?: BackgroundRunResume;
}

export interface BackgroundRunUpdate {
  usage?: AgentTokenUsage;
  lastLine?: string;
  sessionId?: string;
}

export interface BackgroundRunHooks {
  signal: AbortSignal;
  update(patch: BackgroundRunUpdate): void;
}

export interface BackgroundRunResult {
  output: string;
  usage: AgentTokenUsage;
  sessionId?: string;
}

export interface BackgroundRunner {
  run(request: BackgroundRunRequest, hooks: BackgroundRunHooks): Promise<BackgroundRunResult>;
}

export interface DashboardStore {
  load(): BackgroundAgentRecord[];
  save(records: readonly BackgroundAgentRecord[]): void;
  /** Ask a run to stop; returns false when the id is unknown or finished. */
  requestStop(id: string): boolean;
}

export interface BackgroundAgentManagerOptions {
  runner: BackgroundRunner;
  isolate?: WorkspaceIsolator;
  store?: DashboardStore;
  maxConcurrent?: number;
  now?: () => number;
  idFactory?: () => string;
  outputTailLimit?: number;
}

export class BackgroundAgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackgroundAgentError";
  }
}

/** Persisted values are validated/scanned before any session or DB lookup. */
export function readBackgroundAgentMetadata(record: BackgroundAgentRecord): BackgroundMetadataRead {
  if (!completeMetadataShape(record)) return { kind: "invalid", rules: [] };
  const scan = filterPersistedRecordMetadataForRead(record, "background agent run metadata");
  if (scan.dropped > 0) return { kind: "poisoned", rules: scan.rules };
  return {
    kind: "ok",
    metadata: {
      id: publicBackgroundAgentId(record.id), name: redactMemoryText(record.name),
      task: redactMemoryText(record.task), state: record.state,
      tools: record.tools.map((tool) => redactMemoryText(tool)),
      usage: {
        inputTokens: record.usage.inputTokens,
        outputTokens: record.usage.outputTokens,
      },
      createdAt: record.createdAt, updatedAt: record.updatedAt,
      ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
      ...(record.stopRequested !== undefined ? { stopRequested: record.stopRequested } : {}),
      ...(record.error !== undefined ? { error: redactMemoryText(record.error) } : {}),
    },
  };
}

/** Never returns sessionId, lastLine, outputTail, stop-control, or unknown fields. */
export type PublicBackgroundMetadata = Omit<BackgroundAgentReadMetadata, "stopRequested" | "task"> & { task?: string };

export function publicBackgroundAgentMetadata(
  metadata: BackgroundAgentReadMetadata,
  includeTask = false,
): PublicBackgroundMetadata {
  const { stopRequested: _stopRequested, ...lifecycle } = metadata;
  const safe = { ...lifecycle, tools: [...metadata.tools], usage: { ...metadata.usage } };
  if (includeTask) return safe;
  const { task: _task, ...withoutTask } = safe;
  return withoutTask;
}

const TERMINAL: ReadonlySet<BackgroundAgentState> = new Set([
  "completed",
  "failed",
  "canceled",
]);

const BACKGROUND_RECORD_CAP = 100;

export function isTerminalAgentState(state: BackgroundAgentState): boolean {
  return TERMINAL.has(state);
}

export type BackgroundAgentLookup =
  | { kind: "found"; record: BackgroundAgentRecord }
  | { kind: "not-found" }
  | { kind: "ambiguous"; matches: string[] };

/** Resolve an exact id or one unambiguous id prefix from a durable snapshot. */
export function lookupBackgroundAgent(
  records: readonly BackgroundAgentRecord[],
  id: string,
): BackgroundAgentLookup {
  // Match the opaque persisted id exactly; redact only diagnostic candidates.
  // Redaction before matching could turn distinct ids into false matches.
  if (id.length === 0 || id.length > 1024) return { kind: "not-found" };
  const exact = records.find((record) => record.id === id);
  if (exact) return { kind: "found", record: cloneRecord(exact) };
  const matches = records.filter((record) => record.id.startsWith(id));
  if (matches.length === 1) return { kind: "found", record: cloneRecord(matches[0]!) };
  if (matches.length > 1) {
    return { kind: "ambiguous", matches: matches.map((record) => publicBackgroundAgentId(record.id)) };
  }
  return { kind: "not-found" };
}

export type BackgroundAgentWaitOutcome =
  | { status: "terminal"; record: PublicBackgroundMetadata; waitedMs: number }
  | { status: "metadata-refused"; reason: "invalid" | "poisoned"; rules: string[]; waitedMs: number }
  | { status: "timeout"; record: PublicBackgroundMetadata | null; waitedMs: number }
  | { status: "not-found"; waitedMs: number }
  | { status: "ambiguous"; matches: string[]; waitedMs: number };

export interface DurableBackgroundWaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait for a terminal state written by the owning BackgroundAgentManager.
 * The durable lifecycle record is completion evidence: queued/running records
 * and their timestamps never count as completion. Unknown ids fail promptly.
 */
export async function waitForDurableBackgroundAgent(
  store: Pick<DashboardStore, "load">,
  id: string,
  opts: DurableBackgroundWaitOptions = {},
): Promise<BackgroundAgentWaitOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? delay;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const pollIntervalMs = Math.max(1, opts.pollIntervalMs ?? 100);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new BackgroundAgentError("wait timeout must be a non-negative finite number");
  }
  const started = now();
  const deadline = started + timeoutMs;
  let latest: PublicBackgroundMetadata | null = null;

  while (true) {
    const lookup = lookupBackgroundAgent(store.load(), id);
    const waitedMs = Math.max(0, now() - started);
    if (lookup.kind === "not-found") return { status: "not-found", waitedMs };
    if (lookup.kind === "ambiguous") {
      return { status: "ambiguous", matches: lookup.matches, waitedMs };
    }
    const read = readBackgroundAgentMetadata(lookup.record);
    if (read.kind !== "ok") {
      return { status: "metadata-refused", reason: read.kind, rules: read.rules, waitedMs };
    }
    latest = publicBackgroundAgentMetadata(read.metadata);
    if (isTerminalAgentState(latest.state)) {
      return { status: "terminal", record: latest, waitedMs };
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      return { status: "timeout", record: latest, waitedMs: Math.max(0, now() - started) };
    }
    await sleep(Math.min(pollIntervalMs, remaining));
  }
}

interface Waiter {
  resolve(record: BackgroundAgentRecord): void;
}

export class BackgroundAgentManager {
  private readonly records = new Map<string, BackgroundAgentRecord>();
  private readonly inputs = new Map<string, BackgroundRunInput>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly waiters = new Map<string, Waiter[]>();
  private readonly queue: string[] = [];
  private active = 0;

  private readonly runner: BackgroundRunner;
  private readonly isolate?: WorkspaceIsolator;
  private readonly store?: DashboardStore;
  private readonly maxConcurrent: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly outputTailLimit: number;

  constructor(opts: BackgroundAgentManagerOptions) {
    this.runner = opts.runner;
    this.isolate = opts.isolate;
    this.store = opts.store;
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 3);
    this.now = opts.now ?? Date.now;
    this.idFactory = opts.idFactory ?? (() => `agt_${randomUUID().slice(0, 8)}`);
    this.outputTailLimit = Math.max(200, opts.outputTailLimit ?? 4000);
  }

  /**
   * Queue one run and return its record immediately. Throws when a
   * write-capable agent has no worktree isolator configured: silently
   * letting parallel writers share a working tree is not an option.
   */
  spawn(input: BackgroundRunInput): BackgroundAgentRecord {
    const tools = effectiveAgentTools(input.definition, input.knownTools);
    if (agentWritesFiles(tools) && !this.isolate) {
      throw new BackgroundAgentError(
        `agent ${JSON.stringify(input.definition.name)} can write files (${tools.join(", ")}) ` +
          "but no worktree isolator is configured; refusing to run it unisolated",
      );
    }
    let id = this.idFactory();
    while (this.records.has(id)) id = this.idFactory();
    const timestamp = this.now();
    const record: BackgroundAgentRecord = {
      id,
      name: input.definition.name,
      task: input.task,
      state: "queued",
      tools,
      usage: { inputTokens: 0, outputTokens: 0 },
      lastLine: "waiting for a slot",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.records.set(id, record);
    this.inputs.set(id, input);
    this.prune();
    this.queue.push(id);
    this.persist();
    this.drain();
    return cloneRecord(record);
  }

  /** Bound memory in long sessions: drop the oldest finished records. */
  private prune(): void {
    const excess = this.records.size - BACKGROUND_RECORD_CAP;
    if (excess <= 0) return;
    const finished = [...this.records.values()]
      .filter((record) => TERMINAL.has(record.state))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    for (const record of finished.slice(0, excess)) this.records.delete(record.id);
  }

  /** Records with externally requested stops applied, newest activity first. */
  list(): BackgroundAgentRecord[] {
    this.reconcileStopRequests();
    return [...this.records.values()]
      .map(cloneRecord)
      .sort((a, b) => this.rank(a) - this.rank(b) || b.updatedAt - a.updatedAt);
  }

  get(id: string): BackgroundAgentRecord | undefined {
    this.reconcileStopRequests();
    const record = this.records.get(id) ?? this.findByPrefix(id);
    return record ? cloneRecord(record) : undefined;
  }

  /** Abort a queued or running run. Returns false for unknown/finished ids. */
  stop(id: string): boolean {
    const record = this.records.get(id) ?? this.findByPrefix(id);
    if (!record || TERMINAL.has(record.state)) return false;
    record.stopRequested = true;
    record.updatedAt = this.now();
    if (record.state === "queued") {
      record.state = "canceled";
      record.lastLine = "canceled before start";
      this.settle(record);
    } else if (record.state === "running" || record.state === "stop-requested") {
      record.state = "stop-requested";
      record.lastLine = "stop requested";
      this.controllers.get(record.id)?.abort();
    }
    this.persist();
    return true;
  }

  stopAll(): void {
    for (const record of [...this.records.values()]) {
      if (!TERMINAL.has(record.state)) this.stop(record.id);
    }
  }

  wait(id: string): Promise<BackgroundAgentRecord> {
    const record = this.records.get(id) ?? this.findByPrefix(id);
    if (!record) return Promise.reject(new BackgroundAgentError(`unknown agent run ${id}`));
    if (TERMINAL.has(record.state)) return Promise.resolve(cloneRecord(record));
    return new Promise<BackgroundAgentRecord>((resolve) => {
      const list = this.waiters.get(record.id) ?? [];
      list.push({ resolve });
      this.waiters.set(record.id, list);
    });
  }

  renderDashboard(): string {
    return renderAgentDashboard(this.list(), { now: this.now() });
  }

  private findByPrefix(id: string): BackgroundAgentRecord | undefined {
    if (id.length === 0) return undefined;
    const matches = [...this.records.values()].filter((record) => record.id.startsWith(id));
    return matches.length === 1 ? matches[0] : undefined;
  }

  private rank(record: BackgroundAgentRecord): number {
    switch (record.state) {
      case "running":
      case "stop-requested":
        return 0;
      case "queued":
        return 1;
      default:
        return 2;
    }
  }

  private drain(): void {
    while (this.active < this.maxConcurrent) {
      const id = this.queue.shift();
      if (!id) return;
      const record = this.records.get(id);
      const input = this.inputs.get(id);
      if (!record || !input || record.state !== "queued") continue;
      this.active++;
      void this.runOne(record, input)
        .catch(() => undefined)
        .finally(() => {
          this.active--;
          this.drain();
        });
    }
  }

  private async runOne(record: BackgroundAgentRecord, input: BackgroundRunInput): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(record.id, controller);
    record.state = "running";
    record.startedAt = this.now();
    record.updatedAt = record.startedAt;
    record.lastLine = "starting";
    this.persist();

    let workspace: AgentWorkspace | undefined;
    try {
      if (agentWritesFiles(record.tools)) {
        workspace = await this.isolate!.create({ id: record.id, baseCwd: input.cwd });
        record.worktree = workspace.dir;
        record.updatedAt = this.now();
        this.persist();
      }

      if (controller.signal.aborted || record.stopRequested) {
        record.state = "canceled";
        record.lastLine = "stopped before start";
        return;
      }

      const request: BackgroundRunRequest = {
        definition: input.definition,
        task: input.task,
        prompt: buildRunPrompt(input.definition, input.task),
        toolAllowlist: record.tools,
        cwd: workspace?.dir ?? input.cwd,
        ...(input.definition.model !== undefined ? { model: input.definition.model } : {}),
      };
      const result = await this.runner.run(request, {
        signal: controller.signal,
        update: (patch) => {
          if (patch.usage) record.usage = { ...patch.usage };
          if (patch.lastLine !== undefined) record.lastLine = oneLine(patch.lastLine, 160);
          if (patch.sessionId) record.sessionId = patch.sessionId;
          record.updatedAt = this.now();
          this.persist();
        },
      });

      record.usage = { ...result.usage };
      record.outputTail = tailOf(result.output, this.outputTailLimit);
      if (result.sessionId) record.sessionId = result.sessionId;
      const last = lastLineOf(result.output);
      if (last.length > 0) record.lastLine = oneLine(last, 160);
      if (controller.signal.aborted || record.stopRequested) {
        record.state = "canceled";
      } else {
        record.state = "completed";
        if (record.lastLine === "starting") record.lastLine = "(no output)";
      }
    } catch (error) {
      if (controller.signal.aborted || record.stopRequested) {
        record.state = "canceled";
        record.lastLine = "stopped";
      } else {
        record.state = "failed";
        record.error = error instanceof Error ? error.message : String(error);
        record.lastLine = oneLine(record.error, 160);
      }
    } finally {
      if (workspace) await workspace.cleanup().catch(() => undefined);
      this.controllers.delete(record.id);
      this.inputs.delete(record.id);
      record.updatedAt = this.now();
      this.persist();
      this.settle(record);
    }
  }

  private settle(record: BackgroundAgentRecord): void {
    const waiters = this.waiters.get(record.id) ?? [];
    this.waiters.delete(record.id);
    for (const waiter of waiters) waiter.resolve(cloneRecord(record));
  }

  /**
   * Merge stop requests written by another process (the `dirgha agents
   * stop` verb) into live records before they are persisted again.
   */
  private reconcileStopRequests(): void {
    if (!this.store) return;
    const stored = new Map(this.store.load().map((record) => [record.id, record]));
    for (const record of this.records.values()) {
      if (record.stopRequested) continue;
      if (stored.get(record.id)?.stopRequested !== true) continue;
      record.stopRequested = true;
      record.updatedAt = this.now();
      if (record.state === "queued") {
        record.state = "canceled";
        record.lastLine = "canceled before start";
        this.settle(record);
      } else if (record.state === "running") {
        record.state = "stop-requested";
        record.lastLine = "stop requested";
        this.controllers.get(record.id)?.abort();
      }
    }
  }

  private persist(): void {
    this.reconcileStopRequests();
    try {
      this.store?.save([...this.records.values()]);
    } catch {
      // The dashboard is an observability mirror: a full disk or a locked
      // file must never fail the agent run it is describing.
    }
  }
}

/** The prompt handed to a background agent: role prompt, then the task. */
export function buildRunPrompt(definition: CustomAgentDefinition, task: string): string {
  const role = definition.prompt.trim();
  const request = task.trim();
  if (request.length === 0) return role;
  return `${role}\n\nTask:\n${request}`;
}

function cloneRecord(record: BackgroundAgentRecord): BackgroundAgentRecord {
  return {
    ...record,
    tools: [...record.tools],
    usage: { ...record.usage },
  };
}

/** Last non-empty line, whitespace-collapsed. */
export function lastLineOf(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line.length > 0) return line;
  }
  return "";
}

function oneLine(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, Math.max(0, limit - 1))}…` : collapsed;
}

function tailOf(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `…${text.slice(text.length - limit)}`;
}

export interface DashboardRenderOptions {
  now?: number;
  width?: number;
}

/** Plain-text dashboard shared by `/agents status` and `dirgha agents status`. */
export function renderAgentDashboard(
  records: readonly BackgroundAgentRecord[],
  opts: DashboardRenderOptions = {},
): string {
  if (records.length === 0) return "No background agents.";
  const now = opts.now ?? Date.now();
  const width = Math.max(60, opts.width ?? 100);
  const counts = { running: 0, queued: 0, done: 0, failed: 0, canceled: 0 };
  for (const record of records) {
    if (record.state === "running" || record.state === "stop-requested") counts.running++;
    else if (record.state === "queued") counts.queued++;
    else if (record.state === "completed") counts.done++;
    else if (record.state === "failed") counts.failed++;
    else if (record.state === "canceled") counts.canceled++;
  }
  const summary = [
    `${counts.running} running`,
    `${counts.queued} queued`,
    `${counts.done} done`,
    ...(counts.failed > 0 ? [`${counts.failed} failed`] : []),
    ...(counts.canceled > 0 ? [`${counts.canceled} canceled`] : []),
  ].join(", ");

  const idWidth = 14;
  const nameWidth = 16;
  const stateWidth = 14;
  const tokensWidth = 12;
  const ageWidth = 6;
  const fixed = idWidth + nameWidth + stateWidth + tokensWidth + ageWidth + 6 * 2;
  const outputWidth = Math.max(10, width - fixed);

  const rows = [
    `Background agents (${summary})`,
    [
      "ID".padEnd(idWidth),
      "NAME".padEnd(nameWidth),
      "STATE".padEnd(stateWidth),
      "TOKENS".padEnd(tokensWidth),
      "AGE".padEnd(ageWidth),
      "LAST OUTPUT",
    ].join("  "),
  ];
  for (const record of records) {
    const since = record.startedAt ?? record.createdAt;
    rows.push(
      [
        record.id.slice(0, idWidth).padEnd(idWidth),
        record.name.slice(0, nameWidth).padEnd(nameWidth),
        record.state.padEnd(stateWidth),
        `${record.usage.inputTokens}/${record.usage.outputTokens}`.padEnd(tokensWidth),
        formatAge(Math.max(0, now - since)).padEnd(ageWidth),
        oneLine(record.lastLine || "-", outputWidth) +
          (record.worktree ? " [worktree]" : ""),
      ].join("  "),
    );
  }
  return rows.join("\n");
}

function formatAge(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export interface FileDashboardStoreOptions {
  path?: string;
  now?: () => number;
  maxRecords?: number;
  retentionMs?: number;
}

interface DashboardFile {
  version: 1;
  updatedAt: number;
  agents: BackgroundAgentRecord[];
}

/** In-memory store for tests and headless callers. */
export class MemoryDashboardStore implements DashboardStore {
  private records: BackgroundAgentRecord[];

  constructor(seed: readonly BackgroundAgentRecord[] = []) {
    this.records = seed.map(cloneRecord);
  }

  load(): BackgroundAgentRecord[] {
    return this.records.map(cloneRecord);
  }

  save(records: readonly BackgroundAgentRecord[]): void {
    const existing = new Map(this.records.map((record) => [record.id, record]));
    this.records = records.map((record) => {
      const prior = existing.get(record.id);
      const next = cloneRecord(record);
      if (prior?.stopRequested) next.stopRequested = true;
      return next;
    });
  }

  requestStop(id: string): boolean {
    const record = this.records.find((candidate) => candidate.id === id || candidate.id.startsWith(id));
    if (!record || TERMINAL.has(record.state)) return false;
    record.stopRequested = true;
    return true;
  }
}

/**
 * JSON-file backed dashboard at `~/.dirgha/agents/runs.json`. Saves merge by
 * id so two sessions never erase each other's records, terminal records are
 * pruned after a day and the file is capped.
 */
export class FileDashboardStore implements DashboardStore {
  private readonly path: string;
  private readonly now: () => number;
  private readonly maxRecords: number;
  private readonly retentionMs: number;

  constructor(opts: FileDashboardStoreOptions = {}) {
    this.path = opts.path ?? join(homedir(), ".dirgha", "agents", "runs.json");
    this.now = opts.now ?? Date.now;
    this.maxRecords = Math.max(10, opts.maxRecords ?? 50);
    this.retentionMs = Math.max(0, opts.retentionMs ?? 24 * 60 * 60 * 1000);
  }

  filePath(): string {
    return this.path;
  }

  load(): BackgroundAgentRecord[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      const raw = Array.isArray(parsed)
        ? parsed
        : (parsed as DashboardFile | null)?.agents;
      if (!Array.isArray(raw)) return [];
      return raw.filter(isDashboardRecord).map(cloneRecord);
    } catch {
      return [];
    }
  }

  save(records: readonly BackgroundAgentRecord[]): void {
    const now = this.now();
    const merged = new Map(this.load().map((record) => [record.id, record]));
    for (const record of records) {
      const prior = merged.get(record.id);
      const next = cloneRecord(record);
      if (prior?.stopRequested) next.stopRequested = true;
      merged.set(record.id, next);
    }
    const kept = [...merged.values()]
      .filter((record) => {
        if (!TERMINAL.has(record.state)) return true;
        return now - record.updatedAt <= this.retentionMs;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, this.maxRecords)
      .sort((a, b) => a.createdAt - b.createdAt);
    this.write(kept);
  }

  requestStop(id: string): boolean {
    const records = this.load();
    const record = records.find(
      (candidate) => candidate.id === id || candidate.id.startsWith(id),
    );
    if (!record || TERMINAL.has(record.state)) return false;
    record.stopRequested = true;
    record.updatedAt = this.now();
    this.write(records);
    return true;
  }

  private write(records: BackgroundAgentRecord[]): void {
    const file: DashboardFile = {
      version: 1,
      updatedAt: this.now(),
      agents: records,
    };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

function isDashboardRecord(value: unknown): value is BackgroundAgentRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<BackgroundAgentRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.name === "string" &&
    typeof record.state === "string" &&
    KNOWN_STATES.has(record.state as BackgroundAgentState) &&
    typeof record.updatedAt === "number" &&
    Array.isArray(record.tools) &&
    typeof record.usage === "object" &&
    record.usage !== null
  );
}

const KNOWN_STATES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "stop-requested",
  "completed",
  "failed",
  "canceled",
]);
