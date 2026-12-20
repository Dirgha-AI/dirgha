#!/usr/bin/env node
/**
 * Merge-train planner (MERGE-TRAIN-1).
 *
 * Given the open PR/branch queue and a scratch path, simulate merging every
 * branch, in the given order, into a throwaway local clone of `main`. Each
 * merge runs as a real `git merge --no-commit --no-ff`; on conflict the
 * conflicting files are recorded and the merge is aborted so the next branch
 * still gets analysed against the same simulated main. Nothing is ever written
 * back to the source repository (only `git clone` reads it) and no remote is
 * contacted, so the real branches and origin are untouched.
 *
 * From the simulation it derives:
 *   - stacked-branch edges from PR notes ("on #129", "depends on #12", ...)
 *     and from commit ancestry (tip A is an ancestor of tip B),
 *   - a recommended merge order: stacked chains base-first, then clean merges,
 *     then conflicting branches grouped by their primary conflicting file,
 *   - a per-branch status table, conflict hot spots (files causing the most
 *     conflicts) and the dependents blocked by a conflicting parent.
 *
 * Input is `gh pr list` JSON (array of { number, headRefName, title, body,
 * createdAt, ... }), a plain branch list (one per line, `branch`, `branch #12`
 * or `#12 branch`), or a comma-separated list. A limit bounds the analysis.
 *
 * Library use:
 *   import { runMergeTrain, parseBranchList } from "./merge-train.mjs";
 *   const plan = runMergeTrain({ repo: ".", entries: parseBranchList(text),
 *                                scratch: "/tmp/merge-train", limit: 20 });
 *
 * CLI use:
 *   gh pr list --repo Dirgha-AI/dirgha --state open --limit 100 \
 *     --json number,headRefName,createdAt,mergeable,title,body > prs.json
 *   node scripts/merge-train.mjs --repo . --branches prs.json \
 *     --scratch /tmp/merge-train --oldest-first \
 *     --out SPRINTS/reports/merge-train-plan.md
 *   node scripts/merge-train.mjs --repo . --branches prs.json --dry-run --limit 10
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE = "main";

export const USAGE = `Usage: node scripts/merge-train.mjs --repo <git-repo> --branches <file|list|-> [options]

Options:
  --repo <path>       source git repository or worktree (read-only; default: cwd)
  --branches <src>    repeatable. gh pr list JSON file, plain branch file,
                      comma-separated list, or "-" for stdin
  --base <ref>        base branch/ref to merge into (default: main)
  --scratch <path>    where the throwaway clone is created; removed afterwards
                      unless --keep-scratch (default: mkdtemp under TMPDIR)
  --limit <N>         analyse at most N branches; the rest are listed as skipped
  --oldest-first      sort by createdAt before applying --limit
  --out <file>        write the markdown plan here (default: stdout)
  --json <file>       also write the raw plan as JSON
  --dry-run           simulate and print the plan, write nothing
  --keep-scratch      keep the scratch clone for inspection
  --no-ancestry       skip commit-ancestry stack detection (explicit notes only)
  --verbose           progress lines on stderr
  -h, --help          show this help

Exit codes: 0 plan produced (conflicts are data, not failures), 1 usage/git error.`;

const EDGE_PRIORITY = { explicit: 0, ancestry: 1 };

/* ------------------------------------------------------------------ */
/* git helpers                                                         */
/* ------------------------------------------------------------------ */

