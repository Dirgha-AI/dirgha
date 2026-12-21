#!/usr/bin/env node
/**
 * Measure desktop App Server startup cost, honestly.
 *
 * Mirrors the launch resolution in `src-tauri/src/sidecar.rs` (debug build):
 *
 *   1. `DIRGHA_APP_SERVER_PATH` (deprecated legacy fallback: `DEEPCODE_APP_SERVER_PATH`)
 *   2. source virtualenv  `<repo>/.venv/Scripts/python.exe -m app_server`
 *   3. bundled/source App Server bundle
 *      `desktop/build/sidecar/dist/deepcode-app-server/deepcode-app-server[.exe]`
 *   4. development fallback: `python -m app_server` from the repo root, using
 *      `DIRGHA_SIDECAR_PYTHON` / `DIRGHA_SIDECAR_BOOTSTRAP_PYTHON` (or their
 *      `DEEPCODE_*` legacy names) when set, otherwise an interpreter on PATH.
 *      This is reported as a fallback, never as the real sidecar build.
 *
 * Each run spawns the process, sends the same JSON-RPC `initialize` request the
 * Rust bridge sends, and records:
 *
 *   - spawn -> first stdout byte
 *   - initialize round-trip (request written -> matching response line)
 *   - spawn -> initialize response ("ready")
 *   - peak RSS of the child, sampled through `tasklist` (win32) or `ps` (posix)
 *   - RSS at the ready moment
 *
 * Results are written as JSON plus a markdown table into
 * `desktop/evidence/sidecar-start/`.
 *
 * Node standard library only. No dependencies.
 *
 * Usage:
 *   node scripts/measure-sidecar-start.mjs [--dry-run] [--runs 5]
 *        [--timeout-ms 45000] [--python <path>] [--database <path>]
 *        [--shutdown-grace-ms 3000] [--out-dir <dir>]
 *
 * Exit codes: 0 when at least one run succeeded, 1 when every run failed,
 * 2 when no sidecar entry could be resolved.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopRoot, "..");
const defaultOutDir = join(desktopRoot, "evidence", "sidecar-start");

const PROTOCOL_VERSION = "1.0";
// Same budget the Rust bridge allows for the handshake (STARTUP_TIMEOUT).
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_RUNS = 5;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const RSS_SAMPLE_INTERVAL_MS = 100;
const NONCE = "sidecar-start-measure";

const HELP = `Measure App Server startup cost (spawn, first byte, initialize round-trip, RSS).

Options:
  --dry-run               Print the resolved plan and exit without spawning.
  --runs <n>              Number of spawns (default ${DEFAULT_RUNS}).
  --timeout-ms <ms>       Per-run initialize timeout (default ${DEFAULT_TIMEOUT_MS}).
  --shutdown-grace-ms <ms> Wait for graceful exit after shutdown (default ${DEFAULT_SHUTDOWN_GRACE_MS}).
  --python <path>         Interpreter for the development fallback.
  --database <path>       Sets DEEPCODE_DATABASE_PATH for the child (else inherited).
  --out-dir <dir>         Evidence directory (default desktop/evidence/sidecar-start).
  --help                  Show this help.

Documented environment:
  DIRGHA_APP_SERVER_PATH     Explicit App Server executable (legacy DEEPCODE_APP_SERVER_PATH).
  DEEPCODE_DATABASE_PATH     Database passed through as --database.
  DIRGHA_SIDECAR_PYTHON      Python for the dev fallback (legacy DEEPCODE_SIDECAR_PYTHON).
  DIRGHA_SIDECAR_BOOTSTRAP_PYTHON  Build/fallback Python (legacy DEEPCODE_SIDECAR_BOOTSTRAP_PYTHON).
`;

function parseArgs(argv) {
  const options = {
    dryRun: false,
    runs: DEFAULT_RUNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    shutdownGraceMs: DEFAULT_SHUTDOWN_GRACE_MS,
    python: undefined,
    database: undefined,
    outDir: defaultOutDir,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--runs":
        options.runs = parseInteger(next(), "--runs");
        break;
      case "--timeout-ms":
        options.timeoutMs = parseInteger(next(), "--timeout-ms");
        break;
      case "--shutdown-grace-ms":
        options.shutdownGraceMs = parseInteger(next(), "--shutdown-grace-ms");
        break;
      case "--python":
        options.python = next();
        break;
      case "--database":
        options.database = next();
        break;
      case "--out-dir":
        options.outDir = resolve(next());
        break;
      case "--help":
      case "-h":
        process.stdout.write(HELP);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.runs < 1) throw new Error("--runs must be at least 1");
  if (options.timeoutMs < 1) throw new Error("--timeout-ms must be positive");
  return options;
}

function parseInteger(value, flag) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) throw new Error(`${flag} expects an integer, got ${value}`);
  return parsed;
}

function firstEnv(...names) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return { name, value };
  }
  return undefined;
}

const PYTHON_VERSION_PROBE = "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')";

function probePython(command, prefixArgs = []) {
  const probe = spawnSync(command, [...prefixArgs, "-c", PYTHON_VERSION_PROBE], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (probe.error || probe.status !== 0) return undefined;
  const version = probe.stdout.trim();
  return version ? { command, prefixArgs, version } : undefined;
}

function findDevelopmentPython(explicit) {
  const candidates = [];
  if (explicit) candidates.push({ command: explicit, prefixArgs: [], label: "--python" });
  const sidecarPython = firstEnv("DIRGHA_SIDECAR_PYTHON", "DEEPCODE_SIDECAR_PYTHON");
  if (sidecarPython) {
    candidates.push({ command: sidecarPython.value, prefixArgs: [], label: sidecarPython.name });
  }
  const bootstrap = firstEnv(
    "DIRGHA_SIDECAR_BOOTSTRAP_PYTHON",
    "DEEPCODE_SIDECAR_BOOTSTRAP_PYTHON",
  );
  if (bootstrap) {
    candidates.push({ command: bootstrap.value, prefixArgs: [], label: bootstrap.name });
  }
  const venvPython = sourceVenvPython();
  if (venvPython) candidates.push({ command: venvPython, prefixArgs: [], label: "repo .venv" });
  candidates.push({ command: "python3.12", prefixArgs: [], label: "PATH" });
  candidates.push({ command: "python3", prefixArgs: [], label: "PATH" });
  candidates.push({ command: "python", prefixArgs: [], label: "PATH" });
  if (process.platform === "win32") {
    candidates.push({ command: "py", prefixArgs: ["-3.12"], label: "py launcher" });
  }
  for (const candidate of candidates) {
    // A path-like candidate that does not exist is a certainty, skip the probe.
    if (candidate.command.includes(sep) && !existsSync(candidate.command)) continue;
    const probed = probePython(candidate.command, candidate.prefixArgs);
    if (probed) return { ...probed, label: candidate.label };
  }
  // Last resort: let uv tell us where its Python 3.12 lives (uv may be on PATH).
  const uv = spawnSync("uv", ["python", "find", "3.12"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  if (!uv.error && uv.status === 0) {
    const found = uv.stdout.trim();
    if (found) {
      const probed = probePython(found);
      if (probed) return { ...probed, label: "uv python find 3.12" };
    }
  }
  return undefined;
}

function sourceVenvPython() {
  const candidate =
    process.platform === "win32"
      ? join(repoRoot, ".venv", "Scripts", "python.exe")
      : join(repoRoot, ".venv", "bin", "python");
  return existsSync(candidate) ? candidate : undefined;
}

function databaseArgs() {
  const database = process.env.DEEPCODE_DATABASE_PATH?.trim();
  return database ? ["--database", database] : [];
}

/**
 * Resolve what would be launched, in the same order as sidecar.rs, and say
 * honestly which entry was found.
 */
