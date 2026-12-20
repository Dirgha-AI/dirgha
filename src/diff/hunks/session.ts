/**
 * Interactive hunk review state machine.
 *
 * Pure and deterministic: the session owns the hunk list, the cursor and
 * per-hunk decisions. Keyboard handling and rendering live in sibling
 * modules so the state transitions can be tested without a terminal.
 */

import { listHunks } from "./parse.js";
import type { HunkDecision, HunkRef, ParsedPatch, PatchLine } from "./types.js";

export type ReviewDecision = "pending" | "accept" | "reject";

export interface ReviewEntry extends HunkRef {
  decision: ReviewDecision;
}

export interface ReviewCounts {
  accept: number;
  reject: number;
  pending: number;
  total: number;
}

export class HunkReviewSession {
  readonly entries: ReviewEntry[];
  cursor = 0;
  private readonly bodies: PatchLine[][];

  constructor(patch: ParsedPatch) {
    this.entries = listHunks(patch).map((ref) => ({
      ...ref,
      decision: "pending" as ReviewDecision,
    }));
    this.bodies = patch.files.flatMap((file) => file.hunks.map((h) => h.lines));
  }

  /** Body lines for the entry at `index` (default: the cursor). */
  linesFor(index = this.cursor): PatchLine[] {
    return this.bodies[index] ?? [];
  }

  get length(): number {
    return this.entries.length;
  }

  current(): ReviewEntry | undefined {
    return this.entries[this.cursor];
  }

  move(delta: number): ReviewEntry | undefined {
    if (this.entries.length === 0) return undefined;
    this.cursor = Math.min(
      Math.max(this.cursor + delta, 0),
      this.entries.length - 1,
    );
    return this.current();
  }

  moveTo(index: number): ReviewEntry | undefined {
    if (this.entries.length === 0) return undefined;
    this.cursor = Math.min(Math.max(index, 0), this.entries.length - 1);
    return this.current();
  }

  setDecision(index: number, decision: ReviewDecision): void {
    const entry = this.entries[index];
    if (!entry) return;
    entry.decision = decision;
  }

  /** Toggle pending -> accept -> reject -> pending for one entry. */
  cycle(index = this.cursor): void {
    const entry = this.entries[index];
    if (!entry) return;
    entry.decision =
      entry.decision === "pending"
        ? "accept"
        : entry.decision === "accept"
          ? "reject"
          : "pending";
  }

  accept(index = this.cursor): void {
    this.setDecision(index, "accept");
  }

  reject(index = this.cursor): void {
    this.setDecision(index, "reject");
  }

  reset(index = this.cursor): void {
    this.setDecision(index, "pending");
  }

  acceptAll(): void {
    for (const entry of this.entries) entry.decision = "accept";
  }

  rejectAll(): void {
    for (const entry of this.entries) entry.decision = "reject";
  }

  resetAll(): void {
    for (const entry of this.entries) entry.decision = "pending";
  }

  counts(): ReviewCounts {
    const counts = { accept: 0, reject: 0, pending: 0, total: this.entries.length };
    for (const entry of this.entries) {
      if (entry.decision === "accept") counts.accept++;
      else if (entry.decision === "reject") counts.reject++;
      else counts.pending++;
    }
    return counts;
  }

  /** Decisions to hand to `applyHunkDecisions`, in patch order. */
  decisions(): HunkDecision[] {
    const out: HunkDecision[] = [];
    for (const entry of this.entries) {
      if (entry.decision === "pending") continue;
      out.push({
        path: entry.path,
        hunkIndex: entry.hunkIndex,
        action: entry.decision,
      });
    }
    return out;
  }
}