function runGit(args, { cwd, allowFail = false, input } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error) throw result.error;
  const status = result.status ?? -1;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} failed (exit ${status}): ${(stderr || stdout).trim()}`);
  }
  return { status, stdout, stderr };
}

function firstLine(text) {
  return String(text ?? "").trim().split(/\r?\n/)[0] ?? "";
}

function shortSha(sha) {
  return typeof sha === "string" && sha.length > 12 ? sha.slice(0, 12) : sha;
}

/** Resolve a ref (branch name or sha) in `cwd`; returns { ref, sha } or null. */
export function resolveRef(cwd, ref, prefixes = [""]) {
  if (!ref) return null;
  for (const prefix of prefixes) {
    const candidate = `${prefix}${ref}`;
    const res = runGit(["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], {
      cwd,
      allowFail: true,
    });
    const sha = firstLine(res.stdout);
    if (res.status === 0 && sha) return { ref: candidate, sha };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* input parsing                                                       */
/* ------------------------------------------------------------------ */

function dedupeEntries(entries) {
  const byBranch = new Map();
  for (const entry of entries) {
    const existing = byBranch.get(entry.branch);
    if (!existing) {
      byBranch.set(entry.branch, entry);
      continue;
    }
    if (existing.number == null && entry.number != null) {
      existing.number = entry.number;
      existing.title = existing.title || entry.title;
      existing.body = existing.body || entry.body;
      existing.createdAt = existing.createdAt ?? entry.createdAt;
    } else if (!existing.body && entry.body) {
      existing.body = entry.body;
    }
  }
  return [...byBranch.values()];
}

function normalizeEntry(raw) {
  if (typeof raw === "string") raw = { branch: raw };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("branch entry must be a string or an object");
  }
  const branch = String(raw.branch ?? raw.headRefName ?? raw.name ?? "").trim();
  if (!branch) throw new TypeError("branch entry is missing a branch name");
  let number = null;
  if (Number.isInteger(raw.number)) number = raw.number;
  else if (raw.number != null && /^\d+$/.test(String(raw.number))) number = Number(raw.number);
  return {
    branch,
    number,
    title: typeof raw.title === "string" ? raw.title : "",
    body: typeof raw.body === "string" ? raw.body : "",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : null,
    mergeable: typeof raw.mergeable === "string" ? raw.mergeable : null,
    baseRefName: typeof raw.baseRefName === "string" ? raw.baseRefName : null,
  };
}

/**
 * Parse a branch source: gh JSON (array, or {prs:[...]}), plain text lines
 * (`branch`, `branch #12`, `#12 branch`, `# comment`) or a comma list.
 */
export function parseBranchList(text) {
  const body = String(text ?? "").trim();
  if (!body) return [];
  if (body.startsWith("[") || body.startsWith("{")) {
    const data = JSON.parse(body);
    const list = Array.isArray(data) ? data : data.prs ?? data.branches;
    if (!Array.isArray(list)) {
      throw new Error("JSON branch input must be an array or { prs: [...] }");
    }
    return dedupeEntries(list.map(normalizeEntry));
  }
  const entries = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("#") && !/^#\d+\b/.test(line)) continue; // comment line
    const tokens = line.split(/\s+/);
    let number = null;
    const numberIndex = tokens.findIndex((token) => /^#\d+$/.test(token));
    if (numberIndex !== -1) {
      number = Number(tokens[numberIndex].slice(1));
      tokens.splice(numberIndex, 1);
    }
    const branch = tokens.shift();
    if (!branch) continue;
    entries.push(normalizeEntry({ branch, number, title: tokens.join(" ") }));
  }
  return dedupeEntries(entries);
}

/** Load entries from repeated sources, de-duplicating by branch name. */
export function loadBranchEntries(sources, { stdin = "" } = {}) {
  const merged = [];
  for (const source of sources) {
    let text;
    if (source === "-") text = stdin;
    else if (fs.existsSync(source) && fs.statSync(source).isFile()) text = fs.readFileSync(source, "utf8");
    else text = String(source).split(",").join("\n");
    merged.push(...parseBranchList(text));
  }
  return dedupeEntries(merged);
}

/* ------------------------------------------------------------------ */
/* stacked-branch detection                                            */
/* ------------------------------------------------------------------ */

/**
 * Stack edges from PR titles/bodies that reference another PR in the list,
 * e.g. "stacked on #129", "depends on #12", "on #129", "after #133".
 * Returns de-duplicated { from, to, kind: "explicit", evidence } edges.
 */
export function detectExplicitStacks(entries) {
  const byNumber = new Map();
  for (const entry of entries) {
    if (Number.isInteger(entry.number)) byNumber.set(entry.number, entry.branch);
  }
  const patterns = [
    /\b(?:stacked\s+on|depends\s+on|dependent\s+on|based\s+on|built\s+on|on\s+top\s+of|requires?|parent(?:ed)?\s+(?:on|of)?|blocked\s+by|after)\s+#(\d+)\b/gi,
    /\bon\s+#(\d+)\b/gi,
  ];
  const edges = [];
  const seen = new Set();
  for (const entry of entries) {
    const text = [entry.title, entry.body].filter(Boolean).join("\n");
    if (!text) continue;
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const number = Number(match[1]);
        const parent = byNumber.get(number);
        if (!parent || parent === entry.branch) continue;
        const key = `${parent}\u0000${entry.branch}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ from: parent, to: entry.branch, kind: "explicit", evidence: `#${number}` });
      }
    }
  }
  return edges;
}

/**
 * Stack edges from commit ancestry: if a branch tip is reachable from another
 * branch tip (base..tip), the first must merge before the second. One
 * `git rev-list` per branch keeps this linear instead of O(n^2).
 */
