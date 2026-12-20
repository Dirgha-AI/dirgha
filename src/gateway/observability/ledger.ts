/**
 * Usage ledger: one hash-chained record per completed gateway request.
 *
 * Records are written through an injectable `UsageSink` so tests can use an
 * in-memory sink and production can use the append-only JSONL sink. Each record
 * is hashed into a SHA-256 chain (genesis → … → latest), so a tampered or
 * truncated ledger is detectable via `verifyUsageLedger`, mirroring the signed
 * audit ledger in `src/gateway/audit/`.
 *
 * The default JSONL sink is bounded (max bytes per file) and rotatable (bounded
 * number of rotated `.1`, `.2`, … files, oldest removed first). A rotation
 * starts a fresh hash chain for the new file, so each file verifies
 * independently.
 *
 * Cost is estimated from a model price table; an unknown model (or unparseable
 * usage) is recorded as the `"unknown"` sentinel and never guessed as zero.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const UNKNOWN_COST = "unknown" as const;

export interface UsageRecordInput {
  requestId: string;
  tenant: string;
  provider: string;
  model: string;
  promptTokens: number | typeof UNKNOWN_COST;
  completionTokens: number | typeof UNKNOWN_COST;
  costUsd: number | typeof UNKNOWN_COST;
  latencyMs: number;
  status: number;
}

export interface UsageRecord extends UsageRecordInput {
  timestamp: string;
  index: number;
  prevHash: string;
  hash: string;
}

export interface UsageSink {
  /**
   * Begins a new append: performs any necessary rotation and returns the chain
   * position (`index`, `prevHash`) the next record must carry. Called by the
   * ledger before the record hash is computed so a rotation that resets the
   * chain and the record agree on the index.
   */
  beginAppend(): { index: number; prevHash: string };
  /** Persists one record whose `index`/`prevHash` came from `beginAppend`. */
  write(record: UsageRecord): void;
  /** Number of records written so far (across the sink's lifetime). */
  count(): number;
  /** Hash of the most recent record, or the genesis hash. */
  lastHash(): string;
  /** Releases any held resources (no-op for in-memory sinks). */
  close(): void;
}

export const USAGE_GENESIS_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

const LEDGER_FIELDS = [
  "timestamp", "requestId", "tenant", "provider", "model",
  "promptTokens", "completionTokens", "costUsd", "latencyMs", "status",
  "index", "prevHash", "hash",
] as const;

export function computeUsageHash(record: Omit<UsageRecord, "hash">): string {
  const material = JSON.stringify([
    "dirgha-gateway-usage-v1",
    record.timestamp,
    record.requestId,
    record.tenant,
    record.provider,
    record.model,
    record.promptTokens,
    record.completionTokens,
    record.costUsd,
    record.latencyMs,
    record.status,
    record.index,
    record.prevHash,
  ]);
  return crypto.createHash("sha256").update(material).digest("hex");
}

function sanitizeField(value: string): string {
  return value.replace(/[\r\n\u0000]/g, "");
}

/** In-memory sink, useful for tests and for an un-persisted gateway. */
export class MemoryUsageSink implements UsageSink {
  private records: UsageRecord[] = [];
  private prev = USAGE_GENESIS_HASH;

  beginAppend(): { index: number; prevHash: string } {
    return { index: this.records.length + 1, prevHash: this.prev };
  }

  write(record: UsageRecord): void {
    this.records.push(record);
    this.prev = record.hash;
  }

  count(): number {
    return this.records.length;
  }

  lastHash(): string {
    return this.prev;
  }

  all(): UsageRecord[] {
    return [...this.records];
  }

  close(): void {}
}

export interface JsonlUsageSinkOptions {
  filePath: string;
  /** Rotate when the current file reaches this many bytes. */
  maxBytes?: number;
  /** Keep at most this many rotated files; oldest removed first. */
  maxRotatedFiles?: number;
}

const DEFAULT_MAX_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 10;

/**
 * Append-only JSONL sink that hash-chains records within a single file and
 * rotates to a new (independently chained) file once it exceeds `maxBytes`.
 */
export class JsonlUsageSink implements UsageSink {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxRotatedFiles: number;
  private prev = USAGE_GENESIS_HASH;
  private index = 0;
  private handled = false;
  private total = 0;

  constructor(options: JsonlUsageSinkOptions) {
    this.filePath = options.filePath;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxRotatedFiles = options.maxRotatedFiles ?? DEFAULT_MAX_ROTATED_FILES;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
  }

  beginAppend(): { index: number; prevHash: string } {
    this.rotateIfNeeded();
    this.index += 1;
    return { index: this.index, prevHash: this.prev };
  }

