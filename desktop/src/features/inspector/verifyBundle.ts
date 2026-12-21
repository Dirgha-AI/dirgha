/**
 * Reading a pasted bundle before it is verified.
 *
 * The pane accepts either a stored trace record (`{ id, document, publicKeyPem,
 * … }` as `GET /api/v1/traces/:id` returns it) or a bare signed document, so a
 * copy from the control plane and a copy from `dirgha demo` both work. What is
 * read here is only what the bundle *claims*: its verdicts. Whether that claim
 * holds is the verifier's answer, shown separately — a bundle is never allowed
 * to grade itself.
 */

import { isRecord } from "../controlplane/controlPlaneContract";
import {
  verdictLabel,
  verdictSeverity,
  verdictTone,
  type VerdictTone,
} from "../governance/verdict";

export interface ParsedBundle {
  document: Record<string, unknown>;
  /** The key the record carried, if it carried one; "" when it did not. */
  publicKeyPem: string;
  /** True when the input wrapped the document in a stored trace record. */
  wrapped: boolean;
}

export type BundleParse =
  | { ok: true; bundle: ParsedBundle }
  | { ok: false; error: string };

function publicKeyOf(record: Record<string, unknown>): string {
  const pem = record.publicKeyPem;
  return typeof pem === "string" ? pem.trim() : "";
}

/**
 * Parse the pane's textarea. The errors name what is wrong, because the next
 * thing the reader does is fix the paste.
 */
export function parseBundle(text: string): BundleParse {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Paste a trace bundle, or a trace record containing one.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch (failure) {
    return {
      ok: false,
      error: `That is not JSON: ${
        failure instanceof Error ? failure.message : String(failure)
      }`,
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "A bundle is a JSON object, not an array or a value." };
  }
  if (parsed.document !== undefined) {
    if (!isRecord(parsed.document)) {
      return { ok: false, error: "The record's `document` field is not an object." };
    }
    return {
      ok: true,
      bundle: {
        document: parsed.document,
        publicKeyPem:
          publicKeyOf(parsed) || publicKeyOf(parsed.document),
        wrapped: true,
      },
    };
  }
  if (!Array.isArray(parsed.entries)) {
    return {
      ok: false,
      error:
        "That object has no `entries` array, so it is not a Dirgha Guard trace bundle.",
    };
  }
  return {
    ok: true,
    bundle: {
      document: parsed,
      publicKeyPem: publicKeyOf(parsed),
      wrapped: false,
    },
  };
}

export interface BundleVerdictCount {
  label: string;
  tone: VerdictTone | null;
  count: number;
}

function addVerdict(
  counts: Map<string, BundleVerdictCount>,
  raw: string,
): void {
  const label = verdictLabel(raw);
  if (!label) return;
  const existing = counts.get(label);
  if (existing) {
    existing.count += 1;
    return;
  }
  counts.set(label, { label, tone: verdictTone(raw), count: 1 });
}

/** A decision receipt's own verdict, when the bundle is not a chain. */
function rootVerdict(document: Record<string, unknown>): string | null {
  if (typeof document.verdict === "string") return document.verdict;
  if (typeof document.decision === "string") return document.decision;
  if (isRecord(document.decision)) {
    for (const key of ["verdict", "outcome", "decision"]) {
      const value = document.decision[key];
      if (typeof value === "string") return value;
    }
  }
  return null;
}

/**
 * The verdicts the bundle records, most restrictive first. Entries are read in
 * order, so a chain's tally is the set of decisions it holds; a single-decision
 * receipt with no entries falls back to its own verdict.
 */
export function bundleVerdicts(
  document: Record<string, unknown>,
): BundleVerdictCount[] {
  const counts = new Map<string, BundleVerdictCount>();
  const entries = Array.isArray(document.entries) ? document.entries : [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (typeof entry.verdict === "string") addVerdict(counts, entry.verdict);
  }
  if (counts.size === 0) {
    const own = rootVerdict(document);
    if (own) addVerdict(counts, own);
  }
  return [...counts.values()].sort(
    (left, right) =>
      verdictSeverity(right.tone) - verdictSeverity(left.tone) ||
      right.count - left.count ||
      left.label.localeCompare(right.label),
  );
}

/** The most restrictive verdict the bundle records: what it decided worst. */
export function bundleOverallVerdict(
  document: Record<string, unknown>,
): BundleVerdictCount | null {
  return bundleVerdicts(document)[0] ?? null;
}

/** How many entries the chain claims, for "N of M checked". */
export function bundleEntryCount(document: Record<string, unknown>): number {
  if (Array.isArray(document.entries)) return document.entries.length;
  return typeof document.entryCount === "number" ? document.entryCount : 0;
}
