/**
 * Append-only run journal.
 *
 * Every durable run is a sequence of records with a strictly monotonic
 * `seq` (1,2,3,... with no gaps or duplicates) and a monotonic `eventSeq`
 * used by the at-least-once event stream. `Journal.append` validates the
 * next sequence before handing the record to a `JournalStore`, and a
 * store's append contract is "durable when the promise resolves" (the
 * file store fsyncs). Load validates the whole sequence and fails closed
 * on corruption instead of silently skipping records.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { RunnerJournalError } from "./iface.js";

export interface JournalRecord {
  /** 1-based position in this run's journal. */
  seq: number;
  /** Monotonic event sequence, shared with ephemeral output events. */
  eventSeq: number;
  type: string;
  at: string;
  attempt: number;
  data: Record<string, unknown>;
}

export interface JournalAppendInput {
  type: string;
  data?: Record<string, unknown>;
  attempt?: number;
  at?: string;
  /** Explicit event sequence; defaults to last eventSeq + 1. */
  eventSeq?: number;
}

/**
 * Persistence seam for journals. Implementations must make `append`
 * durable before resolving (fsync or equivalent) and must return records
 * in append order from `read`.
 */
export interface JournalStore {
  readonly kind: string;
  /** All records for a run, or null when the run does not exist. */
  read(runId: string): Promise<JournalRecord[] | null>;
  /** Durably append records. Must be atomic per record. */
  append(runId: string, records: readonly JournalRecord[]): Promise<void>;
  /** Run ids with state in this store. */
  list(): Promise<string[]>;
  remove(runId: string): Promise<void>;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertValidRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new RunnerJournalError(
      `invalid run id "${runId}": expected ${RUN_ID_PATTERN}`,
    );
  }
}

function cloneRecord<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Validate a journal's structure. Fails closed: sequence gaps, duplicate
 * or non-monotonic seq/eventSeq, and malformed records are corruption,
 * not something to skip.
 */
export function validateJournal(runId: string, records: readonly JournalRecord[]): void {
  let lastSeq = 0;
  let lastEventSeq = 0;
  for (const record of records) {
    if (!Number.isInteger(record.seq) || record.seq !== lastSeq + 1) {
      throw new RunnerJournalError(
        `journal for ${runId} is corrupt: expected seq ${lastSeq + 1}, got ${String(record.seq)}`,
      );
    }
    if (!Number.isInteger(record.eventSeq) || record.eventSeq <= lastEventSeq) {
      throw new RunnerJournalError(
        `journal for ${runId} is corrupt: eventSeq ${String(record.eventSeq)} is not greater than ${lastEventSeq}`,
      );
    }
    if (typeof record.type !== "string" || record.type.length === 0) {
      throw new RunnerJournalError(
        `journal for ${runId} is corrupt: record ${record.seq} has no type`,
      );
    }
    lastSeq = record.seq;
    lastEventSeq = record.eventSeq;
  }
}

/** In-memory store for tests and embedded use. Appends are recorded, not durable. */
export class MemoryJournalStore implements JournalStore {
  readonly kind = "memory";
  private readonly runs = new Map<string, JournalRecord[]>();
  /** Number of append calls, for tests that assert batching. */
  appends = 0;

  async read(runId: string): Promise<JournalRecord[] | null> {
    const records = this.runs.get(runId);
    return records ? cloneRecord(records) : null;
  }

  async append(runId: string, records: readonly JournalRecord[]): Promise<void> {
    assertValidRunId(runId);
    if (records.length === 0) return;
    this.appends += 1;
    const existing = this.runs.get(runId) ?? [];
    this.runs.set(runId, [...existing, ...cloneRecord([...records])]);
  }

  async list(): Promise<string[]> {
    return [...this.runs.keys()].sort();
  }

  async remove(runId: string): Promise<void> {
    this.runs.delete(runId);
  }
}

