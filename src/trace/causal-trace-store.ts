/**
 * Unbounded streaming causal trace store (docs/CAUSAL-TRACE-PROTOCOL.md).
 * Events append to per-trace JSONL segments with no in-memory cap; resident
 * state is O(1) per trace (head Merkle hash + count + segment size). Offline
 * verification fails closed on any edit, gap, deletion or malformed byte.
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export const CAUSAL_TRACE_GENESIS = "0".repeat(64);
export const DEFAULT_SEGMENT_BYTES = 1024 * 1024;

export type CausalEventKind = "prompt" | "tool_call" | "tool_result" | "memory_write" | "handoff" | "error";
const EVENT_KINDS: ReadonlySet<string> = new Set(["prompt", "tool_call", "tool_result", "memory_write", "handoff", "error"]);

export interface CausalEventInput {
  traceId: string; eventId: string; parentEventId?: string | null; agentId: string;
  delegationTokenHash?: string | null; kind: CausalEventKind;
  payloadSha256?: string; payload?: unknown;
  /** Optional lineage metadata used by deterministic diagnosis. */
  memoryKey?: string; toolName?: string; toolSchemaSha256?: string; promptSha256?: string; targetAgentId?: string;
}

export interface CausalTraceEvent {
  traceId: string; eventId: string; parentEventId: string | null; agentId: string;
  delegationTokenHash: string | null; kind: CausalEventKind; payloadSha256: string;
  prevMerkleHash: string; merkleHash: string; seq: number;
  memoryKey?: string; toolName?: string; toolSchemaSha256?: string; promptSha256?: string; targetAgentId?: string;
}

export type MerkleEvent = Omit<CausalTraceEvent, "prevMerkleHash" | "merkleHash">;

export interface TraceVerification { ok: boolean; verifiedEvents: number; traces: string[]; errors: string[]; }
export interface CausalTraceStoreOptions { dir: string; segmentBytes?: number; }

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function payloadText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload).toString("utf8");
  const json = JSON.stringify(payload ?? null);
  return json === undefined ? String(payload) : json;
}

function traceKey(traceId: string): string {
  const safe = traceId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "trace";
  return `${safe}-${sha256Hex(traceId).slice(0, 8)}`;
}

function segmentName(traceId: string, segment: number): string {
  return `trace-${traceKey(traceId)}-seg${String(segment).padStart(6, "0")}.jsonl`;
}

function manifestName(traceId: string): string {
  return `manifest-${traceKey(traceId)}.json`;
}

function merkleMaterial(event: MerkleEvent): string {
  return JSON.stringify([
    "dirgha.causal-trace.v1", event.traceId, event.eventId, event.parentEventId,
    event.agentId, event.delegationTokenHash, event.kind, event.payloadSha256, event.seq,
    event.memoryKey ?? null, event.toolName ?? null, event.toolSchemaSha256 ?? null,
    event.promptSha256 ?? null, event.targetAgentId ?? null,
  ]);
}

export function computeMerkleHash(event: MerkleEvent, prevMerkleHash: string): string {
  return sha256Hex(`${prevMerkleHash}\n${merkleMaterial(event)}`);
}

function isCausalEvent(raw: unknown): raw is CausalTraceEvent {
  if (typeof raw !== "object" || raw === null) return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.traceId === "string" && typeof e.eventId === "string" &&
    (e.parentEventId === null || typeof e.parentEventId === "string") &&
    typeof e.agentId === "string" &&
    (e.delegationTokenHash === null || typeof e.delegationTokenHash === "string") &&
    typeof e.kind === "string" && EVENT_KINDS.has(e.kind) &&
    typeof e.payloadSha256 === "string" && typeof e.prevMerkleHash === "string" &&
    typeof e.merkleHash === "string" && typeof e.seq === "number" &&
    Number.isInteger(e.seq) && e.seq > 0
  );
}

interface TraceHead { count: number; hash: string; segment: number; segmentBytes: number; }

export class CausalTraceStore {
  readonly dir: string;
  private readonly segmentBytes: number;
  private readonly heads = new Map<string, TraceHead>();

  constructor(options: CausalTraceStoreOptions) {
    if (!options.dir) throw new Error("CausalTraceStore requires a directory");
    if (options.segmentBytes !== undefined && (!Number.isFinite(options.segmentBytes) || options.segmentBytes <= 0)) {
      throw new Error("segmentBytes must be a positive finite number");
    }
    this.dir = options.dir;
    this.segmentBytes = options.segmentBytes ?? DEFAULT_SEGMENT_BYTES;
    mkdirSync(this.dir, { recursive: true });
  }

