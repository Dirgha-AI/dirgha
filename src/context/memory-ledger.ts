/**
 * Explicit, receipted persistent memory ledger (W1-04 first slice).
 *
 * Complements the existing `~/.dirgha/memory` store with an append-only,
 * hash-chained JSONL ledger for explicit `remember` / `recall` / `forget`
 * operations:
 *
 *  - every entry carries provenance: actor, scope (`user` | `project`),
 *    optional workspace, source (`cli` | `turn` | ...), createdAt and seq;
 *  - text is passed through the shared memory redactor; secret-shaped values
 *    (private keys, common API token prefixes) are refused outright;
 *  - a repeated remember of the same key with identical content is idempotent;
 *    different content under a live key is refused rather than overwritten;
 *  - `forget` appends a tombstone with actor and reason; the key never
 *    resurrects (a later remember is refused) and recall never returns it;
 *  - every line records the previous line's hash, so `verify()` recomputes the
 *    chain offline after a restart and reports the first broken record;
 *  - writes take an interprocess lock file, reload the ledger under the lock,
 *    and append from the reloaded head, so concurrent processes never fork
 *    the hash chain or lose a record;
 *  - every line is validated for full record shape, field types, sequence
 *    continuity and chain integrity on load; anything else fails closed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redactMemoryText } from "./memory-policy.js";
import { sha256Hex } from "../safety/lokahi-crypto.js";

export const MEMORY_LEDGER_SCHEMA = "dirgha.memory-ledger.v1" as const;
export const MEMORY_ENTRY_SCHEMA = "dirgha.memory-entry.v1" as const;
export const MEMORY_GENESIS_HASH = "0".repeat(64);

export type MemoryScope = "user" | "project";
export type MemorySource = "cli" | "turn" | "api" | "import";

const MEMORY_SCOPES: readonly MemoryScope[] = ["user", "project"];
const MEMORY_SOURCES: readonly MemorySource[] = ["cli", "turn", "api", "import"];

export interface MemoryProvenance {
  actor: string;
  scope: MemoryScope;
  workspace?: string;
  source: MemorySource;
}

export interface MemoryLedgerEntry {
  schema: typeof MEMORY_ENTRY_SCHEMA;
  seq: number;
  type: "remember";
  id: string;
  key: string;
  text: string;
  redacted: boolean;
  actor: string;
  scope: MemoryScope;
  workspace?: string;
  source: MemorySource;
  createdAt: string;
  prev: string;
  hash: string;
}

export interface MemoryLedgerTombstone {
  schema: typeof MEMORY_ENTRY_SCHEMA;
  seq: number;
  type: "forget";
  key: string;
  scope: MemoryScope;
  workspace?: string;
  actor: string;
  reason: string;
  createdAt: string;
  prev: string;
  hash: string;
}

export type MemoryLedgerRecord = MemoryLedgerEntry | MemoryLedgerTombstone;

export interface MemoryRecallResult {
  key: string;
  text: string;
  actor: string;
  scope: MemoryScope;
  workspace?: string;
  source: MemorySource;
  createdAt: string;
  seq: number;
  id: string;
  redacted: boolean;
}

export interface MemoryLedgerVerifyResult {
  valid: boolean;
  records: number;
  head: string;
  error?: string;
}

export interface MemoryLedgerOptions {
  filePath?: string;
  now?: () => string;
  idFactory?: (seq: number) => string;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
}

export class MemoryLedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryLedgerError";
  }
}

export function memoryLedgerPath(): string {
  const override = process.env.DIRGHA_MEMORY_LEDGER_FILE?.trim();
  if (override) return override;
  return join(homedir(), ".dirgha", "memory", "ledger.jsonl");
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const REFUSED_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
];

function identityOf(scope: MemoryScope, workspace: string | undefined, key: string): string {
  return `${scope}\u0000${workspace ?? ""}\u0000${key}`;
}

function normalizeScope(value: string | undefined): MemoryScope {
  if (value === undefined) return "user";
  if (value === "user" || value === "project") return value;
  throw new MemoryLedgerError(
    `invalid memory scope "${value}" (expected user or project)`,
  );
}

function normalizeSource(value: string | undefined): MemorySource {
  if (value === undefined) return "cli";
  if (value === "cli" || value === "turn" || value === "api" || value === "import") return value;
  throw new MemoryLedgerError(
    `invalid memory source "${value}" (expected cli, turn, api or import)`,
  );
}

function assertNoSecretMaterial(field: string, text: string): void {
  for (const pattern of REFUSED_SECRET_PATTERNS) {
    if (pattern.test(text)) {
      throw new MemoryLedgerError(`refused: memory ${field} looks like secret material`);
    }
  }
}

function recordHash(record: Omit<MemoryLedgerRecord, "hash">): string {
  return sha256Hex(JSON.stringify(record));
}

function validateRecordShape(parsed: unknown, lineNumber: number): MemoryLedgerRecord {
  const where = `memory ledger line ${lineNumber}`;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MemoryLedgerError(`${where} is not a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.schema !== MEMORY_ENTRY_SCHEMA) {
    throw new MemoryLedgerError(`${where} has an unsupported schema`);
  }
  const type = record.type;
  if (type !== "remember" && type !== "forget") {
    throw new MemoryLedgerError(`${where} has an unsupported type`);
  }
  const requireString = (field: string): string => {
    const value = record[field];
    if (typeof value !== "string" || value.length === 0) {
      throw new MemoryLedgerError(`${where} has an invalid ${field}`);
    }
    return value;
  };
  const requireEnum = <T extends string>(field: string, allowed: readonly T[]): T => {
    const value = record[field];
    if (typeof value !== "string" || !allowed.includes(value as T)) {
      throw new MemoryLedgerError(`${where} has an invalid ${field}`);
    }
    return value as T;
  };

  const seq = record.seq;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
    throw new MemoryLedgerError(`${where} has an invalid seq`);
  }
  const prev = requireString("prev");
  if (!HEX64_PATTERN.test(prev)) {
    throw new MemoryLedgerError(`${where} has an invalid prev hash`);
  }
  const hash = requireString("hash");
  if (!HEX64_PATTERN.test(hash)) {
    throw new MemoryLedgerError(`${where} has an invalid hash`);
  }
  requireString("key");
  requireEnum("scope", MEMORY_SCOPES);
  requireString("actor");
  requireString("createdAt");
  if (record.workspace !== undefined && (typeof record.workspace !== "string" || record.workspace.length === 0)) {
    throw new MemoryLedgerError(`${where} has an invalid workspace`);
  }

  if (type === "remember") {
    requireString("id");
    requireEnum("source", MEMORY_SOURCES);
    if (typeof record.text !== "string" || record.text.length === 0) {
      throw new MemoryLedgerError(`${where} has an invalid text`);
    }
    if (typeof record.redacted !== "boolean") {
      throw new MemoryLedgerError(`${where} has an invalid redacted flag`);
    }
  } else {
    requireString("reason");
  }
  return record as unknown as MemoryLedgerRecord;
}

export class MemoryLedger {
  private readonly filePath: string;
  private readonly now: () => string;
  private readonly idFactory: (seq: number) => string;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private records: MemoryLedgerRecord[] = [];

  constructor(options: MemoryLedgerOptions = {}) {
    this.filePath = options.filePath ?? memoryLedgerPath();
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? ((seq) => `mem_${String(seq).padStart(4, "0")}`);
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
    this.lockStaleMs = options.lockStaleMs ?? 30_000;
    this.load();
  }

  file(): string {
    return this.filePath;
  }

  private load(): void {
    if (!existsSync(this.filePath)) {
      this.records = [];
      return;
    }
    const raw = readFileSync(this.filePath, "utf8");
    const lines = raw.split("\n").filter((line) => line.trim() !== "");
    const records: MemoryLedgerRecord[] = [];
    let prev = MEMORY_GENESIS_HASH;
    for (const [index, line] of lines.entries()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new MemoryLedgerError(`memory ledger line ${index + 1} is not valid JSON`);
      }
      const record = validateRecordShape(parsed, index + 1);
      if (record.seq !== index + 1) {
        throw new MemoryLedgerError(
          `memory ledger line ${index + 1}: seq ${record.seq} breaks sequence continuity`,
        );
      }
      if (record.prev !== prev) {
        throw new MemoryLedgerError(`memory ledger line ${index + 1}: prev mismatch`);
      }
      const { hash, ...body } = record;
      if (hash !== recordHash(body as Omit<MemoryLedgerRecord, "hash">)) {
        throw new MemoryLedgerError(`memory ledger line ${index + 1}: hash mismatch`);
      }
      records.push(record);
      prev = hash;
    }
    this.records = records;
  }

  private sleepSync(ms: number): void {
    const buffer = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(buffer, 0, 0, ms);
  }

  /**
   * Run a read-modify-append cycle under an interprocess lock file. The ledger
   * is reloaded inside the lock so the next seq and prev hash come from the
   * current file, never from this instance's possibly stale snapshot.
   */
  private withWriteLock<T>(fn: () => T): T {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lockPath = `${this.filePath}.lock`;
    const deadline = Date.now() + this.lockTimeoutMs;
    let fd: number | undefined;
    for (;;) {
      try {
        fd = openSync(lockPath, "wx");
        writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw error;
        try {
          const stat = statSync(lockPath);
          if (Date.now() - stat.mtimeMs > this.lockStaleMs) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // The lock disappeared between open and stat; retry immediately.
        }
        if (Date.now() >= deadline) {
          throw new MemoryLedgerError(
            `timed out waiting for the memory ledger lock (${lockPath})`,
          );
        }
        this.sleepSync(5 + Math.floor(Math.random() * 10));
      }
    }
    try {
      this.load();
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Lock already removed as stale.
      }
    }
  }

  private appendUnderLock(record: Omit<MemoryLedgerRecord, "prev" | "hash">): MemoryLedgerRecord {
    const prev =
      this.records.length === 0 ? MEMORY_GENESIS_HASH : this.records[this.records.length - 1]!.hash;
    const withPrev = { ...record, prev } as Omit<MemoryLedgerRecord, "hash">;
    const hash = recordHash(withPrev);
    const full = { ...withPrev, hash } as MemoryLedgerRecord;
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, JSON.stringify(full) + "\n", "utf8");
    this.records.push(full);
    return full;
  }

  /** Live entries: latest remember per identity that has no later tombstone. */
  liveEntries(): MemoryLedgerEntry[] {
    const live = new Map<string, MemoryLedgerEntry>();
    for (const record of this.records) {
      const identity = identityOf(record.scope, record.workspace, record.key);
      if (record.type === "remember") live.set(identity, record);
      else live.delete(identity);
    }
    return [...live.values()].sort((a, b) => a.seq - b.seq);
  }

  tombstoned(scope: MemoryScope, workspace: string | undefined, key: string): boolean {
    const identity = identityOf(scope, workspace, key);
    let seen = false;
    let tombstoned = false;
    for (const record of this.records) {
      if (identityOf(record.scope, record.workspace, record.key) !== identity) continue;
      if (record.type === "remember") seen = true;
      else if (seen) tombstoned = true;
    }
    return tombstoned && !this.liveEntries().some((e) => identityOf(e.scope, e.workspace, e.key) === identity);
  }

  remember(
    key: string,
    text: string,
    provenance: {
      actor: string;
      scope?: MemoryScope;
      workspace?: string;
      source?: MemorySource;
    },
  ): { entry: MemoryLedgerEntry; deduplicated: boolean } {
    if (!KEY_PATTERN.test(key)) {
      throw new MemoryLedgerError(
        "memory key must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}",
      );
    }
    const trimmed = text?.trim() ?? "";
    if (trimmed === "") throw new MemoryLedgerError("memory text is required");
    const actor = provenance.actor?.trim();
    if (!actor) throw new MemoryLedgerError("actor is required for a memory write");
    const scope = normalizeScope(provenance.scope);
    const workspace = provenance.workspace?.trim() || undefined;
    const source = normalizeSource(provenance.source);

    assertNoSecretMaterial("text", trimmed);
    const redactedText = redactMemoryText(trimmed);
    const wasRedacted = redactedText !== trimmed;

    return this.withWriteLock(() => {
      const identity = identityOf(scope, workspace, key);
      const existing = this.liveEntries().find(
        (entry) => identityOf(entry.scope, entry.workspace, entry.key) === identity,
      );
      if (existing) {
        if (existing.text === redactedText) return { entry: existing, deduplicated: true };
        throw new MemoryLedgerError(
          `memory key "${key}" already exists in ${scope} scope with different content; forget it first`,
        );
      }
      if (this.tombstoned(scope, workspace, key)) {
        throw new MemoryLedgerError(
          `memory key "${key}" is tombstoned in ${scope} scope and cannot be resurrected`,
        );
      }
      const seq = this.records.length + 1;
      const record = this.appendUnderLock({
        schema: MEMORY_ENTRY_SCHEMA,
        seq,
        type: "remember",
        id: this.idFactory(seq),
        key,
        text: redactedText,
        redacted: wasRedacted,
        actor,
        scope,
        ...(workspace !== undefined ? { workspace } : {}),
        source,
        createdAt: this.now(),
      } as Omit<MemoryLedgerEntry, "prev" | "hash">);
      return { entry: record as MemoryLedgerEntry, deduplicated: false };
    });
  }

  recall(
    query?: string,
    filter: {
      scope?: MemoryScope;
      workspace?: string;
      actor?: string;
      limit?: number;
    } = {},
  ): MemoryRecallResult[] {
    this.load();
    const needle = (query ?? "").trim().toLowerCase();
    let entries = this.liveEntries();
    if (filter.scope !== undefined) {
      const scope = normalizeScope(filter.scope);
      entries = entries.filter((e) => e.scope === scope);
    }
    if (filter.workspace !== undefined) {
      entries = entries.filter((e) => (e.workspace ?? "") === (filter.workspace ?? ""));
    }
    if (filter.actor !== undefined) entries = entries.filter((e) => e.actor === filter.actor);
    if (needle !== "") {
      entries = entries.filter(
        (e) => e.key.toLowerCase().includes(needle) || e.text.toLowerCase().includes(needle),
      );
    }
    const limit = Math.max(1, filter.limit ?? 20);
    return entries
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit)
      .map((e) => ({
        key: e.key,
        text: e.text,
        actor: e.actor,
        scope: e.scope,
        ...(e.workspace !== undefined ? { workspace: e.workspace } : {}),
        source: e.source,
        createdAt: e.createdAt,
        seq: e.seq,
        id: e.id,
        redacted: e.redacted,
      }));
  }

  forget(
    key: string,
    tombstone: { actor: string; reason: string; scope?: MemoryScope; workspace?: string },
  ): MemoryLedgerTombstone {
    if (!KEY_PATTERN.test(key)) {
      throw new MemoryLedgerError(
        "memory key must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}",
      );
    }
    const actor = tombstone.actor?.trim();
    const reason = tombstone.reason?.trim();
    if (!actor) throw new MemoryLedgerError("actor is required to forget a memory");
    if (!reason) throw new MemoryLedgerError("reason is required to forget a memory");
    const scope = normalizeScope(tombstone.scope);
    const workspace = tombstone.workspace?.trim() || undefined;
    assertNoSecretMaterial("reason", reason);
    const redactedReason = redactMemoryText(reason);

    return this.withWriteLock(() => {
      const identity = identityOf(scope, workspace, key);
      const existing = this.liveEntries().find(
        (entry) => identityOf(entry.scope, entry.workspace, entry.key) === identity,
      );
      if (!existing) {
        throw new MemoryLedgerError(`no live memory "${key}" in ${scope} scope`);
      }
      const seq = this.records.length + 1;
      const record = this.appendUnderLock({
        schema: MEMORY_ENTRY_SCHEMA,
        seq,
        type: "forget",
        key,
        scope,
        ...(workspace !== undefined ? { workspace } : {}),
        actor,
        reason: redactedReason,
        createdAt: this.now(),
      } as Omit<MemoryLedgerTombstone, "prev" | "hash">);
      return record as MemoryLedgerTombstone;
    });
  }

  /** Recompute the hash chain offline and report the first broken record. */
  verify(): MemoryLedgerVerifyResult {
    let prev = MEMORY_GENESIS_HASH;
    for (const [index, record] of this.records.entries()) {
      if (record.prev !== prev) {
        return {
          valid: false,
          records: this.records.length,
          head: prev,
          error: `record ${index + 1}: prev mismatch`,
        };
      }
      const { hash, ...body } = record;
      const expected = recordHash(body as Omit<MemoryLedgerRecord, "hash">);
      if (hash !== expected) {
        return {
          valid: false,
          records: this.records.length,
          head: prev,
          error: `record ${index + 1}: hash mismatch`,
        };
      }
      prev = hash;
    }
    return { valid: true, records: this.records.length, head: prev };
  }
}
