/**
 * Durable background job manifests, event checkpoints and resumable runs.
 *
 * The in-memory `BackgroundAgentManager` mirrors run state to a dashboard for
 * observability. This module owns the durable side: one manifest per job
 * (`~/.dirgha/agents/jobs/<id>.json`) plus an append-only event log
 * (`<id>.events.jsonl`). Every appended event advances the manifest's
 * `checkpointSeq`, so a restarted supervisor resumes from the exact event
 * checkpoint the job reached before the exit.
 *
 * A job is owned by at most one live supervisor through a time-bounded lease.
 * Claiming a job whose lease is still live is refused (`lease-held`), so a
 * second session can never silently spawn a duplicate run; a lease that
 * expired after a crash is reclaimed and recorded as a `resumed` event.
 */

import {
  appendFileSync,
  closeSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildRunPrompt,
  lastLineOf,
  type AgentTokenUsage,
  type BackgroundRunRequest,
  type BackgroundRunResumeEvent,
  type BackgroundRunUpdate,
  type BackgroundRunner,
} from "./background.js";
import { effectiveAgentTools, type CustomAgentDefinition } from "./definitions.js";

export const BACKGROUND_JOB_SCHEMA = "dirgha.background-job.v1";

export type DurableJobState = "queued" | "running" | "completed" | "failed" | "canceled";

export interface JobLease {
  owner: string;
  acquiredAt: number;
  expiresAt: number;
  attempt: number;
}

export interface JobAttachment {
  watcherId: string;
  label: string;
  attachedAt: number;
}

export interface BackgroundJobManifest {
  schema: typeof BACKGROUND_JOB_SCHEMA;
  id: string;
  name: string;
  task: string;
  definition: CustomAgentDefinition;
  tools: string[];
  cwd: string;
  ownerSessionId: string;
  state: DurableJobState;
  createdAt: number;
  updatedAt: number;
  checkpointSeq: number;
  /** Byte offset in the event log just past `checkpointSeq` (tail-read cursor). */
  checkpointOffset?: number;
  lastLine: string;
  usage: AgentTokenUsage;
  outputTail?: string;
  sessionId?: string;
  error?: string;
  attempt: number;
  lease?: JobLease;
  attachments: JobAttachment[];
}

export type NewBackgroundJobEvent =
  | { type: "created"; state: "queued"; lastLine: string }
  | { type: "state"; state: DurableJobState; lastLine: string; error?: string }
  | { type: "progress"; lastLine?: string; usage?: AgentTokenUsage; sessionId?: string }
  | { type: "resumed"; attempt: number; fromSeq: number; owner: string }
  | {
      type: "output";
      state: "completed" | "failed" | "canceled";
      lastLine: string;
      usage: AgentTokenUsage;
      sessionId?: string;
      outputTail?: string;
      error?: string;
    };

export type BackgroundJobEvent = NewBackgroundJobEvent & { seq: number; at: number };

export interface JobCheckpoint {
  jobId: string;
  seq: number;
  state: DurableJobState;
  lastLine: string;
  usage: AgentTokenUsage;
  sessionId?: string;
}

export interface BackgroundJobStore {
  saveManifest(manifest: BackgroundJobManifest): void;
  loadManifest(id: string): BackgroundJobManifest | undefined;
  listManifests(): BackgroundJobManifest[];
  appendEvent(id: string, event: BackgroundJobEvent): void;
  readEvents(id: string, afterSeq?: number, afterOffset?: number): BackgroundJobEvent[];
  /** Byte length of the event log, used to advance the tail-read cursor. */
  eventsSize?(id: string): number;
  /** Serialize manifest/event mutations per job; optional for in-memory stores. */
  withJobLock?<T>(id: string, fn: () => T): T;
}

const DURABLE_STATES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "completed",
  "failed",
  "canceled",
]);

const TERMINAL_STATES: ReadonlySet<DurableJobState> = new Set(["completed", "failed", "canceled"]);

const EVENT_TYPES: ReadonlySet<string> = new Set([
  "created",
  "state",
  "progress",
  "resumed",
  "output",
]);

export function isTerminalDurableState(state: DurableJobState): boolean {
  return TERMINAL_STATES.has(state);
}

function isValidJobId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";
}

function safeId(id: string): string {
  if (!isValidJobId(id)) {
    throw new Error(`invalid background job id ${JSON.stringify(id)}`);
  }
  return id;
}

function cloneManifest(manifest: BackgroundJobManifest): BackgroundJobManifest {
  return {
    ...manifest,
    definition: {
      ...manifest.definition,
      tools: {
        allow: [...manifest.definition.tools.allow],
        deny: [...manifest.definition.tools.deny],
      },
    },
    tools: [...manifest.tools],
    usage: { ...manifest.usage },
    attachments: manifest.attachments.map((attachment) => ({ ...attachment })),
    ...(manifest.lease ? { lease: { ...manifest.lease } } : {}),
  };
}