  private segmentFiles(traceId: string): Array<{ name: string; segment: number }> {
    const prefix = `trace-${traceKey(traceId)}-seg`;
    return readdirSync(this.dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".jsonl"))
      .map((name) => ({ name, segment: Number.parseInt(name.slice(prefix.length, -".jsonl".length), 10) }))
      .filter((entry) => Number.isInteger(entry.segment))
      .sort((a, b) => a.segment - b.segment);
  }

  private headFor(traceId: string): TraceHead {
    const cached = this.heads.get(traceId);
    if (cached !== undefined) return cached;
    const files = this.segmentFiles(traceId);
    const head: TraceHead = { count: 0, hash: CAUSAL_TRACE_GENESIS, segment: 1, segmentBytes: 0 };
    const last = files.at(-1);
    if (last !== undefined) {
      const text = readFileSync(join(this.dir, last.name), "utf8");
      const tail = text.split("\n").filter((line) => line.length > 0).at(-1);
      if (tail === undefined) throw new Error(`trace segment is empty: ${last.name}`);
      const lastEvent = JSON.parse(tail) as unknown;
      if (!isCausalEvent(lastEvent)) throw new Error(`trace segment has an invalid tail event: ${last.name}`);
      head.count = lastEvent.seq;
      head.hash = lastEvent.merkleHash;
      head.segment = last.segment;
      head.segmentBytes = statSync(join(this.dir, last.name)).size;
    }
    this.heads.set(traceId, head);
    return head;
  }

  /** Appends one causal event. Never drops or truncates an event. */
  append(input: CausalEventInput): CausalTraceEvent {
    if (!input.traceId || !input.eventId || !input.agentId) throw new Error("traceId, eventId and agentId are required");
    if (!EVENT_KINDS.has(input.kind)) throw new Error(`unknown causal event kind: ${String(input.kind)}`);
    const payloadSha256 = input.payloadSha256 ?? sha256Hex(payloadText(input.payload ?? ""));
    const head = this.headFor(input.traceId);
    const seq = head.count + 1;
    const core: MerkleEvent = {
      traceId: input.traceId, eventId: input.eventId, parentEventId: input.parentEventId ?? null,
      agentId: input.agentId, delegationTokenHash: input.delegationTokenHash ?? null,
      kind: input.kind, payloadSha256, seq,
      ...(input.memoryKey !== undefined ? { memoryKey: input.memoryKey } : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(input.toolSchemaSha256 !== undefined ? { toolSchemaSha256: input.toolSchemaSha256 } : {}),
      ...(input.promptSha256 !== undefined ? { promptSha256: input.promptSha256 } : {}),
      ...(input.targetAgentId !== undefined ? { targetAgentId: input.targetAgentId } : {}),
    };
    const prevMerkleHash = head.count === 0 ? CAUSAL_TRACE_GENESIS : head.hash;
    const event: CausalTraceEvent = { ...core, prevMerkleHash, merkleHash: computeMerkleHash(core, prevMerkleHash) };
    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (head.segmentBytes > 0 && head.segmentBytes + lineBytes > this.segmentBytes) {
      head.segment += 1;
      head.segmentBytes = 0;
    }
    appendFileSync(join(this.dir, segmentName(input.traceId, head.segment)), line, "utf8");
    head.count = seq;
    head.hash = event.merkleHash;
    head.segmentBytes += lineBytes;
    return event;
  }

  count(traceId: string): number {
    return this.headFor(traceId).count;
  }

  segments(traceId: string): string[] {
    return this.segmentFiles(traceId).map((entry) => join(this.dir, entry.name));
  }

  /** Reads persisted events back (optionally for one trace), in segment/line order. */
  readEvents(traceId?: string): CausalTraceEvent[] {
    const events: CausalTraceEvent[] = [];
    const files = traceId !== undefined
      ? this.segmentFiles(traceId).map((entry) => entry.name)
      : readdirSync(this.dir).filter((name) => name.startsWith("trace-") && name.endsWith(".jsonl")).sort();
    for (const name of files) {
      for (const line of readFileSync(join(this.dir, name), "utf8").split("\n")) {
        if (line.length === 0) continue;
        const parsed = JSON.parse(line) as unknown;
        if (!isCausalEvent(parsed)) throw new Error(`invalid causal event in ${name}`);
        if (traceId === undefined || parsed.traceId === traceId) events.push(parsed);
      }
    }
    return events;
  }

  /** Writes per-trace manifests (count + head hash) used for truncation detection. */
  flush(): void {
    for (const [traceId, head] of this.heads) {
      if (head.count === 0) continue;
      const manifest = {
        traceId, count: head.count, headMerkleHash: head.hash,
        segments: this.segmentFiles(traceId).map((entry) => entry.name),
      };
      writeFileSync(join(this.dir, manifestName(traceId)), `${JSON.stringify(manifest)}\n`, "utf8");
    }
  }

  close(): void {
    this.flush();
  }

  verifyTraceChain(traceId?: string): TraceVerification {
    return verifyTraceChain(this.dir, traceId);
  }
}

