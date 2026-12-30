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
 *    chain offline after a restart and reports the first broken record.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redactMemoryText } from "./memory-policy.js";
import { sha256Hex } from "../safety/lokahi-crypto.js";

export const MEMORY_LEDGER_SCHEMA = "dirgha.memory-ledger.v1" as const;
export const MEMORY_ENTRY_SCHEMA = "dirgha.memory-entry.v1" as const;
export const MEMORY_GENESIS_HASH = "0".repeat(64);

export type MemoryScope = "user" | "project";
export type MemorySource = "cli" | "turn" | "api" | "import";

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
}

export class MemoryLedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryLedgerError";
  }
}

export function memoryLedgerPath(): string {
  return join(homedir(), ".dirgha", "memory", "ledger.jsonl");
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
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
  return value === "project" ? "project" : "user";
}

function normalizeSource(value: string | undefined): MemorySource {
  return value === "turn" || value === "api" || value === "import" ? value : "cli";
}

function recordHash(record: Omit<MemoryLedgerRecord, "hash">): string {
  return sha256Hex(JSON.stringify(record));
}

export class MemoryLedger {
  private readonly filePath: string;
  private readonly now: () => string;
  private readonly idFactory: (seq: number) => string;
  private records: MemoryLedgerRecord[] = [];

  constructor(options: MemoryLedgerOptions = {}) {
    this.filePath = options.filePath ?? memoryLedgerPath();
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? ((seq) => `mem_${String(seq).padStart(4, "0")}`);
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
    for (const [index, line] of lines.entries()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new MemoryLedgerError(`memory ledger line ${index + 1} is not valid JSON`);
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as { schema?: unknown }).schema !== MEMORY_ENTRY_SCHEMA ||
        ((parsed as { type?: unknown }).type !== "remember" &&
          (parsed as { type?: unknown }).type !== "forget")
      ) {
        throw new MemoryLedgerError(`memory ledger line ${index + 1} has an unsupported shape`);
      }
      records.push(parsed as MemoryLedgerRecord);
    }
    this.records = records;
  }

  private append(record: Omit<MemoryLedgerRecord, "prev" | "hash">): MemoryLedgerRecord {
    const prev = this.records.length === 0 ? MEMORY_GENESIS_HASH : this.records[this.records.length - 1]!.hash;
    const withPrev = { ...record, prev } as Omit<MemoryLedgerRecord, "hash">;
    const hash = recordHash(withPrev);
    const full = { ...withPrev, hash } as MemoryLedgerRecord;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpExists = existsSync(this.filePath);
    if (!tmpExists) {
      writeFileSync(this.filePath, "", "utf8");
    }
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

    for (const pattern of REFUSED_SECRET_PATTERNS) {
      if (pattern.test(trimmed)) {
        throw new MemoryLedgerError("refused: memory text looks like secret material");
      }
    }
    const redactedText = redactMemoryText(trimmed);
    const wasRedacted = redactedText !== trimmed;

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
    const record = this.append({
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
    const needle = (query ?? "").trim().toLowerCase();
    let entries = this.liveEntries();
    if (filter.scope !== undefined) entries = entries.filter((e) => e.scope === filter.scope);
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
    const actor = tombstone.actor?.trim();
    const reason = tombstone.reason?.trim();
    if (!actor) throw new MemoryLedgerError("actor is required to forget a memory");
    if (!reason) throw new MemoryLedgerError("reason is required to forget a memory");
    const scope = normalizeScope(tombstone.scope);
    const workspace = tombstone.workspace?.trim() || undefined;
    const identity = identityOf(scope, workspace, key);
    const existing = this.liveEntries().find(
      (entry) => identityOf(entry.scope, entry.workspace, entry.key) === identity,
    );
    if (!existing) {
      throw new MemoryLedgerError(`no live memory "${key}" in ${scope} scope`);
    }
    const seq = this.records.length + 1;
    const record = this.append({
      schema: MEMORY_ENTRY_SCHEMA,
      seq,
      type: "forget",
      key,
      scope,
      ...(workspace !== undefined ? { workspace } : {}),
      actor,
      reason,
      createdAt: this.now(),
    } as Omit<MemoryLedgerTombstone, "prev" | "hash">);
    return record as MemoryLedgerTombstone;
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