function resolveLaunch(options) {
  const appServerPackage = existsSync(join(repoRoot, "app_server", "__main__.py"));
  const sourceVenv = sourceVenvPython();
  const binaryName =
    process.platform === "win32" ? "deepcode-app-server.exe" : "deepcode-app-server";
  const sourceBundle = join(desktopRoot, "build", "sidecar", "dist", "deepcode-app-server", binaryName);
  const buildPresent = existsSync(sourceBundle);
  const facts = {
    appServerPackagePresent: appServerPackage,
    sourceVirtualenvPresent: Boolean(sourceVenv),
    sidecarBuildPresent: buildPresent,
    fallbackUsed: false,
    note: undefined,
  };

  const explicit = firstEnv("DIRGHA_APP_SERVER_PATH", "DEEPCODE_APP_SERVER_PATH");
  if (explicit) {
    const path = resolve(explicit.value);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new SkipError(
        `SIDECAR_NOT_FOUND: ${explicit.name} does not point to a file: ${path}`,
        facts,
      );
    }
    return {
      launch: {
        program: path,
        args: databaseArgs(),
        cwd: undefined,
        source: `${explicit.name} (explicit App Server executable)`,
      },
      facts,
    };
  }

  if (appServerPackage && sourceVenv) {
    return {
      launch: {
        program: sourceVenv,
        args: ["-m", "app_server", ...databaseArgs()],
        cwd: repoRoot,
        source: "source virtualenv (.venv python -m app_server)",
      },
      facts,
    };
  }

  if (buildPresent) {
    return {
      launch: {
        program: sourceBundle,
        args: databaseArgs(),
        cwd: undefined,
        source: "source App Server bundle",
      },
      facts,
    };
  }

  if (appServerPackage) {
    const python = findDevelopmentPython(options.python);
    if (!python) {
      throw new SkipError(
        "no Python interpreter found for the development fallback " +
          "(set DIRGHA_SIDECAR_PYTHON or pass --python)",
        facts,
      );
    }
    facts.fallbackUsed = true;
    const interpreterLabel =
      python.label === "--python" ? "explicit --python" : (python.label ?? "interpreter");
    facts.note =
      "sidecar build and source virtualenv are absent; measuring the source package with " +
      `${interpreterLabel} ${[python.command, ...python.prefixArgs].join(" ")} (Python ${python.version})`;
    return {
      launch: {
        program: python.command,
        args: [...python.prefixArgs, "-m", "app_server", ...databaseArgs()],
        cwd: repoRoot,
        source: `development fallback (${interpreterLabel}: python -m app_server)`,
        pythonVersion: python.version,
      },
      facts,
    };
  }

  throw new SkipError(
    "SIDECAR_NOT_FOUND: no bundled App Server, source virtualenv or app_server package found",
    facts,
  );
}

