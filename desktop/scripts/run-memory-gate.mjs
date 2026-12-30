#!/usr/bin/env node
/**
 * Launch Dirgha Desktop on a headless Linux host and run the memory ratchet
 * (desktop/scripts/check-memory-budget.mjs) against the live process tree.
 *
 * Why this exists: the ratchet only has something to measure when the desktop
 * is already running. On a hosted runner nothing is running, so this script
 * builds the launch the native smoke uses - the release binary under
 * `xvfb-run` with the deterministic stdio stub as the app-server sidecar
 * (`e2e/nativeHarness.ts --stub`, selected through DIRGHA_APP_SERVER_PATH) -
 * waits until the window and the sidecar are up and settled, and then hands
 * over to the ratchet so the gate compares a real measurement instead of
 * skipping.
 *
 * What the measurement covers, precisely: the ratchet counts
 * `dirgha-desktop`, `WebKitWebProcess` and `WebKitNetworkProcess`. The stub
 * sidecar is a Node process (`nativeHarness.ts --stub`), which that
 * classification does not match, so it is NOT in the total - a Python-sidecar
 * session measured with the same script reports roughly 60-90 MB more. The
 * hosted number is therefore a floor laid on top of the recorded baseline,
 * never a line-for-line replay of it; desktop/evidence/perf/README.md says so.
 * The sidecar is still required to be running before measuring, so a launch
 * whose sidecar never came up cannot pass as a cheap idle session.
 *
 * Usage:
 *   node scripts/run-memory-gate.mjs [--state idle|active] [--binary <path>]
 *     [--timeout-seconds 180] [--settle-seconds 10] [--out <file>] [--json]
 *     [--self-test] [--help]
 *
 * Exit codes: 0 gate passed (or warned / self-test passed), 1 gate failed,
 * 2 usage error or the desktop never became measurable (a launch that does
 * not come up proves nothing and is never a pass).
 *
 * Node standard library only. No dependencies.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { hostname, platform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const DESKTOP_ROOT = resolve(SCRIPT_DIR, "..");
export const HARNESS_PATH = join(DESKTOP_ROOT, "e2e", "nativeHarness.ts");
export const MEASURE_SCRIPT = join(SCRIPT_DIR, "measure-memory.mjs");
export const CHECK_SCRIPT = join(SCRIPT_DIR, "check-memory-budget.mjs");
export const RESULTS_ROOT = join(DESKTOP_ROOT, "test-results", "memory");
export const LAUNCH_REPORT_SCHEMA = "dirgha.desktop.memory-gate-launch/v1";
export const DEFAULT_TIMEOUT_SECONDS = 180;
export const DEFAULT_SETTLE_SECONDS = 10;
export const REQUIRED_ROLES = ["desktop", "webkit-web"];

const HELP = `Launch Dirgha Desktop headless and run the memory ratchet.

Usage: node scripts/run-memory-gate.mjs [options]

Options:
  --state <idle|active>     budget state to check (default: idle)
  --binary <path>           desktop binary (default src-tauri/target/release/dirgha-desktop)
  --timeout-seconds <n>     how long to wait for the window and sidecar (default ${DEFAULT_TIMEOUT_SECONDS})
  --settle-seconds <n>      quiet time after the window appears before measuring (default ${DEFAULT_SETTLE_SECONDS})
  --out <file>              launch report path (default test-results/memory/launch-report.json)
  --json                    print the launch report to stdout as JSON
  --self-test               validate args, stub wrapper, readiness and sampling without a display
  -h, --help                this message

The ratchet runs as:
  node scripts/check-memory-budget.mjs check --state <state> --json --require-measurement --out memory-report.json

Exit codes: 0 pass / warn, 1 regression, 2 usage or the desktop never became measurable.`;

export class GateUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "GateUsageError";
  }
}

// ── arguments ──────────────────────────────────────────────────────────────

const VALUE_FLAGS = new Set(["state", "binary", "timeout-seconds", "settle-seconds", "out"]);
const BOOLEAN_FLAGS = new Set(["json", "self-test", "help"]);

function positiveInteger(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new GateUsageError(`${flag} expects a positive integer, got "${value}"`);
  }
  return n;
}

export function parseGateArgs(argv = []) {
  const opts = {
    state: "idle",
    binary: null,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    settleSeconds: DEFAULT_SETTLE_SECONDS,
    out: null,
    json: false,
    selfTest: false,
    help: false,
    // The gate never accepts a skip: a launch that measured nothing proves nothing.
    requireMeasurement: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new GateUsageError(`unexpected argument "${arg}"`);
    const name = arg.slice(2);
    if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new GateUsageError(`--${name} requires a value`);
      }
      i += 1;
      if (name === "state") {
        if (value !== "idle" && value !== "active") {
          throw new GateUsageError(`--state must be idle or active, got "${value}"`);
        }
        opts.state = value;
      } else if (name === "binary") {
        opts.binary = value;
      } else if (name === "out") {
        opts.out = value;
      } else if (name === "timeout-seconds") {
        opts.timeoutSeconds = positiveInteger(value, "--timeout-seconds");
      } else {
        opts.settleSeconds = positiveInteger(value, "--settle-seconds");
      }
    } else if (BOOLEAN_FLAGS.has(name)) {
      if (name === "json") opts.json = true;
      else if (name === "self-test") opts.selfTest = true;
      else opts.help = true;
    } else {
      throw new GateUsageError(`unknown option ${arg}`);
    }
  }
  return opts;
}

// ── launch plan ────────────────────────────────────────────────────────────

export function defaultBinary(plat = platform()) {
  return join(
    DESKTOP_ROOT,
    "src-tauri",
    "target",
    "release",
    plat === "win32" ? "dirgha-desktop.exe" : "dirgha-desktop",
  );
}

export function resolveBinary(explicit, plat = platform()) {
  const binary = explicit ? resolve(explicit) : defaultBinary(plat);
  if (!existsSync(binary)) {
    throw new GateUsageError(
      `desktop binary is missing: ${binary} - build it first ` +
        "(cd desktop && npm run build:web && node scripts/prepare-sidecar.mjs && npm run tauri -- build --no-bundle)",
    );
  }
  return binary;
}

/** The stdio stub the native smoke uses, wrapped so the app can exec it directly. */
export function stubWrapperSource({ nodePath, harnessPath, plat = platform() }) {
  if (plat === "win32") {
    return `@echo off\r\n"${nodePath}" --experimental-strip-types "${harnessPath}" --stub\r\n`;
  }
  const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
  return `#!/bin/sh\nexec ${quote(nodePath)} --experimental-strip-types ${quote(harnessPath)} --stub\n`;
}