/**
 * Accept both the current manifest shape and older snapshots that predate
 * attachments, checkpoints or attempts; unknown schema versions are refused.
 */
export function normalizeManifest(value: unknown): BackgroundJobManifest | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.schema !== BACKGROUND_JOB_SCHEMA) return undefined;
  if (typeof raw.id !== "string" || raw.id.length === 0) return undefined;
  if (typeof raw.name !== "string" || typeof raw.task !== "string") return undefined;
  if (typeof raw.state !== "string" || !DURABLE_STATES.has(raw.state)) return undefined;
  const definition = raw.definition as Partial<CustomAgentDefinition> | undefined;
  if (
    typeof definition !== "object" ||
    definition === null ||
    typeof definition.name !== "string" ||
    typeof definition.prompt !== "string" ||
    typeof definition.tools !== "object" ||
    definition.tools === null ||
    !Array.isArray(definition.tools.allow) ||
    !Array.isArray(definition.tools.deny)
  ) {
    return undefined;
  }
  const usage = raw.usage as Partial<AgentTokenUsage> | undefined;
  const lease = raw.lease as Partial<JobLease> | undefined;
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  return {
    schema: BACKGROUND_JOB_SCHEMA,
    id: raw.id,
    name: raw.name,
    task: raw.task,
    definition: {
      name: definition.name,
      description: typeof definition.description === "string" ? definition.description : "",
      tools: { allow: [...definition.tools.allow], deny: [...definition.tools.deny] },
      prompt: definition.prompt,
      path: typeof definition.path === "string" ? definition.path : "",
      source: definition.source === "user" ? "user" : "project",
      ...(typeof definition.model === "string" ? { model: definition.model } : {}),
    },
    tools: Array.isArray(raw.tools) ? raw.tools.filter((tool): tool is string => typeof tool === "string") : [],
    cwd: typeof raw.cwd === "string" ? raw.cwd : process.cwd(),
    ownerSessionId: typeof raw.ownerSessionId === "string" ? raw.ownerSessionId : "unknown",
    state: raw.state as DurableJobState,
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    checkpointSeq: typeof raw.checkpointSeq === "number" ? raw.checkpointSeq : 0,
    ...(typeof raw.checkpointOffset === "number" &&
    Number.isFinite(raw.checkpointOffset) &&
    raw.checkpointOffset >= 0
      ? { checkpointOffset: raw.checkpointOffset }
      : {}),
    lastLine: typeof raw.lastLine === "string" ? raw.lastLine : "",
    usage: {
      inputTokens: typeof usage?.inputTokens === "number" ? usage.inputTokens : 0,
      outputTokens: typeof usage?.outputTokens === "number" ? usage.outputTokens : 0,
    },
    ...(typeof raw.outputTail === "string" ? { outputTail: raw.outputTail } : {}),
    ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
    attempt: typeof raw.attempt === "number" ? raw.attempt : 0,
    ...(lease && typeof lease.owner === "string" && typeof lease.expiresAt === "number"
      ? {
          lease: {
            owner: lease.owner,
            acquiredAt: typeof lease.acquiredAt === "number" ? lease.acquiredAt : 0,
            expiresAt: lease.expiresAt,
            attempt: typeof lease.attempt === "number" ? lease.attempt : 0,
          },
        }
      : {}),
    attachments: attachments
      .filter(
        (attachment): attachment is JobAttachment =>
          typeof attachment === "object" &&
          attachment !== null &&
          typeof (attachment as JobAttachment).watcherId === "string",
      )
      .map((attachment) => ({
        watcherId: attachment.watcherId,
        label: typeof attachment.label === "string" ? attachment.label : "",
        attachedAt: typeof attachment.attachedAt === "number" ? attachment.attachedAt : 0,
      })),
  };
}

function normalizeEvent(value: unknown): BackgroundJobEvent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.seq !== "number" || typeof raw.type !== "string" || !EVENT_TYPES.has(raw.type)) {
    return undefined;
  }
  if (typeof raw.at !== "number") return undefined;
  if (raw.type === "created" || raw.type === "state" || raw.type === "output") {
    if (typeof raw.state !== "string" || !DURABLE_STATES.has(raw.state)) return undefined;
    if (typeof raw.lastLine !== "string") return undefined;
  }
  if (raw.type === "resumed" && (typeof raw.attempt !== "number" || typeof raw.fromSeq !== "number")) {
    return undefined;
  }
  return raw as unknown as BackgroundJobEvent;
}

export interface FileBackgroundJobStoreOptions {
  dir?: string;
  now?: () => number;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
}