export function detectAncestryStacks(cwd, baseRef, results) {
  const tipToBranch = new Map();
  for (const result of results) {
    if (result.tip) tipToBranch.set(result.tip, result.branch);
  }
  const edges = [];
  const seen = new Set();
  for (const result of results) {
    if (!result.tip) continue;
    const res = runGit(["rev-list", `${baseRef}..${result.tip}`], { cwd, allowFail: true });
    if (res.status !== 0) continue;
    for (const raw of res.stdout.split("\n")) {
      const sha = raw.trim();
      const parent = tipToBranch.get(sha);
      if (!parent || parent === result.branch) continue;
      const key = `${parent}\u0000${result.branch}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from: parent, to: result.branch, kind: "ancestry" });
    }
  }
  return edges;
}

/** Merge edge lists, preferring explicit notes over ancestry for the same pair. */
export function mergeEdges(...edgeLists) {
  const byPair = new Map();
  for (const edges of edgeLists) {
    for (const edge of edges) {
      if (!edge || !edge.from || !edge.to || edge.from === edge.to) continue;
      const key = `${edge.from}\u0000${edge.to}`;
      const existing = byPair.get(key);
      if (!existing || EDGE_PRIORITY[edge.kind] < EDGE_PRIORITY[existing.kind]) {
        byPair.set(key, { ...edge });
      }
    }
  }
  return [...byPair.values()];
}

/**
 * Stable topological order over `nodes` given parent -> child edges. Ties break
 * on `indexOf` (input order). Nodes stuck in a cycle are appended in input
 * order and reported in `cyclic`.
 */
export function topoOrder(nodes, edges, indexOf = () => 0) {
  const nodeSet = new Set(nodes);
  const adjacency = new Map(nodes.map((node) => [node, new Set()]));
  const indegree = new Map(nodes.map((node) => [node, 0]));
  for (const edge of edges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to) || edge.from === edge.to) continue;
    if (adjacency.get(edge.from).has(edge.to)) continue;
    adjacency.get(edge.from).add(edge.to);
    indegree.set(edge.to, indegree.get(edge.to) + 1);
  }
  const ready = nodes.filter((node) => indegree.get(node) === 0);
  const order = [];
  const placed = new Set();
  while (ready.length > 0) {
    ready.sort((a, b) => indexOf(a) - indexOf(b));
    const node = ready.shift();
    if (placed.has(node)) continue;
    placed.add(node);
    order.push(node);
    for (const next of adjacency.get(node)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) ready.push(next);
    }
  }
  const cyclic = nodes.filter((node) => !placed.has(node));
  order.push(...cyclic);
  return { order, cyclic };
}

/* ------------------------------------------------------------------ */
/* simulation                                                          */
/* ------------------------------------------------------------------ */

function listConflicts(cwd) {
  const files = new Set();
  const diff = runGit(["diff", "--name-only", "--diff-filter=U", "-z"], { cwd, allowFail: true });
  for (const file of diff.stdout.split("\0")) if (file) files.add(file);
  if (files.size === 0) {
    const ls = runGit(["ls-files", "-u", "-z"], { cwd, allowFail: true });
    for (const record of ls.stdout.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab !== -1 && record.slice(tab + 1)) files.add(record.slice(tab + 1));
    }
  }
  return [...files].sort();
}

function simulateMerge(cwd, { branch, ref }) {
  const head = runGit(["rev-parse", "HEAD"], { cwd }).stdout.trim();
  const isAncestor =
    runGit(["merge-base", "--is-ancestor", ref, "HEAD"], { cwd, allowFail: true }).status === 0;
  if (isAncestor) {
    return { status: "clean", alreadyMerged: true, conflictingFiles: [], error: null };
  }
  const merge = runGit(
    ["merge", "--no-commit", "--no-ff", "-m", `merge-train: ${branch}`, ref],
    { cwd, allowFail: true },
  );
  if (merge.status === 0) {
    runGit(
      [
        "-c", "user.name=merge-train",
        "-c", "user.email=merge-train@localhost",
        "-c", "commit.gpgsign=false",
        "commit", "-q", "--no-verify", "-m", `merge-train: ${branch}`,
      ],
      { cwd },
    );
    return { status: "clean", alreadyMerged: false, conflictingFiles: [], error: null };
  }
  const conflictingFiles = listConflicts(cwd);
  const error = firstLine(merge.stderr || merge.stdout) || `git merge exited ${merge.status}`;
  runGit(["merge", "--abort"], { cwd, allowFail: true });
  const after = runGit(["rev-parse", "HEAD"], { cwd, allowFail: true }).stdout.trim();
  if (after !== head) runGit(["reset", "--hard", "-q", head], { cwd, allowFail: true });
  if (conflictingFiles.length === 0) {
    return { status: "error", alreadyMerged: false, conflictingFiles: [], error };
  }
  return { status: "conflict", alreadyMerged: false, conflictingFiles, error };
}

/* ------------------------------------------------------------------ */
/* plan assembly                                                       */
/* ------------------------------------------------------------------ */

/** Group conflicting branches by their primary (most common) conflicting file. */
export function groupConflicts(results) {
  const conflicting = results.filter((result) => result.status === "conflict");
  const fileCount = new Map();
  for (const result of conflicting) {
    for (const file of result.conflictingFiles) {
      fileCount.set(file, (fileCount.get(file) ?? 0) + 1);
    }
  }
  const primaryFile = (result) => {
    let best = null;
    for (const file of result.conflictingFiles) {
      const count = fileCount.get(file) ?? 0;
      if (best === null || count > (fileCount.get(best) ?? 0) || (count === (fileCount.get(best) ?? 0) && file < best)) {
        best = file;
      }
    }
    return best ?? "(unknown)";
  };
  const groups = new Map();
  for (const result of conflicting) {
    const key = primaryFile(result);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  return [...groups.entries()]
    .map(([file, branches]) => ({
      file,
      branches: branches.sort(
        (a, b) =>
          a.conflictingFiles.length - b.conflictingFiles.length || a.index - b.index,
      ),
    }))
    .sort((a, b) => b.branches.length - a.branches.length || a.file.localeCompare(b.file));
}

/** Files that cause the most conflicts, with the branches they block. */
export function conflictHotSpots(results, { limit = 10 } = {}) {
  const byFile = new Map();
  for (const result of results) {
    if (result.status !== "conflict") continue;
    for (const file of result.conflictingFiles) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(result.branch);
    }
  }
  return [...byFile.entries()]
    .map(([file, branches]) => ({ file, branches }))
    .sort((a, b) => b.branches.length - a.branches.length || a.file.localeCompare(b.file))
    .slice(0, limit);
}

/** Transitive parents of `branch` that conflict/failed, i.e. why it is blocked. */
function blockedByOf(branch, resultsByBranch, parentsOf) {
  const blockedBy = [];
  const seen = new Set([branch]);
  const queue = [...(parentsOf.get(branch) ?? [])];
  while (queue.length > 0) {
    const parent = queue.shift();
    if (seen.has(parent)) continue;
    seen.add(parent);
    const result = resultsByBranch.get(parent);
    if (result && (result.status === "conflict" || result.status === "missing" || result.status === "error")) {
      blockedBy.push({ branch: parent, status: result.status });
    }
    queue.push(...(parentsOf.get(parent) ?? []));
  }
  return blockedBy;
}

/**
 * Assemble the plan from simulation results and stack edges: annotated
 * branches, ordered sections (stacked -> clean -> conflict groups ->
 * attention) and hot spots.
 */
export function buildMergePlan({ results, edges = [], skipped = [], meta = {} }) {
  const indexOf = new Map(results.map((result, index) => [result.branch, index]));
  const branchSet = new Set(results.map((result) => result.branch));
  const cleanEdges = mergeEdges(edges).filter(
    (edge) => branchSet.has(edge.from) && branchSet.has(edge.to),
  );

  const annotated = results.map((result) => ({
    ...result,
    conflictingFiles: [...(result.conflictingFiles ?? [])],
    dependsOn: [],
    dependents: [],
    blockedBy: [],
  }));
  const byBranch = new Map(annotated.map((result) => [result.branch, result]));
  const parentsOf = new Map(annotated.map((result) => [result.branch, []]));
  for (const edge of cleanEdges) {
    byBranch.get(edge.to)?.dependsOn.push(edge.from);
    byBranch.get(edge.from)?.dependents.push(edge.to);
    parentsOf.get(edge.to)?.push(edge.from);
  }
  for (const result of annotated) {
    result.blockedBy = blockedByOf(result.branch, byBranch, parentsOf);
  }

  const stackedSet = new Set(cleanEdges.flatMap((edge) => [edge.from, edge.to]));
  const stackedOrder = topoOrder([...stackedSet], cleanEdges, (branch) => indexOf.get(branch) ?? 0);

  const cleanSection = annotated
    .filter((result) => result.status === "clean" && !stackedSet.has(result.branch))
    .map((result) => result.branch);
  // Stacked branches are already placed in section 1, so only the rest are
  // grouped here - otherwise every stacked branch would be listed twice.
  const conflictGroups = groupConflicts(annotated.filter((result) => !stackedSet.has(result.branch)));
  const attention = annotated
    .filter((result) => (result.status === "missing" || result.status === "error") && !stackedSet.has(result.branch))
    .map((result) => result.branch);

  const order = [];
  for (const branch of stackedOrder.order) {
    order.push({ branch, section: "stacked", groupFile: null });
  }
  for (const branch of cleanSection) {
    order.push({ branch, section: "clean", groupFile: null });
  }
  for (const group of conflictGroups) {
    for (const result of group.branches) {
      order.push({ branch: result.branch, section: "conflict", groupFile: group.file });
    }
  }
  for (const branch of attention) {
    order.push({ branch, section: "attention", groupFile: null });
  }
  const orderIndex = new Map(order.map((item, index) => [item.branch, index + 1]));

  const hotSpots = conflictHotSpots(annotated);
  const counts = {
    total: annotated.length + skipped.length,
    analyzed: annotated.length,
    clean: annotated.filter((result) => result.status === "clean").length,
    conflict: annotated.filter((result) => result.status === "conflict").length,
    missing: annotated.filter((result) => result.status === "missing").length,
    error: annotated.filter((result) => result.status === "error").length,
    skipped: skipped.length,
    blocked: annotated.filter((result) => result.blockedBy.length > 0).length,
    stackedBranches: stackedSet.size,
    stackedEdges: cleanEdges.length,
    explicitEdges: cleanEdges.filter((edge) => edge.kind === "explicit").length,
    ancestryEdges: cleanEdges.filter((edge) => edge.kind === "ancestry").length,
    conflictFiles: new Set(annotated.flatMap((result) => result.conflictingFiles)).size,
    cycleNodes: stackedOrder.cyclic.length,
  };

  return {
    generatedAt: meta.generatedAt ?? null,
    repo: meta.repo ?? null,
    base: meta.base ?? DEFAULT_BASE,
    baseSha: meta.baseSha ?? null,
    scratch: meta.scratch ?? null,
    limit: meta.limit ?? null,
    dryRun: Boolean(meta.dryRun),
    branches: [...annotated, ...skipped.map((entry) => ({
      ...entry,
      status: "skipped",
      tip: null,
      conflictingFiles: [],
      dependsOn: [],
      dependents: [],
      blockedBy: [],
      alreadyMerged: false,
      error: null,
    }))],
    edges: cleanEdges,
    sections: {
      stacked: stackedOrder.order,
      cyclic: stackedOrder.cyclic,
      clean: cleanSection,
      conflicts: conflictGroups,
      attention,
    },
    order,
    orderIndex: Object.fromEntries(orderIndex),
    hotSpots,
    counts,
  };
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function statusLabel(result) {
  switch (result.status) {
    case "clean":
      return result.alreadyMerged ? "clean (already merged)" : "clean";
    case "conflict":
      return `conflict (${result.conflictingFiles.length} file${result.conflictingFiles.length === 1 ? "" : "s"})`;
    case "missing":
      return "missing ref";
    case "error":
      return "merge error";
    case "skipped":
      return "skipped (limit)";
    default:
      return result.status;
  }
}

function prLabel(result) {
  return result.number != null ? `#${result.number}` : "-";
}

function filesCell(files) {
  return files.length === 0 ? "-" : files.map((file) => `\`${file}\``).join(", ");
}

export function renderPlanMarkdown(plan) {
  const lines = [];
  const push = (...items) => lines.push(...items);
  const { counts } = plan;
  push("# Merge train plan", "");
  push(
    `Generated ${plan.generatedAt ?? "now"} by \`scripts/merge-train.mjs\` from a local simulation only - no branch or remote ref was modified.`,
    "",
  );
  push(`- Repo: \`${plan.repo}\``);
  push(`- Base: \`${plan.base}\`${plan.baseSha ? ` @ \`${shortSha(plan.baseSha)}\`` : ""}`);
  push(
    `- Branches: ${counts.total}${plan.limit ? ` (limit ${plan.limit}: ${counts.analyzed} analysed, ${counts.skipped} skipped)` : ` (${counts.analyzed} analysed)`}`,
  );
  if (plan.scratch) push(`- Scratch clone: \`${plan.scratch}\` (throwaway${plan.dryRun ? ", dry run - nothing written" : ""})`);
  push("");

  push("## Summary", "");
  push("| status | count |", "| --- | ---: |");
  push(`| clean | ${counts.clean} |`);
  push(`| conflict | ${counts.conflict} |`);
  push(`| missing ref | ${counts.missing} |`);
  push(`| merge error | ${counts.error} |`);
  push(`| skipped (limit) | ${counts.skipped} |`);
  push(`| blocked by a conflicting parent | ${counts.blocked} |`);
  push("");
  push(
    `${counts.stackedEdges} stack edge${counts.stackedEdges === 1 ? "" : "s"} (${counts.explicitEdges} from notes, ${counts.ancestryEdges} from ancestry) across ${counts.stackedBranches} branches · ${counts.conflictFiles} distinct conflict file${counts.conflictFiles === 1 ? "" : "s"}.`,
    "",
  );

  push("## Recommended merge order", "");
  push(
    "Apply in this order. Stacked chains come first (base PR before its dependents), then clean merges, then conflicting branches grouped by the file that will fight back first.",
    "",
  );

  push(`### 1. Stacked chains (${plan.sections.stacked.length})`, "");
  if (plan.sections.stacked.length === 0) {
    push("_None detected._", "");
  } else {
    let position = 0;
    for (const branch of plan.sections.stacked) {
      position += 1;
      const result = plan.branches.find((item) => item.branch === branch);
      const deps = result?.dependsOn.length ? ` - depends on ${result.dependsOn.map((dep) => `\`${dep}\``).join(", ")}` : "";
      const conflictFiles = result?.status === "conflict" ? ` - conflicts: ${filesCell(result.conflictingFiles)}` : "";
      push(`${position}. \`${branch}\` (${prLabel(result ?? {})}) - ${statusLabel(result ?? {})}${deps}${conflictFiles}`);
    }
    push("");
    if (plan.sections.cyclic.length > 0) {
      push(`> Cycle detected between ${plan.sections.cyclic.map((branch) => `\`${branch}\``).join(", ")} - order is a guess; verify the stack notes.`, "");
    }
  }

  push(`### 2. Clean merges (${plan.sections.clean.length})`, "");
  if (plan.sections.clean.length === 0) push("_None._", "");
  else {
    let position = plan.sections.stacked.length;
    for (const branch of plan.sections.clean) {
      position += 1;
      const result = plan.branches.find((item) => item.branch === branch);
      push(`${position}. \`${branch}\` (${prLabel(result ?? {})})`);
    }
    push("");
  }

  push(`### 3. Conflicting merges, grouped by primary conflict file`, "");
  if (plan.sections.conflicts.length === 0) push("_None._", "");
  else {
    let position = plan.sections.stacked.length + plan.sections.clean.length;
    for (const group of plan.sections.conflicts) {
      push(`#### \`${group.file}\` (${group.branches.length})`, "");
      push("| branch | PR | all conflicting files | blocked by |", "| --- | --- | --- | --- |");
      for (const result of group.branches) {
        position += 1;
        const blocked = result.blockedBy.length
          ? result.blockedBy.map((item) => `\`${item.branch}\` (${item.status})`).join(", ")
          : "-";
        push(`| ${position}. \`${result.branch}\` | ${prLabel(result)} | ${filesCell(result.conflictingFiles)} | ${blocked} |`);
      }
      push("");
    }
  }

  if (plan.sections.attention.length > 0) {
    push(`### 4. Needs attention (${plan.sections.attention.length})`, "");
    for (const branch of plan.sections.attention) {
      const result = plan.branches.find((item) => item.branch === branch);
      push(`- \`${branch}\` (${prLabel(result ?? {})}) - ${statusLabel(result ?? {})}${result?.error ? `: ${result.error}` : ""}`);
    }
    push("");
  }

  push("## Per-branch status", "");
  push("| branch | PR | status | stack | conflicting files |", "| --- | --- | --- | --- | --- |");
  for (const result of plan.branches) {
    const stack = [];
    if (result.dependsOn.length) stack.push(`after ${result.dependsOn.map((dep) => `\`${dep}\``).join(", ")}`);
    if (result.dependents.length) stack.push(`before ${result.dependents.map((dep) => `\`${dep}\``).join(", ")}`);
    push(
      `| \`${result.branch}\` | ${prLabel(result)} | ${statusLabel(result)} | ${stack.join("; ") || "-"} | ${filesCell(result.conflictingFiles)} |`,
    );
  }
  push("");

  push("## Conflict hot spots", "");
  if (plan.hotSpots.length === 0) push("_No conflicts - nothing to untangle._", "");
  else {
    push("| file | branches | who |", "| --- | ---: | --- |");
    for (const spot of plan.hotSpots) {
      push(`| \`${spot.file}\` | ${spot.branches.length} | ${spot.branches.map((branch) => `\`${branch}\``).join(", ")} |`);
    }
    push("");
    push(
      "Resolve a hot spot once, at the top of its group: merge or rebase the first branch that touches it, then rebase the rest onto the new base instead of resolving the same file N times.",
      "",
    );
  }

  const blocked = plan.branches.filter((result) => result.blockedBy.length > 0);
  if (blocked.length > 0) {
    push("## Blocked dependents", "");
    for (const result of blocked) {
      push(
        `- \`${result.branch}\` waits on ${result.blockedBy.map((item) => `\`${item.branch}\` (${item.status})`).join(", ")} - rebase it after the parent lands.`,
      );
    }
    push("");
  }

  push("## Notes", "");
  push("- Simulation merges each branch in input order into a throwaway clone; clean merges are kept, conflicts are aborted so the next branch is still analysed against the same main.");
  push("- Stack edges come from PR notes and from commit ancestry (`base..tip` reachability); ancestry is skipped with `--no-ancestry`.");
  push("- A branch that is not present in the local clone is reported as `missing ref` - fetch it and rerun to include it.");
  const topSpot = plan.hotSpots[0];
  if (topSpot && counts.conflict > 0 && topSpot.branches.length >= Math.ceil(counts.conflict / 2)) {
    push(
      `- \`${topSpot.file}\` dominates (${topSpot.branches.length} of ${counts.conflict} conflicts). Merge in small batches (5-10 branches), resolve that file once per batch keeping every section, then rebase the next batch onto the new main and rerun this planner: the simulation never resolves a conflict, so interactions that only appear after one is fixed stay hidden.`,
    );
  }
  if (counts.blocked > 0) {
    push(`- ${counts.blocked} branch${counts.blocked === 1 ? "" : "es"} depend on a conflicting parent; land or rebase the parent first (see Blocked dependents).`);
  }
  if (plan.limit) push(`- \`--limit ${plan.limit}\` bounded this run; rerun without it (or with a bigger limit) for the rest.`);
  push("");

  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* runner                                                              */
