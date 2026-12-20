/**
 * Small deterministic unified-diff generator for draft patches.
 *
 * Operates on newline-terminated text files and emits standard `git apply`
 * compatible hunks with three lines of context. Bounded by the size of the
 * fixture files it runs on; no external dependency.
 *
 * Licensed under the Apache License, Version 2.0.
 */

interface DiffOp {
  type: " " | "-" | "+";
  line: string;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function buildOps(before: string[], after: string[]): DiffOp[] {
  const n = before.length;
  const m = after.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        before[i] === after[j]
          ? (lcs[i + 1]![j + 1] ?? 0) + 1
          : Math.max(lcs[i + 1]![j] ?? 0, lcs[i]![j + 1] ?? 0);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ type: " ", line: before[i]! });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]![j] ?? 0) >= (lcs[i]![j + 1] ?? 0)) {
      ops.push({ type: "-", line: before[i]! });
      i += 1;
    } else {
      ops.push({ type: "+", line: after[j]! });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: "-", line: before[i]! });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: "+", line: after[j]! });
    j += 1;
  }
  return ops;
}

/**
 * Create a unified diff for one file. Returns an empty string when the file is
 * unchanged. Both inputs should end with a newline.
 */
export function createUnifiedDiff(path: string, before: string, after: string): string {
  if (before === after) return "";
  const ops = buildOps(splitLines(before), splitLines(after));
  const changedIndices: number[] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index]!.type !== " ") changedIndices.push(index);
  }
  if (changedIndices.length === 0) return "";

  const context = 3;
  const ranges: Array<{ start: number; end: number }> = [];
  for (const index of changedIndices) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  // Precompute 1-based old/new line positions before each op index.
  const oldAt: number[] = new Array(ops.length + 1).fill(1);
  const newAt: number[] = new Array(ops.length + 1).fill(1);
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index]!;
    oldAt[index + 1] = oldAt[index]! + (op.type === "+" ? 0 : 1);
    newAt[index + 1] = newAt[index]! + (op.type === "-" ? 0 : 1);
  }

  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  for (const range of ranges) {
    let oldCount = 0;
    let newCount = 0;
    for (let index = range.start; index <= range.end; index += 1) {
      const type = ops[index]!.type;
      if (type !== "+") oldCount += 1;
      if (type !== "-") newCount += 1;
    }
    const oldStart = oldCount === 0 ? oldAt[range.start]! - 1 : oldAt[range.start]!;
    const newStart = newCount === 0 ? newAt[range.start]! - 1 : newAt[range.start]!;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let index = range.start; index <= range.end; index += 1) {
      const op = ops[index]!;
      out.push(`${op.type}${op.line}`);
    }
  }
  return `${out.join("\n")}\n`;
}