class SkipError extends Error {
  constructor(message, facts) {
    super(message);
    this.name = "SkipError";
    this.facts = facts;
  }
}

function initializeRequest() {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: NONCE, version: "0.1.0", surface: "desktop" },
    },
  };
}

function shutdownRequest() {
  return { jsonrpc: "2.0", id: 2, method: "shutdown", params: {} };
}

/** Sample the child RSS without blocking the event loop. Resolves KB or undefined. */
function sampleRssKb(pid) {
  return new Promise((resolveSample) => {
    const command =
      process.platform === "win32"
        ? ["tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]]
        : ["ps", ["-o", "rss=", "-p", String(pid)]];
    const sampler = spawn(command[0], command[1], { windowsHide: true });
    let output = "";
    sampler.stdout.on("data", (chunk) => {
      output += chunk;
    });
    sampler.on("error", () => resolveSample(undefined));
    sampler.on("close", () => resolveSample(parseRssKb(output, pid)));
  });
}

function parseRssKb(output, pid) {
  if (!output) return undefined;
  if (process.platform === "win32") {
    for (const line of output.split(/\r?\n/)) {
      const fields = line.match(/"([^"]*)"/g)?.map((field) => field.slice(1, -1));
      if (!fields || fields.length < 5 || fields[1] !== String(pid)) continue;
      const kilobytes = Number.parseInt(fields[4].replace(/[^\d]/g, ""), 10);
      if (Number.isFinite(kilobytes)) return kilobytes;
    }
    return undefined;
  }
  const kilobytes = Number.parseInt(output.trim(), 10);
  return Number.isFinite(kilobytes) ? kilobytes : undefined;
}

function nowMs() {
  return Number(process.hrtime.bigint() / 1_000n) / 1e6;
}