/* ------------------------------------------------------------------ */

function prepareScratch(scratch) {
  if (!scratch) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "merge-train-"));
    return { root, clone: path.join(root, "repo") };
  }
  const clone = path.resolve(scratch);
  if (fs.existsSync(clone)) {
    if (!fs.statSync(clone).isDirectory()) throw new Error(`scratch path is not a directory: ${clone}`);
    if (fs.readdirSync(clone).length > 0) throw new Error(`scratch path is not empty: ${clone}`);
  } else {
    fs.mkdirSync(path.dirname(clone), { recursive: true });
  }
  return { root: clone, clone };
}

function removeScratch(root, keep) {
  if (keep) return;
  fs.rmSync(root, { recursive: true, force: true });
}

function sortEntries(entries, oldestFirst) {
  if (!oldestFirst) return [...entries];
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const at = a.entry.createdAt ? Date.parse(a.entry.createdAt) : Number.POSITIVE_INFINITY;
      const bt = b.entry.createdAt ? Date.parse(b.entry.createdAt) : Number.POSITIVE_INFINITY;
      if (at !== bt) return at - bt;
      return a.index - b.index;
    })
    .map((item) => item.entry);
}

/**
 * Run the whole simulation and return the plan (also carrying `markdown`).
 * `entries` are branch records from parseBranchList/loadBranchEntries; the
 * `limit` is applied after the optional oldest-first sort.
 */
