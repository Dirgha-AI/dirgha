#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Verifier for a bench run bundle (gap G-09, reproducibility half).
 *
 * Takes a committed bundle from `bench/run-bundle.mjs` and checks it:
 *
 *   replay probes  - re-run the recorded command with a fresh scratch directory,
 *                    re-extract the capture and compare it against the bundle
 *                    under the probe's declared tolerance. A mismatch prints
 *                    every differing field with its delta and exits 1.
 *   attest probes  - re-read the committed source artifact, check its SHA-256
 *                    against the bundle and re-derive the capture. This proves
 *                    the transcription, NOT the model run, and the report says
 *                    so in as many words.
 *
 * It also re-checks the bundle's own integrity: every probe's `digest` must be
 * the digest of its `capture` (so a hand-edited number cannot pass), the probe
 * definition must still match the one in `bench/bundle-probes.mjs` (so the
 * verifier is not silently checking something else), and the schema must be the
 * one this build understands. All of that fails closed.
 *
 * Honesty rules:
 *   - A tolerance is never defaulted. A probe without a valid declared tolerance
 *     fails instead of being compared loosely or exactly by accident.
 *   - Wall-clock times are reported, never compared: a slower host must not look
 *     like a broken bundle.
 *   - `attested` is never counted as `verified`. The summary states how many
 *     numbers were reproduced here and how many were only re-read.
 *
 * Usage:
 *   node bench/verify-bundle.mjs <bundle.json> [options]
 *
 * Options:
 *   --observe <file>    Compare against a saved observation instead of re-running
 *                       (offline replay of a run done elsewhere).
 *   --probe <id>        Verify only this probe (repeatable, or comma-separated).
 *   --strict            Also require HEAD to be the commit the bundle recorded.
 *   --json              Print the machine-readable report to stdout.
 *   -h, --help          Show this help.
 *
 * Exit codes: 0 every selected probe passed, 1 any mismatch or unverifiable
 * probe, 2 usage error or unreadable bundle.
 *
 * Zero third-party dependencies; Node stdlib only.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import {
  BUNDLE_SCHEMA,
  BundleError,
  OBSERVATION_SCHEMA,
  REPORT_SCHEMA,
  compareCapture,
  describeTolerance,
  formatFailure,
  sha256Digest,
  validateTolerance,
} from "./bundle-core.mjs";
import { createProbeContext, probeById } from "./bundle-probes.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

const USAGE = `Usage:
  node bench/verify-bundle.mjs <bundle.json> [options]

Options:
  --observe <file>    Compare against a saved observation instead of re-running
                      (schema ${OBSERVATION_SCHEMA}).
  --probe <id>        Verify only this probe (repeatable, or comma-separated).
  --strict            Also require HEAD to be the commit the bundle recorded.
  --json              Print the machine-readable report to stdout.
  -h, --help          Show this help.

Exit codes: 0 every selected probe passed, 1 any mismatch or unverifiable
probe, 2 usage error or unreadable bundle.`;