function runOnce(index, launch, options) {
  return new Promise((resolveRun) => {
    const started = nowMs();
    const child = spawn(launch.program, launch.args, {
      cwd: launch.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: process.env,
    });

    const result = {
      index,
      ok: false,
      spawnToFirstByteMs: undefined,
      initializeRoundTripMs: undefined,
      spawnToInitializeResponseMs: undefined,
      peakRssMb: undefined,
      rssAtReadyMb: undefined,
      serverInfo: undefined,
      exit: undefined,
      reason: undefined,
    };
    let peakRssKb;
    let finished = false;
    let responded = false;
    let requestSentAt;
    let stdoutBuffer = "";
    let stderrTail = "";
    const pendingTimers = new Set();

    const recordRss = (kilobytes) => {
      if (kilobytes === undefined) return;
      if (peakRssKb === undefined || kilobytes > peakRssKb) peakRssKb = kilobytes;
      if (responded && result.rssAtReadyMb === undefined) {
        result.rssAtReadyMb = round(kilobytes / 1024);
        result.peakRssMb = round(peakRssKb / 1024);
      }
    };
    const rssTimer = setInterval(() => {
      if (finished || child.exitCode !== null) return;
      void sampleRssKb(child.pid).then(recordRss);
    }, RSS_SAMPLE_INTERVAL_MS);
    pendingTimers.add(rssTimer);

    const clearTimers = () => {
      for (const timer of pendingTimers) clearInterval(timer);
      pendingTimers.clear();
    };

    const finish = (reason) => {
      if (finished) return;
      finished = true;
      clearTimers();
      if (reason) result.reason = reason;
      if (peakRssKb !== undefined) result.peakRssMb = round(peakRssKb / 1024);
      if (stderrTail.trim()) result.stderrTail = truncate(stderrTail.trim(), 4000);
      resolveRun(result);
    };

    const timeout = setTimeout(() => {
      result.reason = `initialize did not answer within ${options.timeoutMs} ms`;
      child.kill();
      finish(result.reason);
    }, options.timeoutMs);
    pendingTimers.add(timeout);

    child.on("error", (error) => {
      finish(`could not spawn ${launch.program}: ${error.message}`);
    });
    // A write racing the child's exit surfaces here; the run result already says why.
    child.stdin.on("error", () => {});

    child.stdout.on("data", (chunk) => {
      if (result.spawnToFirstByteMs === undefined) {
        result.spawnToFirstByteMs = round(nowMs() - started);
      }
      stdoutBuffer += chunk.toString("utf8");
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // Not a protocol message; the Rust bridge ignores these too.
        }
        if (!responded && message.id === 1 && message.method === undefined) {
          responded = true;
          result.spawnToInitializeResponseMs = round(nowMs() - started);
          result.initializeRoundTripMs = round(nowMs() - requestSentAt);
          result.ok = message.error === undefined;
          if (message.error !== undefined) {
            result.reason = `initialize failed: ${JSON.stringify(message.error).slice(0, 500)}`;
          }
          result.serverInfo = summarizeServerInfo(message.result);
          if (peakRssKb !== undefined) {
            result.rssAtReadyMb = round(peakRssKb / 1024);
            result.peakRssMb = round(peakRssKb / 1024);
          }
          clearTimeout(timeout);
          pendingTimers.delete(timeout);
          // Try a graceful shutdown, then reap.
          child.stdin.write(`${JSON.stringify(shutdownRequest())}\n`, () => {});
          const graceTimer = setTimeout(() => child.kill(), options.shutdownGraceMs);
          pendingTimers.add(graceTimer);
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrTail = truncate(stderrTail + chunk.toString("utf8"), 8000);
    });

    child.on("close", (code, signal) => {
      result.exit = { code, signal };
      if (!responded) {
        finish(
          `process exited before answering initialize (code ${code}, signal ${signal ?? "none"})`,
        );
        return;
      }
      finish(result.ok ? undefined : result.reason);
    });

    requestSentAt = nowMs();
    child.stdin.write(`${JSON.stringify(initializeRequest())}\n`, (error) => {
      if (error) finish(`could not write initialize: ${error.message}`);
    });
  });
}

function summarizeServerInfo(result) {
  if (!result || typeof result !== "object") return undefined;
  const summary = {};
  if (typeof result.serverInfo?.name === "string") summary.name = result.serverInfo.name;
  if (typeof result.serverInfo?.version === "string") summary.version = result.serverInfo.version;
  if (result.capabilities && typeof result.capabilities === "object") {
    summary.capabilities = Object.keys(result.capabilities).slice(0, 20);
  }
  return summary;
}

