/**
 * Line diff for the trace drawer's file-change view.
 *
 * A longest-common-subsequence walk over lines, then one pairing pass so a
 * changed line reads as one row with a before and an after instead of an
 * unrelated delete followed by an insert. Side-by-side and unified are two
 * renderings of the same rows, which is what keeps the narrow fallback honest:
 * it is the same data, not a second diff implementation.
 */

export interface DiffLine {
  /** 1-based line number in its own file. */
  number: number;
  text: string;
}

export type DiffRow =
  | { kind: "equal"; left: DiffLine; right: DiffLine }
  | { kind: "change"; left: DiffLine; right: DiffLine }
  | { kind: "remove"; left: DiffLine; right: null }
  | { kind: "add"; left: null; right: DiffLine };

export interface FileChange {
  path: string;
  before: string;
  after: string;
}

/** Beyond this the table is too big to be worth building; show a full replace. */
const MAX_DIFF_LINES = 4000;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type Op = { kind: "equal" | "remove" | "add"; text: string };

function fullReplace(before: string[], after: string[]): Op[] {
  return [
    ...before.map((text) => ({ kind: "remove" as const, text })),
    ...after.map((text) => ({ kind: "add" as const, text })),
  ];
}

function lcsOps(before: string[], after: string[]): Op[] {
  const rows = before.length;
  const columns = after.length;
  if (rows * columns > MAX_DIFF_LINES * MAX_DIFF_LINES) return fullReplace(before, after);

  // Suffix table: lengths[i][j] is the LCS length of before[i..] and after[j..].
  const lengths: Uint32Array[] = Array.from(
    { length: rows + 1 },
    () => new Uint32Array(columns + 1),
  );
  for (let i = rows - 1; i >= 0; i -= 1) {
    const row = lengths[i] as Uint32Array;
    const next = lengths[i + 1] as Uint32Array;
    for (let j = columns - 1; j >= 0; j -= 1) {
      row[j] =
        before[i] === after[j]
          ? (next[j + 1] as number) + 1
          : Math.max(next[j] as number, row[j + 1] as number);
    }
  }

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (before[i] === after[j]) {
      ops.push({ kind: "equal", text: before[i] as string });
      i += 1;
      j += 1;
    } else if ((lengths[i + 1] as Uint32Array)[j]! >= (lengths[i] as Uint32Array)[j + 1]!) {
      ops.push({ kind: "remove", text: before[i] as string });
      i += 1;
    } else {
      ops.push({ kind: "add", text: after[j] as string });
      j += 1;
    }
  }
  while (i < rows) {
    ops.push({ kind: "remove", text: before[i] as string });
    i += 1;
  }
  while (j < columns) {
    ops.push({ kind: "add", text: after[j] as string });
    j += 1;
  }
  return ops;
}

/**
 * Pair a run of removals with the run of additions that follows it, so a
 * modified block lines up in both columns. Uneven runs leave the extras as
 * pure removals or additions.
 */
function pairRows(ops: Op[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let beforeLine = 1;
  let afterLine = 1;
  let index = 0;
  while (index < ops.length) {
    const op = ops[index] as Op;
    if (op.kind === "equal") {
      rows.push({
        kind: "equal",
        left: { number: beforeLine, text: op.text },
        right: { number: afterLine, text: op.text },
      });
      beforeLine += 1;
      afterLine += 1;
      index += 1;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (index < ops.length && (ops[index] as Op).kind !== "equal") {
      const run = ops[index] as Op;
      if (run.kind === "remove") removed.push(run.text);
      else added.push(run.text);
      index += 1;
    }
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k += 1) {
      rows.push({
        kind: "change",
        left: { number: beforeLine + k, text: removed[k] as string },
        right: { number: afterLine + k, text: added[k] as string },
      });
    }
    for (let k = paired; k < removed.length; k += 1) {
      rows.push({
        kind: "remove",
        left: { number: beforeLine + k, text: removed[k] as string },
        right: null,
      });
    }
    for (let k = paired; k < added.length; k += 1) {
      rows.push({
        kind: "add",
        left: null,
        right: { number: afterLine + k, text: added[k] as string },
      });
    }
    beforeLine += removed.length;
    afterLine += added.length;
  }
  return rows;
}

export function diffLines(before: string, after: string): DiffRow[] {
  return pairRows(lcsOps(splitLines(before), splitLines(after)));
}

export function diffStats(rows: DiffRow[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "add") added += 1;
    else if (row.kind === "remove") removed += 1;
    else if (row.kind === "change") {
      added += 1;
      removed += 1;
    }
  }
  return { added, removed };
}