function sleepSync(ms: number): void {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

/** File-backed manifest and event log under `~/.dirgha/agents/jobs`. */
export class FileBackgroundJobStore implements BackgroundJobStore {
  readonly dir: string;
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly heldLocks = new Set<string>();

  constructor(opts: FileBackgroundJobStoreOptions = {}) {
    this.dir = opts.dir ?? join(homedir(), ".dirgha", "agents", "jobs");
    this.now = opts.now ?? Date.now;
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 10_000;
    this.lockStaleMs = opts.lockStaleMs ?? 30_000;
  }

  /**
   * Token-owned interprocess lock file per job. Acquired with an atomic hard
   * link, stale locks are stolen through an atomic rename (only one waiter
   * wins), and release deletes the file only while it still carries this
   * owner's token. Re-entrant within this instance.
   */
  withJobLock<T>(id: string, fn: () => T): T {
    const key = safeId(id);
    if (this.heldLocks.has(key)) return fn();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const lockPath = join(this.dir, `${key}.lock`);
    const token = `${process.pid}-${randomUUID()}`;
    const tmpPath = `${lockPath}.${token}.tmp`;
    const deadline = this.now() + this.lockTimeoutMs;
    writeFileSync(tmpPath, `${token}\n${this.now()}\n`, { encoding: "utf8", flag: "wx" });
    let acquired = false;
    try {
      for (;;) {
        try {
          linkSync(tmpPath, lockPath);
          acquired = true;
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "EEXIST") throw error;
          try {
            const observed = readFileSync(lockPath, "utf8").split("\n")[0];
            const stat = statSync(lockPath);
            if (this.now() - stat.mtimeMs > this.lockStaleMs) {
              const stolen = `${lockPath}.stale.${token}`;
              try {
                renameSync(lockPath, stolen);
                const moved = readFileSync(stolen, "utf8").split("\n")[0];
                if (moved === observed) {
                  unlinkSync(stolen);
                } else {
                  // The lock changed between the read and the rename: restore it
                  // when the path is free so the new holder keeps its exclusion.
                  try {
                    linkSync(stolen, lockPath);
                  } catch {
                    // The path was re-acquired meanwhile.
                  }
                  unlinkSync(stolen);
                }
              } catch {
                // Another waiter reclaimed it first; retry the acquire.
              }
              continue;
            }
          } catch {
            // Lock vanished between link and stat; retry immediately.
          }
          if (this.now() >= deadline) {
            throw new Error(`timed out waiting for background job lock ${key}`);
          }
          sleepSync(5 + Math.floor(Math.random() * 10));
        }
      }
      this.heldLocks.add(key);
      return fn();
    } finally {
      if (acquired) {
        this.heldLocks.delete(key);
        try {
          const current = readFileSync(lockPath, "utf8").split("\n")[0];
          if (current === token) {
            const released = `${lockPath}.released.${token}`;
            renameSync(lockPath, released);
            const moved = readFileSync(released, "utf8").split("\n")[0];
            if (moved === token) unlinkSync(released);
            else {
              try {
                linkSync(released, lockPath);
              } catch {
                // A new holder already owns the path.
              }
              unlinkSync(released);
            }
          }
        } catch {
          // Lock already removed or reclaimed by another process.
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // Already cleaned up.
      }
    }
  }

  manifestPath(id: string): string {
    return join(this.dir, `${safeId(id)}.json`);
  }

  eventsPath(id: string): string {
    return join(this.dir, `${safeId(id)}.events.jsonl`);
  }

  loadManifest(id: string): BackgroundJobManifest | undefined {
    let text: string;
    try {
      text = readFileSync(this.manifestPath(id), "utf8");
    } catch {
      return undefined;
    }
    let manifest: BackgroundJobManifest | undefined;
    try {
      manifest = normalizeManifest(JSON.parse(text) as unknown);
    } catch {
      return undefined;
    }
    if (!manifest) return undefined;
    // Reconcile a crash between the event append and the manifest save: replay
    // every event the manifest has not yet applied so a terminal outcome in the
    // log is never lost or hidden from the next claim.
    const offset =
      typeof manifest.checkpointOffset === "number" && manifest.checkpointOffset >= 0
        ? manifest.checkpointOffset
        : 0;
    const unapplied = this.readEvents(id, manifest.checkpointSeq, offset)
      .filter((event) => event.seq > manifest!.checkpointSeq)
      .sort((a, b) => a.seq - b.seq);
    for (const event of unapplied) {
      applyEventToManifest(manifest, event);
      manifest.checkpointSeq = Math.max(manifest.checkpointSeq, event.seq);
      if (event.at > manifest.updatedAt) manifest.updatedAt = event.at;
    }
    manifest.checkpointOffset = this.eventsSize(id);
    return manifest;
  }

  listManifests(): BackgroundJobManifest[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const manifests: BackgroundJobManifest[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const manifest = this.loadManifest(name.slice(0, -".json".length));
      if (manifest) manifests.push(manifest);
    }
    return manifests.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  saveManifest(manifest: BackgroundJobManifest): void {
    const path = this.manifestPath(manifest.id);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  }

  appendEvent(id: string, event: BackgroundJobEvent): void {
    const path = this.eventsPath(id);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  eventsSize(id: string): number {
    try {
      return statSync(this.eventsPath(id)).size;
    } catch {
      return 0;
    }
  }

  readEvents(id: string, afterSeq = 0, afterOffset = 0): BackgroundJobEvent[] {
    let text: string;
    try {
      text = afterOffset > 0
        ? readFileTail(this.eventsPath(id), afterOffset)
        : readFileSync(this.eventsPath(id), "utf8");
    } catch {
      return [];
    }
    const events: BackgroundJobEvent[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      const event = normalizeEvent(parsed);
      if (event && event.seq > afterSeq) events.push(event);
    }
    return events.sort((a, b) => a.seq - b.seq);
  }
}

/** Read only the bytes after `offset`, so tail polling stays proportional to new events. */
function readFileTail(path: string, offset: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (offset >= size) return "";
    const buffer = Buffer.alloc(size - offset);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, offset + total);
      if (read <= 0) break;
      total += read;
    }
    return buffer.toString("utf8", 0, total);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function withJobLock<T>(store: BackgroundJobStore, id: string, fn: () => T): T {
  return store.withJobLock ? store.withJobLock(id, fn) : fn();
}

export function checkpointOf(manifest: BackgroundJobManifest): JobCheckpoint {
  return {
    jobId: manifest.id,
    seq: manifest.checkpointSeq,
    state: manifest.state,
    lastLine: manifest.lastLine,
    usage: { ...manifest.usage },
    ...(manifest.sessionId ? { sessionId: manifest.sessionId } : {}),
  };
}

export interface CreateJobInput {
  id?: string;
  definition: CustomAgentDefinition;
  task: string;
  cwd: string;
  ownerSessionId: string;
  knownTools?: Iterable<string>;
  now?: number;
}

/** Persist a new queued job and its first event (checkpoint #1). */
export function createBackgroundJob(
  store: BackgroundJobStore,
  input: CreateJobInput,
): BackgroundJobManifest {
  const now = input.now ?? Date.now();
  let id = input.id ?? `job_${randomUUID().slice(0, 8)}`;
  if (input.id !== undefined && store.loadManifest(id)) {
    throw new Error(`background job ${id} already exists`);
  }
  while (store.loadManifest(id)) id = `job_${randomUUID().slice(0, 8)}`;
  const tools = effectiveAgentTools(input.definition, input.knownTools ?? input.definition.tools.allow);
  const manifest: BackgroundJobManifest = {
    schema: BACKGROUND_JOB_SCHEMA,
    id,
    name: input.definition.name,
    task: input.task,
    definition: input.definition,
    tools,
    cwd: input.cwd,
    ownerSessionId: input.ownerSessionId,
    state: "queued",
    createdAt: now,
    updatedAt: now,
    checkpointSeq: 0,
    lastLine: "queued",
    usage: { inputTokens: 0, outputTokens: 0 },
    attempt: 0,
    attachments: [],
  };
  store.saveManifest(manifest);
  const created = appendJobEvent(store, id, { type: "created", state: "queued", lastLine: "queued" }, { now });
  if (!created.ok) throw new Error(`failed to record job ${id}`);
  return created.manifest;
}

function applyEventToManifest(manifest: BackgroundJobManifest, event: BackgroundJobEvent): void {
  switch (event.type) {
    case "created":
      manifest.state = event.state;
      manifest.lastLine = event.lastLine;
      break;
    case "state":
      manifest.state = event.state;
      manifest.lastLine = event.lastLine;
      if (event.error !== undefined) manifest.error = event.error;
      break;
    case "progress":
      if (event.lastLine !== undefined) manifest.lastLine = event.lastLine;
      if (event.usage) manifest.usage = { ...event.usage };
      if (event.sessionId) manifest.sessionId = event.sessionId;
      break;
    case "resumed":
      break;
    case "output":
      manifest.state = event.state;
      manifest.lastLine = event.lastLine;
      manifest.usage = { ...event.usage };
      if (event.sessionId) manifest.sessionId = event.sessionId;
      if (event.outputTail !== undefined) manifest.outputTail = event.outputTail;
      if (event.error !== undefined) manifest.error = event.error;
      break;
  }
}

export type AppendEventResult =
  | { ok: true; event: BackgroundJobEvent; manifest: BackgroundJobManifest }
  | { ok: false; reason: "unknown" | "lease-lost" };

export interface AppendEventOptions {
  now?: number;
  /** When set, the append only succeeds while this owner holds the live lease. */
  owner?: string;
}

function appendJobEventUnlocked(
  store: BackgroundJobStore,
  id: string,
  input: NewBackgroundJobEvent,
  opts: AppendEventOptions = {},
): AppendEventResult {
  const manifest = store.loadManifest(id);
  if (!manifest) return { ok: false, reason: "unknown" };
  const now = opts.now ?? Date.now();
  if (opts.owner !== undefined) {
    if (!manifest.lease || manifest.lease.owner !== opts.owner || manifest.lease.expiresAt <= now) {
      return { ok: false, reason: "lease-lost" };
    }
  }
  // loadManifest() reconciled the manifest with any unapplied events, so the
  // checkpoint already carries the highest sequence — no second full-history
  // read is needed to compute the next event's sequence.
  const event = { ...input, seq: manifest.checkpointSeq + 1, at: now } as BackgroundJobEvent;
  applyEventToManifest(manifest, event);
  manifest.checkpointSeq = event.seq;
  manifest.updatedAt = now;
  store.appendEvent(id, event);
  if (typeof store.eventsSize === "function") manifest.checkpointOffset = store.eventsSize(id);
  store.saveManifest(manifest);
  return { ok: true, event, manifest: cloneManifest(manifest) };
}

/**
 * Append one event, advance the manifest checkpoint to its sequence number and
 * persist. With `owner`, the append is refused (`lease-lost`) once the lease
 * has expired or moved to another supervisor. The read-modify-write runs under
 * the job's interprocess lock so concurrent supervisors cannot interleave.
 */
export function appendJobEvent(
  store: BackgroundJobStore,
  id: string,
  input: NewBackgroundJobEvent,
  opts: AppendEventOptions = {},
): AppendEventResult {
  if (!isValidJobId(id)) return { ok: false, reason: "unknown" };
  return withJobLock(store, id, () => appendJobEventUnlocked(store, id, input, opts));
}

export type ClaimResult =
  | {
      ok: true;
      manifest: BackgroundJobManifest;
      resumed: boolean;
      fromSeq: number;
      checkpoint: JobCheckpoint;
      priorCheckpoint: JobCheckpoint;
      events: BackgroundJobEvent[];
    }
  | {
      ok: false;
      reason: "unknown" | "terminal" | "lease-held";
      manifest?: BackgroundJobManifest;
      checkpoint?: JobCheckpoint;
      holder?: string;
      expiresAt?: number;
    };

export interface ClaimJobOptions {
  owner: string;
  now?: number;
  ttlMs?: number;
}

export const DEFAULT_LEASE_TTL_MS = 30_000;

/**
 * Take the single-writer lease on a job. Refused while another live lease
 * exists (`lease-held`), for finished jobs (`terminal`) and unknown ids.
 * A resumed claim records `resumed` with the exact checkpoint it continues from.
 */
export function claimJob(store: BackgroundJobStore, id: string, opts: ClaimJobOptions): ClaimResult {
  if (!isValidJobId(id)) return { ok: false, reason: "unknown" };
  return withJobLock(store, id, () => {
    const manifest = store.loadManifest(id);
    if (!manifest) return { ok: false, reason: "unknown" };
    const now = opts.now ?? Date.now();
    if (isTerminalDurableState(manifest.state)) {
      return { ok: false, reason: "terminal", manifest: cloneManifest(manifest), checkpoint: checkpointOf(manifest) };
    }
    if (manifest.lease && manifest.lease.expiresAt > now) {
      return {
        ok: false,
        reason: "lease-held",
        manifest: cloneManifest(manifest),
        checkpoint: checkpointOf(manifest),
        holder: manifest.lease.owner,
        expiresAt: manifest.lease.expiresAt,
      };
    }
    const ttlMs = Math.max(1, opts.ttlMs ?? DEFAULT_LEASE_TTL_MS);
    const fromSeq = manifest.checkpointSeq;
    const priorCheckpoint = checkpointOf(manifest);
    const attempt = manifest.attempt + 1;
    manifest.attempt = attempt;
    manifest.lease = { owner: opts.owner, acquiredAt: now, expiresAt: now + ttlMs, attempt };
    manifest.updatedAt = now;
    store.saveManifest(manifest);

    const events: BackgroundJobEvent[] = [];
    const record = (input: NewBackgroundJobEvent): void => {
      const appended = appendJobEventUnlocked(store, id, input, { now });
      if (appended.ok) events.push(appended.event);
    };
    if (attempt > 1) record({ type: "resumed", attempt, fromSeq, owner: opts.owner });
    record({
      type: "state",
      state: "running",
      lastLine: attempt > 1 ? `resuming from checkpoint #${fromSeq}` : "starting",
    });
    const latest = store.loadManifest(id)!;
    return {
      ok: true,
      manifest: cloneManifest(latest),
      resumed: attempt > 1,
      fromSeq,
      checkpoint: checkpointOf(latest),
      priorCheckpoint,
      events,
    };
  });
}

/** Extend a live lease; false once it expired or moved to another owner. */
export function renewLease(
  store: BackgroundJobStore,
  id: string,
  owner: string,
  opts: { now?: number; ttlMs?: number } = {},
): boolean {
  if (!isValidJobId(id)) return false;
  return withJobLock(store, id, () => {
    const manifest = store.loadManifest(id);
    if (!manifest || !manifest.lease || manifest.lease.owner !== owner) return false;
    const now = opts.now ?? Date.now();
    if (manifest.lease.expiresAt <= now) return false;
    manifest.lease.expiresAt = now + Math.max(1, opts.ttlMs ?? DEFAULT_LEASE_TTL_MS);
    manifest.updatedAt = now;
    store.saveManifest(manifest);
    return true;
  });
}

/** Release the lease when this owner still holds it. */
export function releaseLease(store: BackgroundJobStore, id: string, owner: string, now = Date.now()): boolean {
  if (!isValidJobId(id)) return false;
  return withJobLock(store, id, () => {
    const manifest = store.loadManifest(id);
    if (!manifest || manifest.lease?.owner !== owner) return false;
    delete manifest.lease;
    manifest.updatedAt = now;
    store.saveManifest(manifest);
    return true;
  });
}

export interface FinishJobInput {
  owner: string;
  state: "completed" | "failed" | "canceled";
  lastLine: string;
  usage: AgentTokenUsage;
  sessionId?: string;
  outputTail?: string;
  error?: string;
  now?: number;
}

export type FinishJobResult =
  | { ok: true; manifest: BackgroundJobManifest; event: BackgroundJobEvent; checkpoint: JobCheckpoint }
  | { ok: false; reason: "unknown" | "lease-lost"; manifest?: BackgroundJobManifest };

/** Record a terminal outcome and clear the lease; only the lease holder may finish. */
export function finishJob(store: BackgroundJobStore, id: string, input: FinishJobInput): FinishJobResult {
  if (!isValidJobId(id)) return { ok: false, reason: "unknown" };
  return withJobLock(store, id, () => {
    const manifest = store.loadManifest(id);
    if (!manifest) return { ok: false, reason: "unknown" };
    const now = input.now ?? Date.now();
    if (!manifest.lease || manifest.lease.owner !== input.owner || manifest.lease.expiresAt <= now) {
      return { ok: false, reason: "lease-lost", manifest: cloneManifest(manifest) };
    }
    const appended = appendJobEventUnlocked(
      store,
      id,
      {
        type: "output",
        state: input.state,
        lastLine: input.lastLine,
        usage: input.usage,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.outputTail !== undefined ? { outputTail: input.outputTail } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
      },
      { now, owner: input.owner },
    );
    if (!appended.ok) {
      return { ok: false, reason: appended.reason, ...(appended.reason === "lease-lost" ? { manifest: cloneManifest(manifest) } : {}) };
    }
    const latest = store.loadManifest(id)!;
    delete latest.lease;
    latest.updatedAt = now;
    store.saveManifest(latest);
    return { ok: true, manifest: cloneManifest(latest), event: appended.event, checkpoint: checkpointOf(latest) };
  });
}

export interface JobSnapshot {
  manifest: BackgroundJobManifest;
  checkpoint: JobCheckpoint;
  events: BackgroundJobEvent[];
}

/** Read a job's manifest, checkpoint and events after `afterSeq`. */
export function getJobSnapshot(store: BackgroundJobStore, id: string, afterSeq = 0): JobSnapshot | undefined {
  if (!isValidJobId(id)) return undefined;
  const manifest = store.loadManifest(id);
  if (!manifest) return undefined;
  return {
    manifest: cloneManifest(manifest),
    checkpoint: checkpointOf(manifest),
    events: store.readEvents(id, afterSeq),
  };
}

export interface RunDurableJobOptions {
  store: BackgroundJobStore;
  jobId: string;
  owner: string;
  runner: BackgroundRunner;
  now?: () => number;
  leaseTtlMs?: number;
  /** Lease heartbeat interval; defaults to a third of the lease TTL. */
  heartbeatMs?: number;
  outputTailLimit?: number;
  onEvent?: (event: BackgroundJobEvent) => void;
}

export type DurableRunOutcome =
  | {
      ok: true;
      manifest: BackgroundJobManifest;
      checkpoint: JobCheckpoint;
      resumedFrom: number;
      events: BackgroundJobEvent[];
    }
  | {
      ok: false;
      reason: "unknown" | "terminal" | "lease-held" | "lease-lost";
      manifest?: BackgroundJobManifest;
      checkpoint?: JobCheckpoint;
      holder?: string;
      expiresAt?: number;
    };

function oneLine(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, Math.max(0, limit - 1))}…` : collapsed;
}

function tailOf(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `…${text.slice(text.length - limit)}`;
}

function summarizeResumeEvent(event: BackgroundJobEvent): BackgroundRunResumeEvent {
  const summary: BackgroundRunResumeEvent = { seq: event.seq, type: event.type, at: event.at };
  if ("state" in event && event.state !== undefined) summary.state = event.state;
  if ("lastLine" in event && event.lastLine !== undefined) summary.lastLine = event.lastLine;
  if ("usage" in event && event.usage !== undefined) summary.usage = { ...event.usage };
  if ("sessionId" in event && event.sessionId !== undefined) summary.sessionId = event.sessionId;
  return summary;
}

/**
 * Run one manifest-owned job under a lease. Progress updates advance the
 * checkpoint, the terminal outcome clears the lease, and a supervisor that
 * lost its lease mid-run stops without overwriting the new owner's state.
 */
export async function runDurableJob(opts: RunDurableJobOptions): Promise<DurableRunOutcome> {
  const now = opts.now ?? Date.now;
  const ttlMs = Math.max(1, opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
  const outputTailLimit = Math.max(200, opts.outputTailLimit ?? 4000);
  const claim = claimJob(opts.store, opts.jobId, { owner: opts.owner, now: now(), ttlMs });
  if (!claim.ok) {
    return {
      ok: false,
      reason: claim.reason,
      ...(claim.manifest ? { manifest: claim.manifest } : {}),
      ...(claim.checkpoint ? { checkpoint: claim.checkpoint } : {}),
      ...(claim.holder ? { holder: claim.holder } : {}),
      ...(claim.expiresAt !== undefined ? { expiresAt: claim.expiresAt } : {}),
    };
  }
  const events: BackgroundJobEvent[] = [...claim.events];
  const emit = (event: BackgroundJobEvent): void => {
    events.push(event);
    opts.onEvent?.(event);
  };
  for (const event of claim.events) opts.onEvent?.(event);

  const manifest = claim.manifest;
  const controller = new AbortController();
  let leaseLost = false;

  const appendProgress = (input: NewBackgroundJobEvent): boolean => {
    if (leaseLost) return false;
    if (!renewLease(opts.store, manifest.id, opts.owner, { now: now(), ttlMs })) {
      leaseLost = true;
      controller.abort();
      return false;
    }
    const appended = appendJobEvent(opts.store, manifest.id, input, { now: now(), owner: opts.owner });
    if (!appended.ok) {
      if (appended.reason === "lease-lost") {
        leaseLost = true;
        controller.abort();
      }
      return false;
    }
    emit(appended.event);
    return true;
  };

  const heartbeatMs = Math.max(5, opts.heartbeatMs ?? Math.floor(ttlMs / 3));
  const heartbeat = setInterval(() => {
    if (leaseLost) return;
    if (!renewLease(opts.store, manifest.id, opts.owner, { now: now(), ttlMs })) {
      leaseLost = true;
      controller.abort();
    }
  }, heartbeatMs);
  heartbeat.unref?.();
  const stopHeartbeat = (): void => {
    clearInterval(heartbeat);
  };

  const priorEvents = claim.resumed
    ? opts.store.readEvents(opts.jobId).filter((event) => event.seq <= claim.fromSeq)
    : [];
  const request: BackgroundRunRequest = {
    definition: manifest.definition,
    task: manifest.task,
    prompt: buildRunPrompt(manifest.definition, manifest.task),
    toolAllowlist: manifest.tools,
    cwd: manifest.cwd,
    ...(manifest.definition.model !== undefined ? { model: manifest.definition.model } : {}),
    ...(claim.resumed
      ? {
          resume: {
            attempt: claim.manifest.attempt,
            fromSeq: claim.fromSeq,
            previousLastLine: claim.priorCheckpoint.lastLine,
            previousUsage: { ...claim.priorCheckpoint.usage },
            events: priorEvents.map(summarizeResumeEvent),
            ...(claim.priorCheckpoint.sessionId ? { sessionId: claim.priorCheckpoint.sessionId } : {}),
            ...(claim.manifest.outputTail !== undefined ? { outputTail: claim.manifest.outputTail } : {}),
          },
        }
      : {}),
  };

  try {
    const result = await opts.runner.run(request, {
      signal: controller.signal,
      update: (patch: BackgroundRunUpdate) => {
        const input: NewBackgroundJobEvent = {
          type: "progress",
          ...(patch.lastLine !== undefined ? { lastLine: oneLine(patch.lastLine, 160) } : {}),
          ...(patch.usage ? { usage: { ...patch.usage } } : {}),
          ...(patch.sessionId ? { sessionId: patch.sessionId } : {}),
        };
        if (input.lastLine === undefined && input.usage === undefined && input.sessionId === undefined) return;
        appendProgress(input);
      },
    });
    if (leaseLost) {
      return { ok: false, reason: "lease-lost", manifest: claim.manifest };
    }
    const last = lastLineOf(result.output);
    const finished = finishJob(opts.store, manifest.id, {
      owner: opts.owner,
      state: "completed",
      lastLine: last.length > 0 ? oneLine(last, 160) : "(no output)",
      usage: result.usage,
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      outputTail: tailOf(result.output, outputTailLimit),
      now: now(),
    });
    if (!finished.ok) {
      return { ok: false, reason: "lease-lost", manifest: finished.manifest ?? claim.manifest };
    }
    emit(finished.event);
    return {
      ok: true,
      manifest: finished.manifest,
      checkpoint: finished.checkpoint,
      resumedFrom: claim.fromSeq,
      events,
    };
  } catch (error) {
    if (leaseLost) {
      return { ok: false, reason: "lease-lost", manifest: claim.manifest };
    }
    const message = error instanceof Error ? error.message : String(error);
    const current = opts.store.loadManifest(manifest.id);
    const finished = finishJob(opts.store, manifest.id, {
      owner: opts.owner,
      state: "failed",
      lastLine: oneLine(message, 160),
      usage: current ? { ...current.usage } : { inputTokens: 0, outputTokens: 0 },
      error: message,
      now: now(),
    });
    if (!finished.ok) {
      return { ok: false, reason: "lease-lost", manifest: finished.manifest ?? claim.manifest };
    }
    emit(finished.event);
    return {
      ok: true,
      manifest: finished.manifest,
      checkpoint: finished.checkpoint,
      resumedFrom: claim.fromSeq,
      events,
    };
  } finally {
    stopHeartbeat();
  }
}

export type AttachResult =
  | { ok: true; manifest: BackgroundJobManifest; watcherId: string; attached: boolean; checkpoint: JobCheckpoint }
  | { ok: false; reason: "unknown" };

/** Register a watcher on a job (idempotent by watcher id); attaching never resumes it. */
export function attachWatcher(
  store: BackgroundJobStore,
  id: string,
  opts: { watcherId?: string; label?: string; now?: number } = {},
): AttachResult {
  if (!isValidJobId(id)) return { ok: false, reason: "unknown" };
  return withJobLock(store, id, () => {
    const manifest = store.loadManifest(id);
    if (!manifest) return { ok: false, reason: "unknown" };
    const now = opts.now ?? Date.now();
    const watcherId = opts.watcherId ?? `wat_${randomUUID().slice(0, 8)}`;
    const existing = manifest.attachments.find((attachment) => attachment.watcherId === watcherId);
    let attached = false;
    if (!existing) {
      manifest.attachments.push({ watcherId, label: opts.label ?? watcherId, attachedAt: now });
      manifest.updatedAt = now;
      store.saveManifest(manifest);
      attached = true;
    }
    return {
      ok: true,
      manifest: cloneManifest(manifest),
      watcherId,
      attached,
      checkpoint: checkpointOf(manifest),
    };
  });
}

export type DetachResult =
  | { ok: true; manifest: BackgroundJobManifest; removed: boolean; checkpoint: JobCheckpoint }
  | { ok: false; reason: "unknown" };

/** Remove a watcher registration; the job itself keeps running. */
export function detachWatcher(
  store: BackgroundJobStore,
  id: string,
  watcherId: string,
  opts: { now?: number } = {},
): DetachResult {
  if (!isValidJobId(id)) return { ok: false, reason: "unknown" };
  return withJobLock(store, id, () => {
    const manifest = store.loadManifest(id);
    if (!manifest) return { ok: false, reason: "unknown" };
    const before = manifest.attachments.length;
    manifest.attachments = manifest.attachments.filter((attachment) => attachment.watcherId !== watcherId);
    const removed = manifest.attachments.length !== before;
    if (removed) {
      manifest.updatedAt = opts.now ?? Date.now();
      store.saveManifest(manifest);
    }
    return { ok: true, manifest: cloneManifest(manifest), removed, checkpoint: checkpointOf(manifest) };
  });
}

export { oneLine as oneLineText, tailOf as tailOfText };
