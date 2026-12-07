/**
 * Static branch/file-overlap scheduler (ORCH-4, T-296).
 *
 * Given work items that each touch a branch and a set of files, compute a
 * schedule into "waves" (groups that may run at the same time) such that no
 * two items in the same wave overlap on branch or on any file. This is graph
 * colouring on the conflict graph (items are vertices; an edge joins items
 * that share a branch or a file), solved greedily with DSATUR — pick the
 * unplaced item with the most distinct colours among its neighbours — which
 * is the classic kander-style first-fit/interval-colouring approach adapted
 * to general conflict graphs. Ties break on conflict degree, then on item id,
 * so the output is deterministic.
 *
 * A wave is also capped at a max-concurrency limit supplied by the RAM-aware
 * governor (`ramAwareConcurrency`): on this 8 GB host the cap is derived from
 * actually-free memory rather than a fixed worker count. The factory launcher
 * (read-only reference: factory/config.json) queues up to 12 workers but
 * keeps at most 3 live; the governor's ceiling defaults to that queued cap
 * (12) and free RAM normally pulls the effective cap well below it.
 *
 * Library use:
 *   import { buildSchedule, deriveItemFiles } from "./orch-schedule.mjs";
 *   const plan = buildSchedule(items, { maxConcurrency: 3 });
 *   const withFiles = deriveItemFiles(items, { baseRef: "main", cwd });
 *
 * CLI use:
 *   node scripts/orch-schedule.mjs plan.json [--base-ref main] [--max-concurrency N]
 *   cat plan.json | node scripts/orch-schedule.mjs -
 * Prints deterministic JSON: { waves, waveCount, maxConcurrency, items }.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { pathToFileURL } from "node:url";

export const DEFAULT_PER_WORKER_BYTES = 1024 * 1024 * 1024; // 1 GiB per worker
export const DEFAULT_MAX_CONCURRENCY = 12; // factory queued-worker ceiling (factory/config.json)

/** Normalise a path for comparison: forward slashes, no leading ./, no dup slashes. */
export function normalizeFilePath(file) {
  if (typeof file !== "string") throw new TypeError(`file path must be a string, got ${typeof file}`);
  let p = file.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/{2,}/g, "/");
  return p;
}

function normalizeFiles(files) {
  if (files === undefined || files === null) return [];
  const list = typeof files === "string" ? [files] : [...files];
  return [...new Set(list.map(normalizeFilePath).filter((p) => p !== ""))].sort();
}

/**
 * Validate and normalise one work item to { id, branch, files } with sorted,
 * de-duplicated files. `branch` defaults to "" (no branch constraint).
 */
export function normalizeItem(item) {
  if (item === null || typeof item !== "object" || Array.isArray(item)) {
    throw new TypeError("work item must be an object { id, branch, files }");
  }
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) throw new TypeError("work item requires a non-empty string id");
  return {
    id,
    branch: typeof item.branch === "string" ? item.branch.trim() : "",
    files: normalizeFiles(item.files),
  };
}

export function normalizeItems(items) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  const normalized = items.map(normalizeItem);
  const seen = new Set();
  for (const item of normalized) {
    if (seen.has(item.id)) throw new TypeError(`duplicate work item id: ${item.id}`);
    seen.add(item.id);
  }
  return normalized;
}

function conflictsNormalized(x, y) {
  if (x.branch !== "" && x.branch === y.branch) return true;
  const yFiles = new Set(y.files);
  return x.files.some((f) => yFiles.has(f));
}

/** True when two (raw or normalised) items share a branch or any file. */
export function itemsConflict(a, b) {
  return conflictsNormalized(normalizeItem(a), normalizeItem(b));
}

/** Conflict graph as sorted ids plus sorted [a, b] edges (a < b). */
export function buildConflictGraph(items) {
  const normalized = normalizeItems(items);
  const edges = [];
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      if (conflictsNormalized(normalized[i], normalized[j])) {
        const pair = [normalized[i].id, normalized[j].id].sort();
        edges.push(pair);
      }
    }
  }
  edges.sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0));
  return { nodes: normalized.map((i) => i.id).sort(), edges };
}

/**
 * RAM-aware concurrency governor: how many workers fit in the memory that is
 * actually free right now. cap = clamp(floor(freeBytes / perWorkerBytes),
 * min, max). Memory figures are injectable so scheduling stays testable and
 * deterministic; by default they come from node:os.
 */