export interface FileJournalStoreOptions {
  dir: string;
  /** Durability hook, injectable so tests can prove fsync is called. */
  sync?: (fd: number) => void;
}

/**
 * One JSONL file per run. Append opens the file, writes the records in a
 * single write, fsyncs, and closes. A torn trailing line (crash mid-write)
 * is ignored on read; corruption before the tail fails closed.
 */
export class FileJournalStore implements JournalStore {
  readonly kind = "file";
  readonly dir: string;
  private readonly sync: (fd: number) => void;

  constructor(opts: FileJournalStoreOptions) {
    this.dir = opts.dir;
    this.sync = opts.sync ?? fsyncSync;
  }

  private fileFor(runId: string): string {
    assertValidRunId(runId);
    return join(this.dir, `${runId}.jsonl`);
  }

  async read(runId: string): Promise<JournalRecord[] | null> {
    const file = this.fileFor(runId);
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    const lines = raw.split("\n");
    const records: JournalRecord[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length === 0) continue;
      const isLast = i === lines.length - 1;
      try {
        records.push(JSON.parse(line) as JournalRecord);
      } catch {
        // A crash can leave a torn final line; anything earlier is corruption.
        if (isLast) break;
        throw new RunnerJournalError(
          `journal file ${file} is corrupt at line ${i + 1}`,
        );
      }
    }
    return records;
  }

  async append(runId: string, records: readonly JournalRecord[]): Promise<void> {
    if (records.length === 0) return;
    const file = this.fileFor(runId);
    mkdirSync(this.dir, { recursive: true });
    const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    const fd = openSync(file, "a");
    try {
      writeSync(fd, payload);
      this.sync(fd);
    } finally {
      closeSync(fd);
    }
  }

  async list(): Promise<string[]> {
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => name.slice(0, -".jsonl".length))
      .sort();
  }

  async remove(runId: string): Promise<void> {
    try {
      unlinkSync(this.fileFor(runId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

/** Removes a whole store directory (test cleanup / run retention). */
export function removeJournalStoreDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Journal wrapper: validates sequence continuity on load and on every
 * append, and never mutates its records in place.
 */
export class Journal {
  readonly runId: string;
  private readonly store: JournalStore;
  private records: JournalRecord[];

  private constructor(runId: string, store: JournalStore, records: JournalRecord[]) {
    this.runId = runId;
    this.store = store;
    this.records = records;
  }

  static async load(runId: string, store: JournalStore): Promise<Journal | null> {
    const records = await store.read(runId);
    if (records === null) return null;
    validateJournal(runId, records);
    return new Journal(runId, store, records);
  }

  /** An empty journal for a run that has no durable records yet. */
  static empty(runId: string, store: JournalStore): Journal {
    assertValidRunId(runId);
    return new Journal(runId, store, []);
  }

  get all(): readonly JournalRecord[] {
    return this.records;
  }

  get last(): JournalRecord | undefined {
    return this.records[this.records.length - 1];
  }

  get lastSeq(): number {
    return this.last?.seq ?? 0;
  }

  get lastEventSeq(): number {
    return this.last?.eventSeq ?? 0;
  }

  async append(input: JournalAppendInput): Promise<JournalRecord> {
    const record: JournalRecord = {
      seq: this.lastSeq + 1,
      eventSeq: input.eventSeq ?? this.lastEventSeq + 1,
      type: input.type,
      at: input.at ?? new Date().toISOString(),
      attempt: input.attempt ?? this.last?.attempt ?? 0,
      data: cloneRecord(input.data ?? {}),
    };
    if (record.eventSeq <= this.lastEventSeq) {
      throw new RunnerJournalError(
        `journal for ${this.runId}: eventSeq ${record.eventSeq} is not greater than ${this.lastEventSeq}`,
      );
    }
    // Store first: memory only reflects what is durable.
    await this.store.append(this.runId, [record]);
    this.records.push(record);
    return record;
  }
}