export function writeStubWrapper(target, { nodePath = process.execPath, harnessPath = HARNESS_PATH } = {}) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, stubWrapperSource({ nodePath, harnessPath }));
  if (platform() !== "win32") chmodSync(target, 0o755);
  return target;
}

/**
 * Environment for the launch: an isolated HOME/workspace plus the app-server
 * sidecar contract run-native-e2e.mjs uses. Software rendering keeps xvfb
 * honest (there is no GPU in the job) and matches the native smoke.
 */
export function buildLaunchEnv(paths, base = process.env) {
  return {
    ...base,
    HOME: paths.home,
    XDG_CONFIG_HOME: join(paths.home, ".config"),
    XDG_DATA_HOME: join(paths.home, ".local", "share"),
    XDG_CACHE_HOME: join(paths.home, ".cache"),
    DEEPCODE_HOME: paths.home,
    DEEPCODE_SESSIONS_DIR: join(paths.home, "sessions"),
    DIRGHA_DATABASE_PATH: join(paths.runDir, "state.sqlite3"),
    DIRGHA_APP_SERVER_PATH: paths.wrapper,
    DIRGHA_NATIVE_STUB_WORKSPACE: paths.workspace,
    DIRGHA_NATIVE_STUB_ARTIFACT_DIR: paths.artifactDir,
    DIRGHA_NATIVE_STUB_STATE: paths.statePath,
    DIRGHA_NATIVE_STUB_REQUEST_LOG: paths.requestLog,
    DIRGHA_ARTIFACT_DIR: paths.artifactDir,
    LIBGL_ALWAYS_SOFTWARE: "1",
    WEBKIT_DISABLE_DMABUF_RENDERER: "1",
    NO_AT_BRIDGE: "1",
  };
}

