/**
 * Reading a trace entry the way the drawer shows it.
 *
 * The control plane stores what the CLI wrote, so `detail` is an open record:
 * the demo writes `rule`/`gate`/`conformance`, a policy decision from a real
 * workspace tool call writes the tool and its arguments. These helpers pick
 * out the fields that are present and never invent the ones that are not —
 * an entry without arguments shows no argument block rather than an empty one.
 */

import type { TraceEntry, TraceVerdict } from "./controlPlaneContract";
import { isRecord } from "./controlPlaneContract";

export type VerdictTone = "allow" | "refuse" | "escalate" | "neutral";

export function verdictTone(verdict: TraceVerdict | string): VerdictTone {
  switch (verdict) {
    case "ALLOW":
    case "APPROVED":
      return "allow";
    case "REFUSE":
      return "refuse";
    case "ESCALATE":
      return "escalate";
    default:
      return "neutral";
  }
}

/** First and last few characters: enough to match against a log, not a wall. */
export function shortHash(hash: string, head = 8, tail = 4): string {
  if (!hash) return "—";
  if (hash.length <= head + tail + 1) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

export function entryTool(entry: TraceEntry): string | null {
  if (!entry.detail) return null;
  for (const key of ["tool", "toolName"]) {
    const value = entry.detail[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/** The arguments the policy engine actually saw, when the entry recorded them. */
export function entryArguments(entry: TraceEntry): unknown {
  if (!entry.detail) return undefined;
  for (const key of ["arguments", "input", "args"]) {
    if (key in entry.detail) return entry.detail[key];
  }
  return undefined;
}

export function serializeArguments(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    const text = JSON.stringify(value, null, 2);
    return text && text !== "{}" ? text : null;
  } catch {
    return null;
  }
}

const SKIPPED_DETAIL_KEYS = new Set([
  "arguments",
  "input",
  "args",
  "fileChanges",
  "tool",
  "toolName",
]);

/** Scalar facts worth one line each: rule, gate, conformance, action, … */
export function entryFacts(entry: TraceEntry): Array<{ label: string; value: string }> {
  if (!entry.detail) return [];
  const facts: Array<{ label: string; value: string }> = [];
  for (const [key, value] of Object.entries(entry.detail)) {
    if (SKIPPED_DETAIL_KEYS.has(key)) continue;
    if (typeof value === "string" && value.trim()) {
      facts.push({ label: key, value });
    } else if (typeof value === "number" || typeof value === "boolean") {
      facts.push({ label: key, value: String(value) });
    }
  }
  return facts;
}

export interface EntryFileChange {
  path: string;
  before: string;
  after: string;
}

/**
 * A trace entry can carry the file change it decided on (`detail.fileChanges`).
 * The drawer renders those as a real before/after diff; entries without them
 * simply have no diff section.
 */
export function entryFileChanges(entry: TraceEntry): EntryFileChange[] {
  const raw = entry.detail?.fileChanges;
  if (!Array.isArray(raw)) return [];
  const changes: EntryFileChange[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const path = item.path;
    const before = item.before;
    const after = item.after;
    if (typeof path !== "string") continue;
    changes.push({
      path,
      before: typeof before === "string" ? before : "",
      after: typeof after === "string" ? after : "",
    });
  }
  return changes;
}

export interface TamperedBundle {
  document: Record<string, unknown>;
  entryIndex: number;
  field: string;
  before: string;
  after: string;
}

// Where a signed chain can sit inside a record the pane accepts. A stored trace
// record wraps the signed document; a bundle handed on by the gateway may be
// wrapped once more.
const BUNDLE_WRAPPER_KEYS = ["document", "bundle", "trace"] as const;

/**
 * The entries a verifier will actually re-check, wherever the record keeps
 * them. A stored trace record carries a top-level `entries` view *and* the
 * signed `document`; the chain that is verified is the one inside the document,
 * so it wins when both are present — mutating the view would change bytes the
 * server never reads. A bare bundle keeps its entries at the root.
 *
 * Returns null when nothing in the record is a non-empty entries array, which
 * is the case the pane has to report rather than click through.
 */
export function bundleEntries(
  record: Record<string, unknown>,
): unknown[] | null {
  for (const key of BUNDLE_WRAPPER_KEYS) {
    const nested = record[key];
    if (!isRecord(nested)) continue;
    const entries = nested.entries;
    if (Array.isArray(entries) && entries.length > 0) return entries;
  }
  const own = record.entries;
  return Array.isArray(own) && own.length > 0 ? own : null;
}

/**
 * Produce a genuinely mutated copy of a bundle: the first entry's reason gains
 * a suffix, so its stored hash no longer matches the entry and the chain breaks
 * at that index. Nothing is re-signed — a recomputed chain still cannot pass the
 * signature check, which is the property the drawer demonstrates.
 *
 * The entries are located before anything is mutated (`bundleEntries`), so a
 * wrapped record is tampered inside the document that gets verified rather than
 * in a top-level view beside it. Null means there is nothing here to alter; the
 * caller says so instead of doing nothing.
 */
export function tamperBundle(document: Record<string, unknown>): TamperedBundle | null {
  if (!bundleEntries(document)) return null;
  const clone = structuredClone(document) as Record<string, unknown>;
  const clonedEntries = bundleEntries(clone);
  if (!clonedEntries) return null;
  const target = clonedEntries[0];
  if (!isRecord(target)) return null;
  const before = typeof target.reason === "string" ? target.reason : "";
  const after = `${before} — altered after signing`;
  target.reason = after;
  return { document: clone, entryIndex: 0, field: "reason", before, after };
}
