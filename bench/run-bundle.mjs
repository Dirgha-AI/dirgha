#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Reproducible bench run bundle (gap G-09, reproducibility half).
 *
 * Runs the repository's deterministic, offline benchmarks and writes ONE JSON
 * bundle: schema id, timestamp, git sha, Node/npm versions, machine shape, the
 * exact inputs (seeds and sizes), the captured outputs, wall-clock with the
 * number of repetitions, and the exact command line that reproduces each
 * probe. `bench/verify-bundle.mjs` re-runs it and fails on any result outside
 * the bundle's declared tolerance.
 *
 * Rules this script enforces on itself:
 *
 *   - Deterministic only. Every probe that runs here is offline and calls no
 *     model. A probe whose repeated runs disagree with each other (a
 *     deterministic probe that is not deterministic) is recorded as
 *     `nondeterministic` and exits non-zero instead of being averaged away.
 *   - Model measurements are attested, never re-run. They are recorded from a
 *     committed artifact with its exact model id, and labelled as such.
 *   - A stale or missing build fails closed: three probes import from `dist/`,
 *     and measuring an old build while claiming the new commit is the exact
 *     mistake this repository's bench README warns about.
 *   - Scratch paths never enter the bundle: argv carries `<tmp>` in place of the
 *     per-run directory, and no hostname or IP is recorded.
 *
 * Usage:
 *   node bench/run-bundle.mjs --out bench/bundles/<name>.json [options]
 *
 * Options:
 *   --out <path>        Where to write the bundle (required).
 *   --repetitions <n>   Runs per replay probe (default 3, minimum 1).
 *   --probe <id>        Run only this probe (repeatable, or comma-separated).
 *   --id <name>         Bundle id (default derived from the UTC date).
 *   --json              Print the bundle to stdout instead of the summary.
 *   -h, --help          Show this help.
 *
 * Exit codes: 0 every probe ok, 1 a probe failed or was not deterministic,
 * 2 usage error or unusable checkout (no build, unknown probe).
 *
 * Zero third-party dependencies; Node stdlib only.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg, platform, arch, release, totalmem } from "node:os";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { BUNDLE_SCHEMA, BundleError, describeTolerance, median, roundTo, sha256Digest, validateTolerance } from "./bundle-core.mjs";
import { PROBES, attestDigest, createProbeContext, probeById } from "./bundle-probes.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

const LABEL =
  "One benchmark run on a shared cloud server. Internal reproducibility evidence: it shows these numbers can be reproduced from this commit on a comparable machine, not that they are a public performance claim.";
const PURPOSE =
  "Close the reproducibility half of gap G-09: a committed record of one run plus a verifier that fails when the numbers cannot be reproduced within a declared tolerance.";
const CAVEATS = Object.freeze([
  "Verifies reproducibility, not correctness of the benchmark's premise: a probe can be reproducible and still measure the wrong thing.",
  "Timings are measured on a shared 2-vCPU host and are not comparable across machines; only the repository's own gates make performance claims, and they do it against their own committed baselines.",
  "Attested probes (model runs) are re-read from a committed artifact, never re-executed: their sampling variance is untested here.",
  "Nothing in this bundle changes, and nothing here may be quoted as, a public number.",
]);

const USAGE = `Usage:
  node bench/run-bundle.mjs --out bench/bundles/<name>.json [options]

Options:
  --out <path>        Where to write the bundle (required).
  --repetitions <n>   Runs per replay probe (default 3, minimum 1).
  --probe <id>        Run only this probe (repeatable, or comma-separated).
  --id <name>         Bundle id (default derived from the UTC date).
  --json              Print the bundle to stdout instead of the summary.
  -h, --help          Show this help.

Probes: ${PROBES.map((probe) => `${probe.id} (${probe.reproducibility}${probe.kind === "model" ? ", model" : ""})`).join(", ")}

Prerequisite: npm run build. Probes that import from dist/ refuse to run against
a missing or stale build rather than measuring an old one.`;