function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function round(value) {
  return Math.round(value * 10) / 10;
}

function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const sum = sorted.reduce((total, value) => total + value, 0);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  // p95 by linear interpolation between ordered samples (numpy's default),
  // so a 5-run sample does not collapse p95 into the max.
  const rank = (sorted.length - 1) * 0.95;
  const lower = Math.floor(rank);
  const upper = Math.min(sorted.length - 1, lower + 1);
  const p95 = sorted[lower] + (rank - lower) * (sorted[upper] - sorted[lower]);
  return {
    count: sorted.length,
    min: round(sorted[0]),
    median: round(median),
    p95: round(p95),
    max: round(sorted[sorted.length - 1]),
    mean: round(sum / sorted.length),
  };
}

function summarize(perRun) {
  const successful = perRun.filter((run) => run.ok);
  const metric = (key) =>
    statistics(successful.map((run) => run[key]).filter((value) => value !== undefined));
  return {
    spawnToFirstByteMs: metric("spawnToFirstByteMs"),
    initializeRoundTripMs: metric("initializeRoundTripMs"),
    spawnToInitializeResponseMs: metric("spawnToInitializeResponseMs"),
    peakRssMb: metric("peakRssMb"),
    rssAtReadyMb: metric("rssAtReadyMb"),
  };
}