export function runMergeTrain(options = {}) {
  const {
    repo = process.cwd(),
    base = DEFAULT_BASE,
    entries = [],
    limit = null,
    oldestFirst = false,
    scratch = null,
    keepScratch = false,
    dryRun = false,
    out = null,
    json = null,
    noAncestry = false,
    now = new Date(),
    verbose = false,
    log = () => {},
  } = options;

  const repoPath = path.resolve(repo);
  const gitDir = runGit(["rev-parse", "--git-dir"], { cwd: repoPath, allowFail: true });
  if (gitDir.status !== 0) throw new Error(`not a git repository: ${repoPath}`);

  const ordered = sortEntries(entries, oldestFirst);
  const analysed = limit ? ordered.slice(0, limit) : ordered;
  const skipped = limit ? ordered.slice(limit) : [];
  if (analysed.length === 0) throw new Error("no branches to analyse (empty branch list)");

  const { root: scratchRoot, clone } = prepareScratch(scratch);
  try {
    runGit(["clone", "--shared", "--no-checkout", "--quiet", repoPath, clone]);
    const baseRef = resolveRef(clone, base, ["", "origin/", "refs/remotes/origin/"]);
    if (!baseRef) throw new Error(`base ref not found in the clone: ${base}`);
    runGit(["checkout", "-q", "-B", "merge-train-base", baseRef.sha], { cwd: clone });
    runGit(["reset", "--hard", "-q", baseRef.sha], { cwd: clone });
    runGit(["clean", "-qfd"], { cwd: clone });

    const results = [];
    for (const [index, entry] of analysed.entries()) {
      const resolved = resolveRef(clone, entry.branch, [
        "refs/remotes/origin/",
        "",
        "refs/heads/",
      ]);
      const result = {
        index,
        branch: entry.branch,
        number: entry.number ?? null,
        title: entry.title ?? "",
        createdAt: entry.createdAt ?? null,
        mergeable: entry.mergeable ?? null,
        tip: resolved?.sha ?? null,
        status: "missing",
        alreadyMerged: false,
        conflictingFiles: [],
        error: null,
      };
      if (resolved) {
        Object.assign(result, simulateMerge(clone, { branch: entry.branch, ref: resolved.sha }));
      }
      results.push(result);
      if (verbose) {
        log(
          `[${index + 1}/${analysed.length}] ${entry.branch}: ${result.status}${result.conflictingFiles.length ? ` (${result.conflictingFiles.length} files)` : ""}`,
        );
      }
    }

    const explicitEdges = detectExplicitStacks(analysed);
    const ancestryEdges = noAncestry ? [] : detectAncestryStacks(clone, baseRef.sha, results);
    const plan = buildMergePlan({
      results,
      edges: [...explicitEdges, ...ancestryEdges],
      skipped,
      meta: {
        generatedAt: now.toISOString(),
        repo: repoPath,
        base,
        baseSha: baseRef.sha,
        scratch: scratchRoot,
        limit,
        dryRun,
      },
    });
    plan.markdown = renderPlanMarkdown(plan);

    if (!dryRun && out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(path.resolve(out), plan.markdown);
    }
    if (!dryRun && json) {
      fs.mkdirSync(path.dirname(path.resolve(json)), { recursive: true });
      const { markdown, ...rest } = plan;
      fs.writeFileSync(path.resolve(json), `${JSON.stringify(rest, null, 2)}\n`);
    }
    return plan;
  } finally {
    removeScratch(scratchRoot, keepScratch);
  }
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

export function parseArgs(argv) {
  const options = {
    repo: process.cwd(),
    base: DEFAULT_BASE,
    branches: [],
    scratch: null,
    out: null,
    json: null,
    limit: null,
    oldestFirst: false,
    dryRun: false,
    keepScratch: false,
    noAncestry: false,
    verbose: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    let flag = arg;
    let inline = null;
    if (arg.startsWith("--") && arg.includes("=")) {
      flag = arg.slice(0, arg.indexOf("="));
      inline = arg.slice(arg.indexOf("=") + 1);
    }
    const value = () => {
      if (inline !== null) return inline;
      index += 1;
      if (index >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[index];
    };
    switch (flag) {
      case "--repo":
        options.repo = value();
        break;
      case "--base":
        options.base = value();
        break;
      case "--branch":
      case "--branches":
        options.branches.push(value());
        break;
      case "--scratch":
        options.scratch = value();
        break;
      case "--out":
        options.out = value();
        break;
      case "--json":
        options.json = value();
        break;
      case "--limit": {
        const raw = value();
        const limit = Number(raw);
        if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer, got ${raw}`);
        options.limit = limit;
        break;
      }
      case "--oldest-first":
        options.oldestFirst = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--keep-scratch":
        options.keepScratch = true;
        break;
      case "--no-ancestry":
        options.noAncestry = true;
        break;
      case "--verbose":
        options.verbose = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`merge-train: ${error.message}\n\n${USAGE}`);
    return 1;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (options.branches.length === 0) {
      throw new Error(`provide --branches <file|list|->\n\n${USAGE}`);
    }
    const stdin = options.branches.includes("-") ? fs.readFileSync(0, "utf8") : "";
    const entries = loadBranchEntries(options.branches, { stdin });
    const plan = runMergeTrain({
      ...options,
      entries,
      log: (line) => console.error(`merge-train: ${line}`),
    });
    if (options.dryRun || !options.out) process.stdout.write(plan.markdown);
    if (options.out && !options.dryRun) console.error(`merge-train: wrote ${path.resolve(options.out)}`);
    if (options.json && !options.dryRun) console.error(`merge-train: wrote ${path.resolve(options.json)}`);
    return 0;
  } catch (error) {
    console.error(`merge-train: ${error.message}`);
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exitCode = main();