export function preparePaths(runDir) {
  const paths = {
    runDir,
    home: join(runDir, "home"),
    workspace: join(runDir, "workspace"),
    artifactDir: join(runDir, "evidence"),
    statePath: join(runDir, "stub-state.json"),
    requestLog: join(runDir, "stub-requests.jsonl"),
    wrapper: join(runDir, "bin", platWrapperName()),
    appLog: join(runDir, "desktop.log"),
    report: join(runDir, "memory-report.json"),
    launchReport: join(runDir, "launch-report.json"),
    samples: join(runDir, "memory-samples.jsonl"),
  };
  for (const directory of [paths.home, paths.workspace, paths.artifactDir, join(paths.home, ".config")]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(join(paths.workspace, "README.md"), "Isolated workspace for the desktop memory gate.\n");
  return paths;
}

function platWrapperName(plat = platform()) {
  return plat === "win32" ? "native-stub.cmd" : "native-stub";
}

// ── measurement reading ────────────────────────────────────────────────────

export function measureOnce({ pids } = {}) {
  const args = [MEASURE_SCRIPT, "--json"];
  if (pids?.length) args.push("--pids", pids.join(","));
  const res = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
  if (res.error) throw new Error(`could not run ${MEASURE_SCRIPT}: ${res.error.message}`);
  try {
    return JSON.parse(res.stdout);
  } catch {
    const detail = (res.stderr || "").trim() || (res.stdout || "").trim().slice(0, 200);
    throw new Error(`measure-memory produced no JSON (exit ${res.status})${detail ? `: ${detail}` : ""}`);
  }
}

export function rolesOf(report) {
  const processes = Array.isArray(report?.processes) ? report.processes : [];
  const roles = new Set();
  for (const proc of processes) {
    if (typeof proc?.role === "string") roles.add(proc.role);
  }
  return { roles, processCount: processes.length };
}

/** Unit of readiness: the window is painted and the sidecar that fed it is up. */
export function evaluateReadiness(report, { sidecarRunning = false } = {}) {
  const { roles, processCount } = rolesOf(report);
  const missing = REQUIRED_ROLES.filter((role) => !roles.has(role));
  if (missing.length > 0) {
    return {
      ready: false,
      processCount,
      roles: [...roles].sort(),
      reason: `waiting for ${missing.join(", ")} (saw ${processCount} matching process(es))`,
    };
  }
  if (!sidecarRunning) {
    return {
      ready: false,
      processCount,
      roles: [...roles].sort(),
      reason: "window is up but the stub app-server sidecar is not running",
    };
  }
  return { ready: true, processCount, roles: [...roles].sort(), reason: null };
}

/** True when the stub sidecar (nativeHarness.ts --stub) is alive. Linux only. */
export function sidecarRunning(plat = platform()) {
  if (plat === "linux") {
    let entries;
    try {
      entries = readdirSync("/proc");
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
        if (argv.some((arg) => basename(arg) === "nativeHarness.ts")) return true;
      } catch {
        continue;
      }
    }
    return false;
  }
  if (plat === "win32") {
    const res = spawnSync("tasklist", ["/FI", "IMAGENAME eq node.exe", "/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return res.status === 0 && /\bnode\.exe\b/i.test(res.stdout ?? "");
  }
  return false;
}

// ── sampling ───────────────────────────────────────────────────────────────

export function sampleSummary(report) {
  const totals = report?.totals ?? {};
  const processes = Array.isArray(report?.processes) ? report.processes : [];
  const effectiveMb = Number.isFinite(totals.effectiveMb) ? totals.effectiveMb : null;
  return {
    timestamp: new Date().toISOString(),
    processCount: Array.isArray(processes) ? processes.length : 0,
    effectiveMb,
    rssMb: Number.isFinite(totals.rssMb) ? totals.rssMb : null,
    basis: typeof totals.effectiveBasis === "string" ? totals.effectiveBasis : null,
    roles: processes.reduce((acc, proc) => {
      const role = typeof proc?.role === "string" ? proc.role : "other";
      acc[role] = Math.round(((acc[role] ?? 0) + (proc?.effectiveMb ?? 0)) * 10) / 10;
      return acc;
    }, {}),
  };
}

export function medianMb(samples) {
  const values = (Array.isArray(samples) ? samples : [])
    .map((sample) => sample?.effectiveMb)
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

// ── launch ─────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export function launchCommand(binary, env = process.env, plat = platform()) {
  const headless = plat === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
  const forced = env.DIRGHA_MEMORY_FORCE_XVFB === "1";
  if (plat === "linux" && (headless || forced)) {
    return { command: "xvfb-run", args: ["-a", binary], xvfb: true };
  }
  return { command: binary, args: [], xvfb: false };
}

function stopTree(child) {
  if (!child?.pid) return;
  try {
    if (platform() === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    } else {
      process.kill(-child.pid, "SIGTERM");
    }
  } catch {
    // already gone
  }
}

async function runGate(opts) {
  const startedAt = new Date().toISOString();
  const binary = resolveBinary(opts.binary);
  mkdirSync(RESULTS_ROOT, { recursive: true });
  const runDir = join(RESULTS_ROOT, `run-${startedAt.replaceAll(/[:.]/g, "-")}`);
  const paths = preparePaths(runDir);
  const wrapper = writeStubWrapper(paths.wrapper);
  const env = buildLaunchEnv(paths);
  const launch = launchCommand(binary, env);

  const logFd = openSync(paths.appLog, "w");
  const child = spawn(launch.command, launch.args, {
    cwd: DESKTOP_ROOT,
    env,
    stdio: ["ignore", logFd, logFd],
    detached: platform() !== "win32",
  });
  closeSync(logFd);
  let spawnError = null;
  child.on("error", (error) => {
    spawnError = error;
  });

  const samples = [];
  let exitCode = 2;
  let readiness = { ready: false, reason: "not started" };
  let checkReport = null;
  let checkOutput = "";
  let readyAt = null;

  const record = (report) => {
    const sample = sampleSummary(report);
    samples.push(sample);
    writeFileSync(paths.samples, `${samples.map((s) => JSON.stringify(s)).join("\n")}\n`);
    console.log(
      `[memory-gate] sample ${samples.length}: ${sample.processCount} process(es), ` +
        `${sample.effectiveMb ?? "-"} MB (${sample.basis ?? "n/a"}) roles=${JSON.stringify(sample.roles)}`,
    );
    return sample;
  };

  try {
    const pollMs = 2_000;
    const deadline = Date.now() + opts.timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      if (spawnError) {
        throw new Error(`could not launch the desktop (${spawnError.message}); see ${paths.appLog}`);
      }
      if (child.exitCode != null) {
        throw new Error(
          `desktop exited before the window was measurable (exit ${child.exitCode}); see ${paths.appLog}`,
        );
      }
      const report = measureOnce();
      record(report);
      readiness = evaluateReadiness(report, { sidecarRunning: sidecarRunning() });
      if (readiness.ready) break;
    }
    if (!readiness.ready) {
      throw new Error(
        `desktop did not become measurable within ${opts.timeoutSeconds}s (${readiness.reason}); ` +
          `see ${paths.appLog}`,
      );
    }
    readyAt = new Date().toISOString();
    console.log(`[memory-gate] window and sidecar up (${readiness.processCount} processes); settling ${opts.settleSeconds}s`);

    await sleep(opts.settleSeconds * 1000);

    // Measure only once the tree is quiet: retry while the process count moves.
    let previous = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const report = measureOnce();
      const sample = record(report);
      if (previous != null && previous.processCount === sample.processCount) break;
      previous = sample;
      await sleep(2_000);
    }

    const checkArgs = [CHECK_SCRIPT, "check", "--state", opts.state, "--json", "--out", paths.report];
    if (opts.requireMeasurement) checkArgs.push("--require-measurement");
    const res = spawnSync(process.execPath, checkArgs, { encoding: "utf8", cwd: DESKTOP_ROOT, timeout: 180_000 });
    checkOutput = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
    if (checkOutput) console.log(`[memory-gate] ${checkOutput.replaceAll("\n", "\n[memory-gate] ")}`);
    exitCode = res.status ?? 1;
    if (existsSync(paths.report)) {
      try {
        checkReport = JSON.parse(readFileSync(paths.report, "utf8"));
      } catch {
        checkReport = null;
      }
    }
  } catch (error) {
    readiness = { ...readiness, ready: false, reason: error instanceof Error ? error.message : String(error) };
    console.error(`[memory-gate] ${readiness.reason}`);
    exitCode = 2;
  } finally {
    stopTree(child);
    await sleep(1_000);
  }

  const report = {
    schema: LAUNCH_REPORT_SCHEMA,
    state: opts.state,
    platform: platform(),
    hostname: hostname(),
    startedAt,
    readyAt,
    completedAt: new Date().toISOString(),
    binary,
    launch: { command: launch.command, xvfb: launch.xvfb },
    settlingSeconds: opts.settleSeconds,
    readiness,
    samples,
    medianMb: medianMb(samples),
    check: checkReport
      ? {
          status: checkReport.status,
          measured_mb: checkReport.measured_mb,
          ceiling_mb: checkReport.ceiling_mb,
          delta_mb: checkReport.delta_mb,
          delta_pct: checkReport.delta_pct,
          process_count: checkReport.process_count,
          target_met: checkReport.target_met ?? null,
          exit_code: checkReport.exitCode ?? exitCode,
        }
      : null,
    checkOutput,
    exitCode,
    sidecar: {
      kind: "stdio-stub",
      path: wrapper,
      measured: false,
      note: "The stub app-server is a Node process; measure-memory.mjs does not classify it, so it is not in the total.",
    },
    limitations: [
      "The app-server is the deterministic stdio stub, not the Python sidecar.",
      "xvfb software rendering is not the same renderer path as a GPU-backed desktop session.",
      "A hosted-runner number is comparable to the recorded baseline as a floor, not as an identical host.",
    ],
  };
  writeFileSync(paths.launchReport, `${JSON.stringify(report, null, 2)}\n`);
  if (opts.out) {
    mkdirSync(dirname(resolve(opts.out)), { recursive: true });
    writeFileSync(resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`);
  }
  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  console.log(`[memory-gate] ${exitCode === 0 ? "PASS" : "NOT PASS"} (exit ${exitCode}) - ${paths.launchReport}`);
  return exitCode;
}

// ── self-test ──────────────────────────────────────────────────────────────

export function runSelfTest() {
  const checks = [];
  const check = (name, fn) => {
    try {
      fn();
      checks.push({ name, ok: true });
    } catch (error) {
      checks.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  check("defaults", () => {
    const opts = parseGateArgs([]);
    assert(opts.state === "idle", "state defaults to idle");
    assert(opts.timeoutSeconds === DEFAULT_TIMEOUT_SECONDS, "timeout default");
    assert(opts.settleSeconds === DEFAULT_SETTLE_SECONDS, "settle default");
    assert(opts.requireMeasurement === true, "the gate always requires a measurement");
  });

  check("parses values", () => {
    const opts = parseGateArgs([
      "--state",
      "active",
      "--binary",
      "/tmp/dirgha-desktop",
      "--timeout-seconds",
      "45",
      "--settle-seconds",
      "3",
      "--out",
      "report.json",
      "--json",
    ]);
    assert(opts.state === "active", "state");
    assert(opts.binary === "/tmp/dirgha-desktop", "binary");
    assert(opts.timeoutSeconds === 45 && opts.settleSeconds === 3, "timeouts");
    assert(opts.json && opts.out === "report.json", "output flags");
  });

  check("rejects bad input", () => {
    for (const argv of [["--state", "sleeping"], ["--timeout-seconds", "0"], ["--nope"], ["--binary"]]) {
      let threw = false;
      try {
        parseGateArgs(argv);
      } catch {
        threw = true;
      }
      assert(threw, `expected a usage error for ${argv.join(" ")}`);
    }
  });

  check("stub wrapper runs the harness stub", () => {
    const sh = stubWrapperSource({ nodePath: "/usr/bin/node", harnessPath: "/repo/desktop/e2e/nativeHarness.ts", plat: "linux" });
    assert(sh.startsWith("#!/bin/sh\n"), "shell header");
    assert(sh.includes("--experimental-strip-types"), "type stripping");
    assert(sh.includes("nativeHarness.ts"), "harness path");
    assert(sh.trimEnd().endsWith("--stub"), "stub mode");
    const cmd = stubWrapperSource({ nodePath: "C:\\node.exe", harnessPath: "C:\\repo\\nativeHarness.ts", plat: "win32" });
    assert(cmd.startsWith("@echo off"), "cmd header");
  });

  check("writes an executable wrapper", () => {
    const dir = join(RESULTS_ROOT, "self-test");
    const target = writeStubWrapper(join(dir, platWrapperName()), { nodePath: process.execPath });
    assert(existsSync(target), "wrapper exists");
    if (platform() !== "win32") {
      const mode = readFileSync(target, "utf8");
      assert(mode.includes("--stub"), "wrapper content");
    }
  });

  check("launch env carries the sidecar contract", () => {
    const paths = preparePaths(join(RESULTS_ROOT, "self-test"));
    const env = buildLaunchEnv(paths, { KEEP: "1", HOME: "/root" });
    assert(env.KEEP === "1", "base env is preserved");
    assert(env.HOME === paths.home, "HOME is isolated");
    assert(env.DIRGHA_APP_SERVER_PATH === paths.wrapper, "sidecar path");
    for (const key of ["DEEPCODE_HOME", "DIRGHA_NATIVE_STUB_STATE", "DIRGHA_NATIVE_STUB_REQUEST_LOG", "DIRGHA_DATABASE_PATH"]) {
      assert(typeof env[key] === "string" && env[key].length > 0, `${key} is set`);
    }
    assert(env.LIBGL_ALWAYS_SOFTWARE === "1", "software rendering");
  });

  check("readiness needs the window and the sidecar", () => {
    const onlyDesktop = { processes: [{ role: "desktop", effectiveMb: 140 }] };
    assert(!evaluateReadiness(onlyDesktop, { sidecarRunning: true }).ready, "desktop alone is not ready");
    const window = { processes: [{ role: "desktop" }, { role: "webkit-web" }] };
    assert(!evaluateReadiness(window, { sidecarRunning: false }).ready, "no sidecar is not ready");
    const ready = evaluateReadiness(window, { sidecarRunning: true });
    assert(ready.ready && ready.reason === null, "window + sidecar is ready");
  });

  check("samples summarise per-role memory", () => {
    const sample = sampleSummary({
      total: null,
      processes: [
        { role: "desktop", effectiveMb: 140.2 },
        { role: "webkit-web", effectiveMb: 180.4 },
        { role: "webkit-web", effectiveMb: 10.4 },
      ],
      totals: { effectiveMb: 331, rssMb: 400, effectiveBasis: "pss" },
    });
    assert(sample.processCount === 3, "process count");
    assert(sample.effectiveMb === 331, "total");
    assert(sample.roles.desktop === 140.2, "per-role sum");
    assert(sample.roles["webkit-web"] === 190.8, "per-role sum adds duplicate roles");
    assert(medianMb([{ effectiveMb: 410 }, { effectiveMb: 400 }, { effectiveMb: 420 }]) === 410, "median");
    assert(medianMb([{ effectiveMb: 410 }, { effectiveMb: 420 }]) === 415, "median of two");
    assert(medianMb([]) === null, "no samples");
  });

  check("refuses to run without a binary", () => {
    let threw = false;
    try {
      resolveBinary(join(RESULTS_ROOT, "self-test", "does-not-exist"));
    } catch (error) {
      threw = error instanceof GateUsageError;
    }
    assert(threw, "missing binary is a usage error");
  });

  const failed = checks.filter((c) => !c.ok);
  for (const entry of checks) {
    console.log(`[memory-gate] self-test ${entry.ok ? "ok" : "FAIL"} ${entry.name}${entry.ok ? "" : `: ${entry.error}`}`);
  }
  if (failed.length > 0) {
    console.error(`[memory-gate] self-test failed: ${failed.length} of ${checks.length}`);
    return 1;
  }
  console.log(`[memory-gate] self-test passed (${checks.length} checks, no display needed)`);
  return 0;
}

// ── entrypoint ─────────────────────────────────────────────────────────────

async function main(argv = process.argv.slice(2)) {
  const opts = parseGateArgs(argv);
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (opts.selfTest) return runSelfTest();
  return runGate({ ...opts, requireMeasurement: true });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`memory-gate: ${error instanceof Error ? error.message : String(error)}\n`);
      if (error instanceof GateUsageError) process.stderr.write("Run with --help for usage.\n");
      process.exitCode = error instanceof GateUsageError ? 2 : 1;
    });
}