export function ramAwareConcurrency(options = {}) {
  const {
    totalBytes = os.totalmem(),
    freeBytes = os.freemem(),
    perWorkerBytes = DEFAULT_PER_WORKER_BYTES,
    min = 1,
    max = DEFAULT_MAX_CONCURRENCY,
  } = options;
  if (!Number.isFinite(perWorkerBytes) || perWorkerBytes <= 0) {
    throw new TypeError("perWorkerBytes must be a positive number");
  }
  if (!Number.isInteger(min) || min < 1) throw new TypeError("min must be an integer >= 1");
  if (!Number.isInteger(max) || max < min) throw new TypeError("max must be an integer >= min");
  const free = Number.isFinite(freeBytes) && freeBytes > 0 ? freeBytes : 0;
  const totalCap = Number.isFinite(totalBytes) && totalBytes > 0 ? Math.ceil(totalBytes / perWorkerBytes) : max;
  const byFreeRam = Math.floor(free / perWorkerBytes);
  return Math.min(max, totalCap, Math.max(min, byFreeRam));
}

function resolveConcurrency(options = {}) {
  const cap = options.maxConcurrency ?? options.concurrency ?? options.cap;
  if (cap !== undefined && cap !== null) {
    if (!Number.isInteger(cap) || cap < 1) throw new TypeError("maxConcurrency must be an integer >= 1");
    return cap;
  }
  return ramAwareConcurrency(options.governor ?? {});
}

/**
 * Colour the conflict graph into waves with DSATUR: repeatedly place the
 * unplaced item whose neighbours already span the most waves (then highest
 * conflict degree, then smallest id) into the lowest-indexed wave that has
 * no conflicting item and is below the concurrency cap. Returns waves as
 * arrays of ids, sorted within each wave for deterministic output.
 */
export function scheduleWaves(items, options = {}) {
  const normalized = normalizeItems(items);
  const cap = resolveConcurrency(options);
  const neighbours = new Map(normalized.map((i) => [i.id, new Set()]));
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      if (conflictsNormalized(normalized[i], normalized[j])) {
        neighbours.get(normalized[i].id).add(normalized[j].id);
        neighbours.get(normalized[j].id).add(normalized[i].id);
      }
    }
  }

  const waves = []; // array of id arrays
  const waveOf = new Map(); // id -> wave index
  const unplaced = new Set(normalized.map((i) => i.id));

  while (unplaced.size > 0) {
    let pick = null;
    for (const id of unplaced) {
      const neighbourWaves = new Set();
      for (const n of neighbours.get(id)) if (waveOf.has(n)) neighbourWaves.add(waveOf.get(n));
      const candidate = { id, saturation: neighbourWaves.size, degree: neighbours.get(id).size };
      if (
        pick === null ||
        candidate.saturation > pick.saturation ||
        (candidate.saturation === pick.saturation && candidate.degree > pick.degree) ||
        (candidate.saturation === pick.saturation && candidate.degree === pick.degree && candidate.id < pick.id)
      ) {
        pick = candidate;
      }
    }

    let placed = false;
    for (let w = 0; w < waves.length; w++) {
      if (waves[w].length >= cap) continue;
      if (waves[w].some((other) => neighbours.get(pick.id).has(other))) continue;
      waves[w].push(pick.id);
      waveOf.set(pick.id, w);
      placed = true;
      break;
    }
    if (!placed) {
      waveOf.set(pick.id, waves.length);
      waves.push([pick.id]);
    }
    unplaced.delete(pick.id);
  }

  return waves.map((wave) => [...wave].sort());
}

/** Full deterministic schedule: normalised items + waves + the cap used. */
export function buildSchedule(items, options = {}) {
  const normalized = normalizeItems(items);
  const cap = resolveConcurrency(options);
  const waves = scheduleWaves(normalized, { maxConcurrency: cap });
  const sortedItems = [...normalized].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { waves, waveCount: waves.length, maxConcurrency: cap, items: sortedItems };
}

/** Parse `git diff --name-only` output into sorted, de-duplicated paths. */
export function parseGitDiffNameOnly(output) {
  if (typeof output !== "string") throw new TypeError("git diff output must be a string");
  const files = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map(normalizeFilePath);
  return [...new Set(files)].sort();
}