/** Offline Merkle-chain verification. Any tamper, gap or manifest drift fails closed. */
export function verifyTraceChain(dir: string, traceId?: string): TraceVerification {
  const errors: string[] = [];
  let verifiedEvents = 0;
  const targetKey = traceId !== undefined ? traceKey(traceId) : undefined;
  const entries = readdirSync(dir);
  const groups = new Map<string, Array<{ name: string; segment: number }>>();
  for (const name of entries) {
    const match = /^trace-(.+)-seg(\d+)\.jsonl$/.exec(name);
    if (match === null) continue;
    const key = match[1]!;
    if (targetKey !== undefined && key !== targetKey) continue;
    const list = groups.get(key) ?? [];
    list.push({ name, segment: Number.parseInt(match[2]!, 10) });
    groups.set(key, list);
  }
  const manifests = new Map<string, string>();
  for (const name of entries) {
    if (!name.startsWith("manifest-") || !name.endsWith(".json")) continue;
    const key = name.slice("manifest-".length, -".json".length);
    if (targetKey !== undefined && key !== targetKey) continue;
    manifests.set(key, name);
    if (!groups.has(key)) errors.push(`manifest ${name}: segment files are missing`);
  }
  if (targetKey !== undefined && groups.size === 0 && !manifests.has(targetKey)) {
    errors.push(`no trace segments found for ${traceId}`);
  }
  const traces: string[] = [];
  for (const [key, files] of groups) {
    files.sort((a, b) => a.segment - b.segment);
    let expectedSeq = 0;
    let prevHash = CAUSAL_TRACE_GENESIS;
    let count = 0;
    let seenTraceId: string | null = null;
    for (const file of files) {
      for (const line of readFileSync(join(dir, file.name), "utf8").split("\n")) {
        if (line.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          errors.push(`${file.name}: malformed JSON line`);
          continue;
        }
        if (!isCausalEvent(parsed)) {
          errors.push(`${file.name}: invalid causal event`);
          continue;
        }
        verifiedEvents += 1;
        count += 1;
        expectedSeq += 1;
        if (seenTraceId === null) seenTraceId = parsed.traceId;
        else if (parsed.traceId !== seenTraceId) errors.push(`${file.name}: mixed traceId ${parsed.traceId}`);
        if (parsed.seq !== expectedSeq) errors.push(`${parsed.traceId}/${parsed.eventId}: seq ${parsed.seq} != expected ${expectedSeq}`);
        if (parsed.prevMerkleHash !== prevHash) errors.push(`${parsed.traceId}/${parsed.eventId}: prevMerkleHash mismatch`);
        if (computeMerkleHash(parsed, parsed.prevMerkleHash) !== parsed.merkleHash) {
          errors.push(`${parsed.traceId}/${parsed.eventId}: merkleHash mismatch`);
        }
        prevHash = parsed.merkleHash;
      }
    }
    if (seenTraceId !== null) traces.push(seenTraceId);
    const manifestFile = manifests.get(key);
    if (manifestFile !== undefined) {
      try {
        const manifest = JSON.parse(readFileSync(join(dir, manifestFile), "utf8")) as { count?: unknown; headMerkleHash?: unknown };
        if (manifest.count !== count) errors.push(`${key}: manifest count ${String(manifest.count)} != ${count}`);
        if (manifest.headMerkleHash !== prevHash) errors.push(`${key}: manifest headMerkleHash mismatch`);
      } catch {
        errors.push(`${key}: malformed manifest`);
      }
    }
  }
  return { ok: errors.length === 0, verifiedEvents, traces: [...new Set(traces)].sort(), errors };
}