function parseArgs(argv) {
  const opts = { out: null, repetitions: 3, probes: [], id: null, json: false, help: false };
  const next = (index, flag) => {
    const value = argv[index];
    if (value === undefined || value.startsWith("--")) throw new BundleError(`${flag} requires a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") {
      opts.out = next(index + 1, arg);
      index += 1;
    } else if (arg === "--repetitions") {
      opts.repetitions = Number(next(index + 1, arg));
      index += 1;
    } else if (arg === "--probe") {
      opts.probes.push(...next(index + 1, arg).split(",").map((value) => value.trim()).filter(Boolean));
      index += 1;
    } else if (arg === "--id") {
      opts.id = next(index + 1, arg);
      index += 1;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new BundleError(`unknown argument: ${arg}`);
    }
  }
  if (opts.help) return opts;
  if (!opts.out) throw new BundleError("--out <path> is required");
  if (!Number.isInteger(opts.repetitions) || opts.repetitions < 1) {
    throw new BundleError("--repetitions must be an integer >= 1");
  }
  for (const id of opts.probes) probeById(id);
  return opts;
}

function git(args) {
  const result = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
  if (result.status !== 0) return null;
  return (result.stdout ?? "").trim();
}

/**
 * Repository identity. `excludePaths` are files this run is about to write (the
 * bundle itself); excluding them keeps `dirtyFiles` a statement about the tree
 * that was measured rather than about the run's own output. The exclusion is
 * recorded in the bundle so a reader can see exactly what was left out.
 */
function repoInfo(excludePaths = []) {
  const commit = git(["rev-parse", "HEAD"]);
  if (!commit) throw new BundleError("not a git checkout: git rev-parse HEAD failed");
  const excluded = excludePaths.map((path) => relative(REPO_ROOT, path).split(sep).join("/"));
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" });
  const dirty = (status.stdout ?? "")
    .split(/\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
    .filter((file) => !excluded.some((path) => path === file || path.startsWith(`${file.replace(/\/$/, "")}/`)));
  let packageVersion = null;
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    packageVersion = `${pkg.name}@${pkg.version}`;
  } catch {
    packageVersion = null;
  }
  return {
    commit,
    commitShort: commit.slice(0, 12),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
    dirtyFiles: dirty.length,
    dirtyPaths: dirty.slice(0, 10),
    excludedFromDirty: excluded,
    packageVersion,
  };
}

function newestMtime(dir) {
  let newest = 0;
  let entries = [];
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath ?? dir, entry.name);
    try {
      const mtime = statSync(path).mtimeMs;
      if (mtime > newest) newest = mtime;
    } catch {
      // A file that vanished mid-walk cannot make the build look fresher.
    }
  }
  return newest === 0 ? null : newest;
}

function buildInfo() {
  const dist = join(REPO_ROOT, "dist");
  const src = join(REPO_ROOT, "src");
  const distPresent = existsSync(join(dist, "cli", "main.js"));
  const distNewest = newestMtime(dist);
  const srcNewest = newestMtime(src);
  const stale = distPresent && distNewest !== null && srcNewest !== null && srcNewest > distNewest;
  return {
    command: "npm run build",
    distPresent,
    distNewestMtime: distNewest === null ? null : new Date(distNewest).toISOString(),
    srcNewestMtime: srcNewest === null ? null : new Date(srcNewest).toISOString(),
    stale: Boolean(stale),
    note: "Probes marked requiresBuild import from dist/. A stale dist would measure an older tree than the recorded commit, so it fails closed.",
  };
}

function runtimeInfo() {
  const npm = spawnSync("npm", ["--version"], { cwd: REPO_ROOT, encoding: "utf8" });
  return {
    node: process.version,
    npm: npm.status === 0 ? (npm.stdout ?? "").trim() : null,
    platform: platform(),
    arch: arch(),
    release: release(),
  };
}

function machineInfo() {
  const cpuList = cpus();
  const totalMemMb = Math.round(totalmem() / (1024 * 1024));
  const [one, five, fifteen] = loadavg();
  return {
    shape: `${cpuList.length} vCPU / ${totalMemMb} MB / ${platform()} ${arch()}`,
    cpuModel: cpuList[0]?.model ?? "unknown",
    cpuCount: cpuList.length,
    totalMemMb,
    loadavg: { one: roundTo(one, 2), five: roundTo(five, 2), fifteen: roundTo(fifteen, 2) },
    note: "Shared host: other jobs run beside this one. Load average is recorded so a reader can tell a quiet run from a loaded one.",
  };
}

/** Run one probe once and return its capture, digest and wall clock. */
function runProbeOnce(probe) {
  const tmpDir = mkdtempSync(join(tmpdir(), `dirgha-run-bundle-${probe.id}-`));
  try {
    const ctx = createProbeContext({ repoRoot: REPO_ROOT, tmpDir });
    const argv = probe.argv(ctx);
    const started = performance.now();
    const result = spawnSync(process.execPath, argv, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const wallMs = roundTo(performance.now() - started, 1);
    const exitCode = result.status ?? 1;
    const runCtx = createProbeContext({
      repoRoot: REPO_ROOT,
      tmpDir,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode,
    });
    const stderrTail = (result.stderr ?? "").trim().split("\n").slice(-3).join(" | ") || null;
    let capture = null;
    let captureError = null;
    if (exitCode === 0) {
      try {
        capture = probe.extract(runCtx);
      } catch (error) {
        captureError = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      argv: ["node", ...argv].map((value) => (String(value).startsWith(tmpDir) ? "<tmp>" : String(value))),
      wallMs,
      exitCode,
      stderrTail,
      capture,
      captureError,
      digest: capture === null ? null : sha256Digest(capture),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function recordReplayProbe(probe, repetitions) {
  validateTolerance(probe.tolerance, `${probe.id}.tolerance`);
  const runs = [];
  for (let index = 0; index < repetitions; index += 1) {
    runs.push(runProbeOnce(probe));
    if (runs[runs.length - 1].exitCode !== 0) break;
  }
  const wallMs = runs.map((run) => run.wallMs);
  const digests = runs.map((run) => run.digest).filter((digest) => digest !== null);
  const identical = digests.length === runs.length && new Set(digests).size === 1;
  const last = runs[runs.length - 1];
  const failed = last.exitCode !== 0 || last.capture === null;
  const nondeterministic = probe.kind === "deterministic" && !identical && !failed;
  return {
    id: probe.id,
    title: probe.title,
    kind: probe.kind,
    reproducibility: probe.reproducibility,
    status: failed ? "failed" : nondeterministic ? "nondeterministic" : "ok",
    requiresBuild: probe.requiresBuild,
    inputs: probe.inputs ?? null,
    normalizations: probe.normalizations ?? null,
    command: probe.command,
    argv: last.argv,
    tolerance: probe.tolerance,
    model: null,
    capture: last.capture,
    digest: last.digest,
    repeat: {
      runs: runs.length,
      digests,
      identicalDigests: identical,
      wallMs,
      medianWallMs: roundTo(median(wallMs), 1),
      minWallMs: Math.min(...wallMs),
      maxWallMs: Math.max(...wallMs),
    },
    exitCode: last.exitCode,
    stderrTail: last.stderrTail,
    error: last.captureError,
  };
}

function recordAttestProbe(probe) {
  validateTolerance(probe.tolerance, `${probe.id}.tolerance`);
  const tmpDir = mkdtempSync(join(tmpdir(), `dirgha-run-bundle-${probe.id}-`));
  try {
    const ctx = createProbeContext({ repoRoot: REPO_ROOT, tmpDir });
    const capture = probe.extract(ctx);
    const artifact = attestDigest(ctx, probe);
    return {
      id: probe.id,
      title: probe.title,
      kind: probe.kind,
      reproducibility: probe.reproducibility,
      status: "attested",
      requiresBuild: probe.requiresBuild,
      inputs: probe.inputs ?? null,
      normalizations: probe.normalizations ?? null,
      command: probe.command,
      sourceCommand: probe.sourceCommand ?? null,
      argv: null,
      tolerance: probe.tolerance,
      model: capture.model ?? null,
      artifact,
      capture,
      digest: sha256Digest(capture),
      repeat: null,
      exitCode: null,
      stderrTail: null,
      error: null,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const selected = opts.probes.length === 0 ? [...PROBES] : opts.probes.map((id) => probeById(id));
  const outPath = resolve(process.cwd(), opts.out);
  const repo = repoInfo([outPath]);
  const build = buildInfo();
  const needsBuild = selected.filter((probe) => probe.requiresBuild);
  if (needsBuild.length > 0 && !build.distPresent) {
    throw new BundleError(
      `dist/ is missing and ${needsBuild.map((probe) => probe.id).join(", ")} import from it. Run \`npm run build\` first.`,
    );
  }
  if (needsBuild.length > 0 && build.stale) {
    throw new BundleError(
      `dist/ is older than src/ (dist ${build.distNewestMtime} < src ${build.srcNewestMtime}); rebuilding is required so the bundle measures ${repo.commitShort} rather than an earlier tree.`,
    );
  }

  const probes = [];
  for (const probe of selected) {
    process.stderr.write(`[run-bundle] ${probe.id} (${probe.reproducibility}) ... `);
    const record = probe.reproducibility === "attest" ? recordAttestProbe(probe) : recordReplayProbe(probe, opts.repetitions);
    probes.push(record);
    process.stderr.write(`${record.status}\n`);
  }

  const failures = probes.filter((probe) => probe.status === "failed" || probe.status === "nondeterministic");
  const models = probes.filter((probe) => probe.model !== null).map((probe) => ({
    probe: probe.id,
    id: probe.model.id,
    provider: probe.model.provider,
    endpoint: probe.model.endpoint,
    temperature: probe.model.temperature,
    seed: probe.model.seed ?? null,
    deterministic: false,
    rerun: false,
    artifact: probe.artifact?.path ?? null,
  }));

  const generatedAt = new Date().toISOString();
  const bundle = {
    schema: BUNDLE_SCHEMA,
    id: opts.id ?? `run-${generatedAt.slice(0, 10)}`,
    generatedAt,
    label: LABEL,
    purpose: PURPOSE,
    repo,
    runtime: runtimeInfo(),
    machine: machineInfo(),
    build,
    command: ["node", "bench/run-bundle.mjs", ...argv].join(" "),
    repetitions: opts.repetitions,
    verify: "node bench/verify-bundle.mjs <this file>",
    summary: {
      probes: probes.length,
      replay: probes.filter((probe) => probe.reproducibility === "replay").length,
      attested: probes.filter((probe) => probe.reproducibility === "attest").length,
      deterministicProbes: probes.filter((probe) => probe.kind === "deterministic").length,
      timingProbes: probes.filter((probe) => probe.kind === "timing").length,
      modelProbes: models.length,
      failures: failures.map((probe) => ({ id: probe.id, status: probe.status, error: probe.error ?? null })),
    },
    models,
    caveats: [...CAVEATS],
    probes,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  const text = `${JSON.stringify(bundle, null, 2)}\n`;
  writeFileSync(outPath, text, "utf8");

  if (opts.json) {
    process.stdout.write(text);
  } else {
    const lines = [
      `bundle   ${relative(REPO_ROOT, outPath) || outPath}`,
      `id       ${bundle.id}  (${bundle.generatedAt})`,
      `commit   ${repo.commitShort}${repo.dirtyFiles > 0 ? ` + ${repo.dirtyFiles} dirty file(s)` : ""} on ${repo.branch}`,
      `runtime  node ${bundle.runtime.node}, npm ${bundle.runtime.npm ?? "?"}, ${bundle.runtime.platform} ${bundle.runtime.arch}`,
      `machine  ${bundle.machine.shape}, load ${bundle.machine.loadavg.one}`,
      `build    dist ${bundle.build.distPresent ? "present" : "MISSING"}${bundle.build.stale ? " (STALE)" : ""}`,
      "",
    ];
    for (const probe of probes) {
      const timing = probe.repeat
        ? `median ${probe.repeat.medianWallMs} ms over ${probe.repeat.runs} run(s), digests ${probe.repeat.identicalDigests ? "identical" : "DIFFER"}`
        : "attested from a committed artifact";
      lines.push(`${probe.status.toUpperCase().padEnd(15)} ${probe.id.padEnd(22)} ${describeTolerance(probe.tolerance).padEnd(34)} ${timing}`);
    }
    lines.push("");
    if (models.length > 0) {
      lines.push(`models   ${models.map((model) => `${model.id} (${model.provider}, temp ${model.temperature}, not re-run)`).join("; ")}`);
    }
    if (failures.length > 0) {
      for (const failure of failures) {
        lines.push(`FAIL     ${failure.id}: ${failure.status}${failure.error ? ` - ${failure.error}` : ""}${failure.stderrTail ? ` - ${failure.stderrTail}` : ""}`);
      }
    }
    lines.push(`verify   ${bundle.verify}`);
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  return failures.length === 0 ? 0 : 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (error instanceof BundleError) {
    process.stderr.write(`run-bundle: ${error.message}\n`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}