function stamp(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function formatCell(value) {
  return value === null || value === undefined ? "n/a" : String(value);
}

function renderMarkdown(report) {
  const lines = [
    "# App Server startup measurement",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Platform: ${report.platform}`,
    `- Launch source: ${report.launch.source}`,
    `- Command: \`${report.launch.command}\``,
    `- Working directory: \`${report.launch.cwd ?? "(inherited)"}\``,
    `- Runs: ${report.runs.completed} ok / ${report.runs.failed} failed of ${report.runs.requested}`,
  ];
  if (report.sidecar.fallbackUsed) lines.push(`- Caveat: ${report.sidecar.note}`);
  lines.push(
    "",
    "## Summary (successful runs)",
    "",
    "| metric | median | p95 | max | min |",
    "| --- | ---: | ---: | ---: | ---: |",
  );
  const rows = [
    ["spawn → first byte (ms)", report.summary.spawnToFirstByteMs],
    ["initialize round-trip (ms)", report.summary.initializeRoundTripMs],
    ["spawn → initialize response (ms)", report.summary.spawnToInitializeResponseMs],
    ["peak RSS (MB)", report.summary.peakRssMb],
    ["RSS at ready (MB)", report.summary.rssAtReadyMb],
  ];
  for (const [label, stats] of rows) {
    lines.push(
      `| ${label} | ${formatCell(stats?.median)} | ${formatCell(stats?.p95)} | ${formatCell(stats?.max)} | ${formatCell(stats?.min)} |`,
    );
  }
  lines.push(
    "",
    "## Per run",
    "",
    "| run | first byte (ms) | init RTT (ms) | spawn → ready (ms) | peak RSS (MB) | exit | note |",
    "| ---: | ---: | ---: | ---: | ---: | --- | --- |",
  );
  for (const run of report.perRun) {
    const exit = run.exit ? `${run.exit.code ?? "-"}/${run.exit.signal ?? "-"}` : "killed";
    lines.push(
      `| ${run.index} | ${formatCell(run.spawnToFirstByteMs)} | ${formatCell(run.initializeRoundTripMs)} | ${formatCell(run.spawnToInitializeResponseMs)} | ${formatCell(run.peakRssMb)} | ${exit} | ${run.ok ? "" : (run.reason ?? "").replace(/\|/g, "\\|")} |`,
    );
  }
  lines.push(
    "",
    "> Peak RSS is sampled every " +
      `${RSS_SAMPLE_INTERVAL_MS} ms via ${process.platform === "win32" ? "tasklist" : "ps"}; ` +
      "it is a sampled lower bound of the true peak. Timings include Node's own scheduling. " +
      "p95 is linearly interpolated between ordered samples.",
    "",
  );
  return lines.join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.database) process.env.DEEPCODE_DATABASE_PATH = options.database;

  let resolved;
  try {
    resolved = resolveLaunch(options);
  } catch (error) {
    if (error instanceof SkipError) {
      const report = {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        platform: `${process.platform} ${process.arch}`,
        node: process.version,
        skipped: true,
        reason: error.message,
        sidecar: error.facts,
      };
      console.error(`[sidecar-start] SKIP: ${error.message}`);
      console.error(
        "[sidecar-start] The optional sidecar is not built here. Build it with " +
          "DIRGHA_BUILD_SIDECAR=true npm run sidecar:prepare (needs Python 3.12 and the " +
          "locked requirements), or set DEEPCODE_APP_SERVER_PATH.",
      );
      if (!options.dryRun) {
        mkdirSync(options.outDir, { recursive: true });
        const base = join(options.outDir, `sidecar-start-${stamp(new Date())}`);
        writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
        console.error(`[sidecar-start] wrote ${base}.json`);
      }
      process.exit(2);
    }
    throw error;
  }

  const { launch, facts } = resolved;
  const command = [launch.program, ...launch.args].join(" ");

  if (options.dryRun) {
    console.log("[sidecar-start] dry run — nothing is spawned");
    console.log(`  launch source : ${launch.source}`);
    console.log(`  command       : ${command}`);
    console.log(`  cwd           : ${launch.cwd ?? "(inherited)"}`);
    console.log(`  runs          : ${options.runs}`);
    console.log(`  timeout       : ${options.timeoutMs} ms per run`);
    console.log(`  shutdown grace: ${options.shutdownGraceMs} ms`);
    console.log(`  initialize    : ${JSON.stringify(initializeRequest())}`);
    console.log(`  evidence      : ${options.outDir}`);
    console.log(
      `  sidecar build : ${facts.sidecarBuildPresent ? "present" : "ABSENT"}` +
        `, source virtualenv: ${facts.sourceVirtualenvPresent ? "present" : "ABSENT"}` +
        `, app_server package: ${facts.appServerPackagePresent ? "present" : "ABSENT"}`,
    );
    if (facts.note) console.log(`  caveat        : ${facts.note}`);
    process.exit(0);
  }

  console.log(`[sidecar-start] launching (${launch.source}): ${command}`);
  const perRun = [];
  for (let index = 1; index <= options.runs; index += 1) {
    const result = await runOnce(index, launch, options);
    perRun.push(result);
    const status = result.ok ? "ok" : `FAILED: ${result.reason}`;
    console.log(
      `[sidecar-start] run ${index}/${options.runs}: ${status} ` +
        `(first byte ${formatCell(result.spawnToFirstByteMs)} ms, ` +
        `init RTT ${formatCell(result.initializeRoundTripMs)} ms, ` +
        `peak RSS ${formatCell(result.peakRssMb)} MB)`,
    );
  }

  const successful = perRun.filter((run) => run.ok).length;
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    platform: `${process.platform} ${process.arch}`,
    node: process.version,
    launch: {
      source: launch.source,
      command,
      program: launch.program,
      args: launch.args,
      cwd: launch.cwd ?? null,
    },
    sidecar: facts,
    initializeRequest: initializeRequest(),
    runs: { requested: options.runs, completed: successful, failed: perRun.length - successful },
    summary: summarize(perRun),
    perRun,
  };

  mkdirSync(options.outDir, { recursive: true });
  const base = join(options.outDir, `sidecar-start-${stamp(new Date())}`);
  writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(`${base}.md`, renderMarkdown(report));

  const summary = report.summary;
  console.log("");
  console.log("[sidecar-start] summary (median / p95 / max)");
  const line = (label, stats) =>
    console.log(
      `  ${label.padEnd(32)} ${formatCell(stats?.median)} / ${formatCell(stats?.p95)} / ${formatCell(stats?.max)}`,
    );
  line("spawn → first byte (ms)", summary.spawnToFirstByteMs);
  line("initialize round-trip (ms)", summary.initializeRoundTripMs);
  line("spawn → initialize response (ms)", summary.spawnToInitializeResponseMs);
  line("peak RSS (MB)", summary.peakRssMb);
  line("RSS at ready (MB)", summary.rssAtReadyMb);
  console.log(`[sidecar-start] wrote ${base}.json and ${base}.md`);
  process.exit(successful > 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`[sidecar-start] ${error.stack ?? error.message}`);
  process.exit(1);
});