function parseArgs(argv) {
  const opts = { bundle: null, observe: null, probes: [], strict: false, json: false, help: false };
  const next = (index, flag) => {
    const value = argv[index];
    if (value === undefined || value.startsWith("--")) throw new BundleError(`${flag} requires a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--observe") {
      opts.observe = next(index + 1, arg);
      index += 1;
    } else if (arg === "--probe") {
      opts.probes.push(...next(index + 1, arg).split(",").map((value) => value.trim()).filter(Boolean));
      index += 1;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg.startsWith("--")) {
      throw new BundleError(`unknown argument: ${arg}`);
    } else if (opts.bundle === null) {
      opts.bundle = arg;
    } else {
      throw new BundleError(`unexpected argument: ${arg}`);
    }
  }
  if (opts.help) return opts;
  if (opts.bundle === null) throw new BundleError("a bundle path is required");
  return opts;
}

function readJsonFile(path, what) {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new BundleError(`${what} not found: ${path}`);
  try {
    return JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    throw new BundleError(`${what} is not valid JSON: ${error.message}`);
  }
}

/**
 * Structural validation, failing closed. The point is that an incomplete bundle
 * cannot be "verified" by omission: no capture, no tolerance or no attestation
 * digest is an error, not a skipped probe.
 */
export function validateBundle(bundle) {
  const fail = (message) => {
    throw new BundleError(`invalid bundle: ${message}`);
  };
  if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) fail("not a JSON object");
  if (bundle.schema !== BUNDLE_SCHEMA) {
    fail(`schema ${JSON.stringify(bundle.schema ?? null)} is not ${BUNDLE_SCHEMA}`);
  }
  if (!Array.isArray(bundle.probes) || bundle.probes.length === 0) fail("probes must be a non-empty array");
  const seen = new Set();
  bundle.probes.forEach((probe, index) => {
    const at = `probes[${index}]`;
    if (probe === null || typeof probe !== "object" || Array.isArray(probe)) fail(`${at} is not an object`);
    if (typeof probe.id !== "string" || probe.id === "") fail(`${at}.id must be a non-empty string`);
    if (seen.has(probe.id)) fail(`${at}.id duplicates "${probe.id}"`);
    seen.add(probe.id);
    if (probe.reproducibility !== "replay" && probe.reproducibility !== "attest") {
      fail(`${probe.id}.reproducibility must be "replay" or "attest"`);
    }
    validateTolerance(probe.tolerance, `${probe.id}.tolerance`);
    if (probe.capture === undefined || probe.capture === null) fail(`${probe.id}.capture is missing`);
    if (typeof probe.digest !== "string" || !probe.digest.startsWith("sha256:")) {
      fail(`${probe.id}.digest must be a sha256: string`);
    }
    if (probe.reproducibility === "replay") {
      if (typeof probe.command !== "string" || probe.command === "") fail(`${probe.id}.command is missing`);
      if (!Array.isArray(probe.argv) || probe.argv.length === 0) fail(`${probe.id}.argv is missing`);
    } else {
      const artifact = probe.artifact;
      if (!artifact || typeof artifact.path !== "string" || typeof artifact.sha256 !== "string") {
        fail(`${probe.id}.artifact must carry a path and sha256`);
      }
      if (probe.model === undefined || probe.model === null) fail(`${probe.id}.model is missing for a model probe`);
      if (typeof probe.model.id !== "string" || probe.model.id === "") fail(`${probe.id}.model.id is empty`);
    }
  });
  return bundle;
}

function fileSha256(relativePath) {
  const absolute = join(REPO_ROOT, relativePath);
  if (!existsSync(absolute)) throw new BundleError(`artifact not found: ${relativePath}`);
  return `sha256:${createHash("sha256").update(readFileSync(absolute)).digest("hex")}`;
}

/** Re-run one replay probe in a fresh scratch directory. */
function observeReplay(probe) {
  const definition = probeById(probe.id);
  if (definition.command !== probe.command) {
    throw new BundleError(
      `${probe.id}: the bundle records "${probe.command}" but this checkout's probe definition runs "${definition.command}". Re-generate the bundle instead of verifying a definition that no longer exists.`,
    );
  }
  const tmpDir = mkdtempSync(join(tmpdir(), `dirgha-verify-${probe.id}-`));
  try {
    const argv = definition.argv(createProbeContext({ repoRoot: REPO_ROOT, tmpDir }));
    const started = performance.now();
    const result = spawnSync(process.execPath, argv, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const wallMs = Math.round((performance.now() - started) * 10) / 10;
    const exitCode = result.status ?? 1;
    if (exitCode !== 0) {
      const tail = (result.stderr ?? "").trim().split("\n").slice(-3).join(" | ");
      throw new BundleError(`${probe.id}: re-run exited ${exitCode}${tail ? ` - ${tail}` : ""}`);
    }
    const ctx = createProbeContext({
      repoRoot: REPO_ROOT,
      tmpDir,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode,
    });
    return { capture: definition.extract(ctx), wallMs };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Re-read one attested artifact: digest first, then the recorded numbers. */
function observeAttest(probe) {
  const definition = probeById(probe.id);
  const actual = fileSha256(probe.artifact.path);
  if (actual !== probe.artifact.sha256) {
    throw new BundleError(
      `${probe.id}: ${probe.artifact.path} no longer matches the bundle (recorded ${probe.artifact.sha256}, now ${actual}). The bundle describes a different artifact.`,
    );
  }
  const tmpDir = mkdtempSync(join(tmpdir(), `dirgha-verify-${probe.id}-`));
  try {
    return { capture: definition.extract(createProbeContext({ repoRoot: REPO_ROOT, tmpDir })), wallMs: 0 };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function headCommit() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : null;
}

function isAncestor(ancestor, descendant) {
  if (ancestor === null || descendant === null) return false;
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd: REPO_ROOT });
  return result.status === 0;
}

function uncommittedFiles() {
  const result = spawnSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" });
  if (result.status !== 0) return 0;
  return (result.stdout ?? "").split("\n").filter((line) => line.trim() !== "").length;
}

/**
 * Compare one bundle probe against an observation of the same probe.
 *
 * Pure apart from nothing: this is what the tests exercise directly, with
 * synthetic bundles and synthetic observations.
 */
export function verifyProbe(probe, observation) {
  const integrityError =
    sha256Digest(probe.capture) === probe.digest
      ? null
      : `bundle integrity: capture digest is ${sha256Digest(probe.capture)} but the bundle records ${probe.digest}`;
  const comparison = compareCapture(probe.capture, observation.capture, probe.tolerance, probe.id);
  const failures = comparison.failures.map(formatFailure);
  if (integrityError !== null) failures.unshift(integrityError);
  return {
    id: probe.id,
    kind: probe.kind,
    reproducibility: probe.reproducibility,
    tolerance: describeTolerance(probe.tolerance),
    status: failures.length === 0 ? (probe.reproducibility === "attest" ? "attested" : "verified") : "failed",
    probeVerified: failures.length === 0 && probe.reproducibility === "replay",
    checked: comparison.checked,
    failures,
    wallMs: observation.wallMs ?? null,
    model: probe.model ?? null,
  };
}

function loadObservations(path) {
  const payload = readJsonFile(path, "observation file");
  if (payload.schema !== OBSERVATION_SCHEMA) {
    throw new BundleError(`observation schema ${JSON.stringify(payload.schema ?? null)} is not ${OBSERVATION_SCHEMA}`);
  }
  if (payload.probes === null || typeof payload.probes !== "object") {
    throw new BundleError("observation file needs a probes object keyed by probe id");
  }
  return payload.probes;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const bundle = validateBundle(readJsonFile(opts.bundle, "bundle"));
  const observations = opts.observe === null ? null : loadObservations(opts.observe);
  const selected = bundle.probes.filter((probe) => opts.probes.length === 0 || opts.probes.includes(probe.id));
  if (selected.length === 0) throw new BundleError(`no probes matched ${opts.probes.join(", ")}`);

  const recordedCommit = bundle.repo?.commit ?? null;
  const head = headCommit();
  const commitMatches = recordedCommit !== null && head !== null && recordedCommit === head;
  const commitIsAncestor = !commitMatches && isAncestor(recordedCommit, head);
  const dirtyFiles = uncommittedFiles();
  const strictFailures = [];
  if (opts.strict) {
    if (recordedCommit === null) {
      strictFailures.push("--strict: the bundle records no commit");
    } else if (!commitMatches && !commitIsAncestor) {
      strictFailures.push(
        `--strict: the bundle describes ${recordedCommit.slice(0, 12)}, which is not an ancestor of HEAD ${String(head ?? "unknown").slice(0, 12)}; check out the recorded tree before verifying`,
      );
    }
    if (dirtyFiles > 0) {
      strictFailures.push(
        `--strict: ${dirtyFiles} uncommitted change(s) in the working tree, so a re-run is not the recorded tree`,
      );
    }
  }

  const results = [];
  for (const probe of selected) {
    let observation;
    try {
      if (observations !== null) {
        observation = observations[probe.id];
        if (!observation || observation.capture === undefined) {
          throw new BundleError(`${probe.id}: no observation recorded`);
        }
      } else if (probe.reproducibility === "attest") {
        observation = observeAttest(probe);
      } else {
        observation = observeReplay(probe);
      }
      results.push(verifyProbe(probe, observation));
    } catch (error) {
      results.push({
        id: probe.id,
        kind: probe.kind,
        reproducibility: probe.reproducibility,
        tolerance: describeTolerance(probe.tolerance),
        status: "failed",
        probeVerified: false,
        checked: 0,
        failures: [error instanceof BundleError ? error.message : `unexpected error: ${error.message}`],
        wallMs: null,
        model: probe.model ?? null,
      });
    }
  }

  const verified = results.filter((result) => result.status === "verified");
  const attested = results.filter((result) => result.status === "attested");
  const failed = results.filter((result) => result.status === "failed");
  const skipped = bundle.probes.filter((probe) => !selected.includes(probe));
  const ok = failed.length === 0 && strictFailures.length === 0;

  const report = {
    schema: REPORT_SCHEMA,
    bundle: { path: opts.bundle, id: bundle.id ?? null, schema: bundle.schema },
    commit: {
      recorded: recordedCommit,
      head,
      matches: commitMatches,
      ancestor: commitIsAncestor,
      dirtyFiles,
      strict: opts.strict,
    },
    probes: results,
    skipped: skipped.map((probe) => probe.id),
    summary: {
      selected: results.length,
      verified: verified.length,
      attested: attested.length,
      failed: failed.length,
      skipped: skipped.length,
    },
    ok,
    strictFailures,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = [
      `bundle   ${opts.bundle}`,
      `id       ${bundle.id ?? "(none)"}  commit ${String(recordedCommit ?? "?").slice(0, 12)}${commitMatches ? "" : ` (HEAD is ${String(head ?? "unknown").slice(0, 12)})`}`,
      opts.observe === null ? "mode     re-run here" : `mode     observation file ${opts.observe}`,
      "",
    ];
    for (const result of results) {
      const label = result.status === "verified" ? "PASS" : result.status === "attested" ? "ATTESTED" : "FAIL";
      const time = result.wallMs === null ? "" : `, ${result.wallMs} ms`;
      const detail =
        result.status === "attested"
          ? `artifact re-read, ${result.checked} field(s) re-derived, model NOT re-run`
          : `${result.checked} field(s) within ${result.tolerance}${time}`;
      lines.push(`${label.padEnd(9)} ${result.id.padEnd(22)} ${detail}`);
      for (const failure of result.failures) lines.push(`          ${failure}`);
    }
    if (skipped.length > 0) lines.push(`SKIPPED   ${skipped.map((probe) => probe.id).join(", ")}`);
    lines.push("");
    lines.push(
      `summary  ${verified.length} verified here, ${attested.length} attested only (model not re-run), ${failed.length} failed, ${skipped.length} skipped`,
    );
    if (!commitMatches) {
      lines.push(
        `note     HEAD is ${String(head ?? "unknown").slice(0, 12)}, the bundle describes ${String(recordedCommit ?? "?").slice(0, 12)}${commitIsAncestor ? " (an ancestor)" : ""}. The re-run above proves the numbers reproduce on this tree; it does not prove they came from the recorded one.`,
      );
    }
    for (const failure of strictFailures) lines.push(`FAIL     ${failure}`);
    if (attested.length > 0) {
      lines.push("note     attested probes were re-read from a committed artifact: that proves the transcription, not that the run would repeat.");
    }
    lines.push(ok ? "PASS: every selected probe reproduced within its declared tolerance" : "FAIL: the bundle did not reproduce");
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  return ok ? 0 : 1;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof BundleError) {
      process.stderr.write(`verify-bundle: ${error.message}\n`);
      process.exitCode = 2;
    } else {
      throw error;
    }
  }
}