const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/~^@-]*$/;
function assertSafeRef(ref, what) {
  if (typeof ref !== "string" || !REF_PATTERN.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".")) {
    throw new TypeError(`unsafe or invalid ${what}: ${JSON.stringify(ref)}`);
  }
  return ref;
}

function defaultGitRunner(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/**
 * Derive each item's file set from a git diff against a base ref.
 * Items with a branch diff as `git diff --name-only <base>...<branch>`
 * (files changed on that branch since it diverged from the base); items
 * without one (or whose branch is the base) diff the working tree against
 * the base: `git diff --name-only <base>`. `runner(args, cwd)` is injectable
 * for tests; the default runs git via execFileSync (no shell).
 */
export function deriveItemFiles(items, options = {}) {
  const { baseRef, cwd, runner = defaultGitRunner } = options;
  assertSafeRef(baseRef, "baseRef");
  const normalized = normalizeItems(items);
  return normalized.map((item) => {
    const args =
      item.branch && item.branch !== baseRef
        ? ["diff", "--name-only", `${baseRef}...${assertSafeRef(item.branch, "branch")}`]
        : ["diff", "--name-only", baseRef];
    return { ...item, files: parseGitDiffNameOnly(runner(args, cwd)) };
  });
}

/**
 * Accept a CLI plan: a bare item array, or
 * { items, baseRef, maxConcurrency } (concurrency/cap also honoured).
 * Explicit options win over plan values.
 */
export function parsePlan(plan, options = {}) {
  const rawItems = Array.isArray(plan) ? plan : plan?.items;
  if (!Array.isArray(rawItems)) throw new TypeError("plan must be an item array or { items: [...] }");
  const baseRef = options.baseRef ?? (!Array.isArray(plan) ? plan.baseRef : undefined);
  const maxConcurrency =
    options.maxConcurrency ?? options.concurrency ?? (!Array.isArray(plan) ? (plan.maxConcurrency ?? plan.concurrency ?? plan.cap) : undefined);
  let items = normalizeItems(rawItems);
  if (baseRef !== undefined && baseRef !== null) {
    items = deriveItemFiles(items, { baseRef, cwd: options.cwd, runner: options.runner });
  }
  return { items, baseRef, maxConcurrency };
}

const USAGE = `Usage: node scripts/orch-schedule.mjs [plan.json | -] [--base-ref <ref>] [--max-concurrency <n>]

Reads a JSON plan ({ items: [{ id, branch, files }] } or a bare array; stdin
when the path is omitted or "-"), optionally derives files from
git diff --name-only against --base-ref, and prints the wave schedule as JSON.
Without --max-concurrency the wave size cap comes from the RAM-aware governor.`;

export function main(argv = process.argv.slice(2)) {
  let planPath = null;
  let baseRef;
  let maxConcurrency;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    } else if (arg === "--base-ref") {
      baseRef = argv[++i];
      if (baseRef === undefined) throw new TypeError("--base-ref requires a value");
    } else if (arg.startsWith("--base-ref=")) {
      baseRef = arg.slice("--base-ref=".length);
    } else if (arg === "--max-concurrency") {
      maxConcurrency = Number(argv[++i]);
    } else if (arg.startsWith("--max-concurrency=")) {
      maxConcurrency = Number(arg.slice("--max-concurrency=".length));
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new TypeError(`unknown option: ${arg}\n${USAGE}`);
    } else if (planPath === null) {
      planPath = arg;
    } else {
      throw new TypeError(`unexpected extra argument: ${arg}\n${USAGE}`);
    }
  }

  const text = planPath === null || planPath === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(planPath, "utf8");
  let plan;
  try {
    plan = JSON.parse(text);
  } catch (err) {
    throw new TypeError(`plan is not valid JSON: ${err.message}`);
  }
  const parsed = parsePlan(plan, { baseRef, maxConcurrency });
  const schedule = buildSchedule(parsed.items, {
    maxConcurrency: parsed.maxConcurrency ?? maxConcurrency,
  });
  process.stdout.write(`${JSON.stringify(schedule, null, 2)}\n`);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`orch-schedule: ${err.message}\n`);
    process.exitCode = 1;
  }
}
