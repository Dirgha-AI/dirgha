/**
 * Deterministic plain-text rendering for hunk review.
 *
 * No ANSI colour is emitted and untrusted diff content is stripped of
 * escape sequences and control characters, so output is safe to pipe,
 * snapshot and compare.
 */

import { REVIEW_HELP } from "./keys.js";
import type { HunkReviewSession } from "./session.js";
import type { ApplyHunkReport } from "./apply.js";
import type { HunkRef } from "./types.js";

const ANSI_RX =
  /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>]/g;

/** Strip ANSI sequences and C0/C1 controls (keeping tab). */
export function sanitizeForDisplay(text: string): string {
  return text
    .replace(ANSI_RX, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
    .replace(/\r/g, "");
}

function oneLine(text: string): string {
  return sanitizeForDisplay(text).replace(/\t/g, " ").trimEnd();
}

const DECISION_MARK: Record<string, string> = {
  pending: "·",
  accept: "✓",
  reject: "✗",
};

export interface RenderReviewOptions {
  /** Max body lines shown for the current hunk (default 10). */
  maxHunkLines?: number;
  /** Show the key help footer (default true). */
  help?: boolean;
}

/** Render a hunk list without any review state. */
export function renderHunkList(refs: HunkRef[], patchErrors: string[] = []): string {
  const lines: string[] = [];
  if (patchErrors.length > 0) {
    lines.push(`patch has ${patchErrors.length} problem(s):`);
    for (const error of patchErrors) lines.push(`  ! ${oneLine(error)}`);
    lines.push("");
  }
  if (refs.length === 0) {
    lines.push("no hunks in patch.");
    return lines.join("\n") + "\n";
  }
  lines.push(`${refs.length} hunk(s):`);
  for (const ref of refs) {
    lines.push(
      `  [${ref.ordinal}] ${ref.id}  ${oneLine(ref.path)}  ${oneLine(ref.header)}  (+${ref.additions}/-${ref.deletions})`,
    );
  }
  return lines.join("\n") + "\n";
}

/** Render one full review frame. */
export function renderReview(
  session: HunkReviewSession,
  opts: RenderReviewOptions = {},
): string {
  const maxHunkLines = opts.maxHunkLines ?? 10;
  const counts = session.counts();
  const lines: string[] = [];
  lines.push(
    `hunk review · ${counts.total} hunk(s) · ${counts.accept} accepted · ${counts.reject} rejected · ${counts.pending} pending`,
  );

  let lastPath: string | undefined;
  for (let i = 0; i < session.entries.length; i++) {
    const entry = session.entries[i]!;
    const pointer = i === session.cursor ? "▶" : " ";
    if (entry.path !== lastPath) {
      lines.push(` ${oneLine(entry.path)}`);
      lastPath = entry.path;
    }
    lines.push(
      ` ${pointer} [${entry.ordinal}] ${DECISION_MARK[entry.decision] ?? "?"} ${oneLine(entry.header)}  (+${entry.additions}/-${entry.deletions})  ${entry.id}`,
    );
    if (i === session.cursor) {
      const body = session.linesFor(i);
      const shown = body.slice(0, maxHunkLines);
      for (const line of shown) {
        const prefix =
          line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "meta" ? "\\" : " ";
        lines.push(`      ${prefix}${oneLine(line.text)}`);
      }
      if (body.length > shown.length) {
        lines.push(`      … ${body.length - shown.length} more line(s)`);
      }
    }
  }

  if (opts.help !== false) {
    lines.push("");
    lines.push(` ${REVIEW_HELP}`);
  }
  return lines.join("\n") + "\n";
}

/** Render the result of an apply run. */
export function renderApplyReport(report: ApplyHunkReport): string {
  const lines: string[] = [];
  const counts = { applied: 0, already: 0, reverted: 0, unchanged: 0 };
  for (const hunk of report.hunks) {
    if (hunk.effect === "applied") counts.applied++;
    else if (hunk.effect === "already-applied") counts.already++;
    else if (hunk.effect === "reverted") counts.reverted++;
    else counts.unchanged++;
  }
  lines.push(
    `${report.dryRun ? "would apply" : "applied"}: ${counts.applied} hunk(s), ${counts.reverted} reverted, ${counts.already} already applied, ${counts.unchanged} unchanged`,
  );
  for (const file of report.files) {
    const written =
      file.action === "unchanged"
        ? "unchanged"
        : report.dryRun
          ? `would ${file.action}`
          : file.action;
    lines.push(`  ${oneLine(file.path)} (${written})`);
    for (const hunk of file.hunks) {
      lines.push(
        `    [${hunk.hunkIndex + 1}] ${hunk.action} → ${hunk.effect}  ${hunk.id}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}