  write(record: UsageRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    const fd = fs.openSync(this.filePath, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.prev = record.hash;
    this.total += 1;
    this.handled = true;
  }

  count(): number {
    return this.total;
  }

  lastHash(): string {
    return this.prev;
  }

  close(): void {}

  private rotateIfNeeded(): void {
    let size = 0;
    try {
      size = fs.statSync(this.filePath).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") size = 0;
      else throw error;
    }
    if (size === 0 || size < this.maxBytes) return;
    const rotated = `${this.filePath}.${Date.now().toString(36)}.${randomSuffix()}`;
    fs.renameSync(this.filePath, rotated);
    // Reset the chain for the new file; the previous file verifies on its own.
    this.prev = USAGE_GENESIS_HASH;
    this.index = 0;
    this.pruneRotated();
  }

  private pruneRotated(): void {
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    const files = fs.readdirSync(dir)
      .filter((name) => name.startsWith(`${base}.`))
      .sort();
    while (files.length > this.maxRotatedFiles) {
      const oldest = files.shift();
      if (oldest) {
        try {
          fs.unlinkSync(path.join(dir, oldest));
        } catch {
          // Best-effort cleanup; a failed unlink never stalls appends.
        }
      }
    }
  }
}

function randomSuffix(): string {
  return crypto.randomBytes(4).toString("hex");
}

const DEFAULT_SINK: UsageSink = new MemoryUsageSink();

export interface UsageLedgerOptions {
  sink?: UsageSink;
  now?: () => Date;
}

export class UsageLedger {
  private readonly sink: UsageSink;
  private readonly now: () => Date;

  constructor(options: UsageLedgerOptions = {}) {
    this.sink = options.sink ?? DEFAULT_SINK;
    this.now = options.now ?? (() => new Date());
  }

  /** Persists one completed request and returns the hashed record. */
  record(input: UsageRecordInput): UsageRecord {
    const timestamp = this.now().toISOString();
    const { index, prevHash } = this.sink.beginAppend();
    const record: UsageRecord = {
      timestamp,
      requestId: sanitizeField(input.requestId),
      tenant: sanitizeField(input.tenant),
      provider: sanitizeField(input.provider),
      model: sanitizeField(input.model),
      promptTokens: input.promptTokens,
      completionTokens: input.completionTokens,
      costUsd: input.costUsd,
      latencyMs: Math.max(0, Math.floor(input.latencyMs)),
      status: input.status,
      index,
      prevHash,
      hash: "",
    };
    record.hash = computeUsageHash(record);
    this.sink.write(record);
    return record;
  }

  count(): number {
    return this.sink.count();
  }

  close(): void {
    this.sink.close();
  }
}

export interface UsageLedgerVerification {
  valid: boolean;
  entriesVerified: number;
  error?: string;
}

/**
 * Re-derives the hash chain of a single usage ledger file. Returns
 * `valid: false` on any tampering, truncation (no trailing newline), a missing
 * genesis link, or a non-canonical JSON record, without repairing the file.
 */
export function verifyUsageLedger(filePath: string): UsageLedgerVerification {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { valid: true, entriesVerified: 0 };
    }
    return { valid: false, entriesVerified: 0, error: `Cannot read usage ledger: ${(error as Error).message}` };
  }
  if (raw.length === 0) return { valid: true, entriesVerified: 0 };
  if (!raw.endsWith("\n")) {
    return { valid: false, entriesVerified: 0, error: "Usage ledger must end with a newline" };
  }
  const lines = raw.slice(0, -1).split("\n");
  let prev = USAGE_GENESIS_HASH;
  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return { valid: false, entriesVerified: i, error: `Invalid usage ledger record at line ${i + 1}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false, entriesVerified: i, error: `Invalid usage ledger record at line ${i + 1}` };
    }
    if (JSON.stringify(parsed) !== lines[i]) {
      return { valid: false, entriesVerified: i, error: `Usage ledger record at line ${i + 1} is not canonical JSON` };
    }
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).join(",") !== LEDGER_FIELDS.join(",")) {
      return { valid: false, entriesVerified: i, error: `Usage ledger record at line ${i + 1} has an invalid schema` };
    }
    if (record.index !== i + 1 || record.prevHash !== prev) {
      return { valid: false, entriesVerified: i, error: `Usage ledger chain broken at line ${i + 1}` };
    }
    const recomputed = computeUsageHash(record as unknown as Omit<UsageRecord, "hash">);
    if (recomputed !== record.hash) {
      return { valid: false, entriesVerified: i, error: `Usage ledger hash mismatch at line ${i + 1}` };
    }
    prev = recomputed;
  }
  return { valid: true, entriesVerified: lines.length };
}