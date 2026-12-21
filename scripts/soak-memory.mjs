#!/usr/bin/env node
/**
 * Soak / leak sampler for the Dirgha Desktop process tree.
 *
 * Reuses the process-matching and /proc measurement approach from
 * `desktop/scripts/measure-memory.mjs`:
 *   - VmRSS from `/proc/<pid>/status`
 *   - Pss from `/proc/<pid>/smaps_rollup` (falls back to VmRSS when Pss is
 *     unavailable, e.g. no permission or old kernel) — the fallback is
 *     labelled in every sample, never hidden.
 *
 * Process matching (Linux): any process whose argv contains an entry whose
 * basename matches one of:
 *   - `dirgha-desktop`                    (Tauri shell)
 *   - `WebKitWebProcess`                  (WebKit renderer / web content)
 *   - `WebKitNetworkProcess`              (WebKit network process)
 *   - `deepcode-app-server`               (Python App Server sidecar)
 * Explicit PIDs can be passed with `--pids a,b,c` to bypass the scan.
 *
 * Sampling: takes a sample at t=0 and then every `--interval` seconds until
 * `--duration` seconds have elapsed (a final sample lands on the duration
 * boundary if it is not a multiple of the interval). Each sample records
 * RSS/PSS/effective totals overall and per process name (role).
 *
 * Verdict: compares the last sample with the first:
 *   - drift percent = (last effective - first effective) / first effective * 100
 *     (effective = PSS when available, else RSS);
 *   - peak = the sample with the highest effective total;
 *   - a process present in a previous sample that is missing from the next
 *     sample counts as "disappeared" (the run stops early and fails).
 * Exits 1 when drift exceeds `--max-drift-pct` (default 5) or a process
 * disappears. A negative drift (memory went down) is not a failure.
 *
 * Non-Linux hosts have no `/proc`. Without `--pids` (and outside `--self-test`)
 * the script prints an honest SKIP line (or a `{"skipped": true, ...}` JSON
 * object with `--json`) and exits 2. On Windows `--pids` and `--self-test`
 * read the working set through `tasklist` as an RSS-only fallback (labelled
 * `win32-workingset`); macOS has no fallback and reports SKIP.
 *
 * Exit codes:
 *   0  sampled successfully, drift within limit, no process disappeared
 *   1  drift exceeded, a process disappeared, or self-test could not measure
 *   2  no matching processes (SKIP) or usage/platform error
 *
 * Node standard library only. No dependencies.
 *
 * Usage:
 *   node scripts/soak-memory.mjs [--json] [--out <file>] [--pids a,b,c]
 *        [--interval 60] [--duration 3600] [--max-drift-pct 5]
 *        [--self-test] [--help]
 */
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { hostname, platform } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = "dirgha.desktop.soak-memory/v1";
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROLE_ORDER = ["desktop", "webkit-web", "webkit-network", "sidecar", "other"];

const HELP = `Soak / leak sampler for Dirgha Desktop process-tree memory (Linux /proc).

Options:
  --json                  Print JSON only to stdout (no summary table).
  --out <file>            Also write the JSON report to <file>.
  --pids <a,b,c>          Sample exactly these PIDs instead of scanning.
  --interval <seconds>    Seconds between samples (default 60).
  --duration <seconds>    Total soak length in seconds (default 3600).
  --max-drift-pct <N>     Fail (exit 1) when last-vs-first drift exceeds N% (default 5).
  --self-test             Spawn a tiny node child, sample it 3 times, print, exit 0.
  --help                  Show this help.

Exit codes: 0 within drift / no disappearance, 1 drift exceeded or process
disappeared (or self-test failure), 2 no matching processes (SKIP) or usage error.
`;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parsePositiveNumber(value, flag) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} expects a positive number, got: ${value}`);
  }
  return n;
}

function parseNonNegativeNumber(value, flag) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${flag} expects a non-negative number, got: ${value}`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    json: false,
    out: undefined,
    pids: undefined,
    interval: 60,
    duration: 3600,
    maxDriftPct: 5,
    selfTest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--json":
        opts.json = true;
        break;
      case "--out": {
        const value = argv[++i];
        if (!value) throw new Error("--out requires a file path");
        opts.out = value;
        break;
      }
      case "--pids": {
        const value = argv[++i];
        if (!value) throw new Error("--pids requires a comma-separated list");
        const pids = value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            if (!/^\d+$/.test(s)) throw new Error(`--pids contains a non-numeric entry: ${s}`);
            return Number(s);
          });
        if (pids.length === 0) throw new Error("--pids requires at least one PID");
        opts.pids = pids;
        break;
      }
      case "--interval":
        opts.interval = parsePositiveNumber(argv[++i], "--interval");
        break;
      case "--duration":
        opts.duration = parsePositiveNumber(argv[++i], "--duration");
        break;
      case "--max-drift-pct":
        opts.maxDriftPct = parseNonNegativeNumber(argv[++i], "--max-drift-pct");
        break;
      case "--self-test":
        opts.selfTest = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// /proc readers
// ---------------------------------------------------------------------------

function readProcStatus(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/status`, "utf8");
    const rssMatch = text.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const ppidMatch = text.match(/^PPid:\s+(\d+)/m);
    return {
      rssKb: rssMatch ? Number(rssMatch[1]) : null,
      ppid: ppidMatch ? Number(ppidMatch[1]) : null,
    };
  } catch {
    return null;
  }
}

function readProcPssKb(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const match = text.match(/^Pss:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function readProcCmdline(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return raw.split("\0").filter((s) => s.length > 0);
  } catch {
    return null;
  }
}

function ancestorPids() {
  const ancestors = new Set([process.pid]);
  if (platform() !== "linux") return ancestors;
  let current = process.ppid;
  for (let depth = 0; depth < 64 && current > 1; depth += 1) {
    ancestors.add(current);
    const status = readProcStatus(current);
    if (!status || !status.ppid) break;
    current = status.ppid;
  }
  return ancestors;
}

// ---------------------------------------------------------------------------
// Win32 working-set fallback (for --self-test / --pids on Windows hosts)
// ---------------------------------------------------------------------------

function readWin32WorkingSetKb(pid) {
  const res = spawnSync(
    "tasklist",
    ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
    { encoding: "utf8", windowsHide: true },
  );
  if (res.status !== 0 || !res.stdout) return null;
  const line = res.stdout
    .split(/\r?\n/)
    .find((l) => l.includes(`"${pid}"`));
  if (!line) return null;
  const match = line.match(/"([\d.,]+)\s*K"/i);
  if (!match) return null;
  const kb = Number(match[1].replace(/[.,]/g, ""));
  return Number.isFinite(kb) ? kb : null;
}

// ---------------------------------------------------------------------------
// Process classification and measurement
// ---------------------------------------------------------------------------

function roleForArgs(args) {
  for (const arg of args) {
    const base = basename(arg).toLowerCase();
    if (base.startsWith("webkitwebprocess")) return "webkit-web";
    if (base.startsWith("webkitnetworkprocess")) return "webkit-network";
    if (base.includes("deepcode-app-server")) return "sidecar";
    if (base === "dirgha-desktop" || base.startsWith("dirgha-desktop.")) return "desktop";
  }
  return null;
}

function formatCommand(args) {
  const joined = args.join(" ");
  return joined.length > 120 ? `${joined.slice(0, 117)}...` : joined;
}

function roundMb(kb) {
  return Math.round((kb / 1024) * 10) / 10;
}

function roundPct(value) {
  return Math.round(value * 100) / 100;
}

function measurePid(pid, meta = {}) {
  const plat = platform();
  let rssKb = null;
  let pssKb = null;
  let source = "unavailable";

  if (plat === "linux") {
    const status = readProcStatus(pid);
    if (!status || status.rssKb == null) return null;
    rssKb = status.rssKb;
    pssKb = readProcPssKb(pid);
    source = pssKb != null ? "smaps_rollup" : "vmrss-fallback";
  } else if (plat === "win32") {
    rssKb = readWin32WorkingSetKb(pid);
    if (rssKb == null) return null;
    pssKb = null;
    source = "win32-workingset";
  } else {
    return null;
  }

  const effectiveKb = pssKb != null ? pssKb : rssKb;
  return {
    pid,
    role: meta.role ?? "other",
    command: meta.command ?? "",
    rssKb,
    pssKb,
    effectiveKb,
    pssSource: source,
    rssMb: roundMb(rssKb),
    pssMb: pssKb != null ? roundMb(pssKb) : null,
    effectiveMb: roundMb(effectiveKb),
  };
}

function sortProcesses(procs) {
  return [...procs].sort((a, b) => {
    const ra = ROLE_ORDER.indexOf(a.role);
    const rb = ROLE_ORDER.indexOf(b.role);
    if (ra !== rb) return ra - rb;
    return a.pid - b.pid;
  });
}

function scanProcesses() {
  if (platform() !== "linux") return [];
  const skip = ancestorPids();
  const found = [];
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (skip.has(pid)) continue;
    const args = readProcCmdline(pid);
    if (!args || args.length === 0) continue;
    const role = roleForArgs(args);
    if (!role) continue;
    const measured = measurePid(pid, { role, command: formatCommand(args) });
    if (measured) found.push(measured);
  }
  return sortProcesses(found);
}

// ---------------------------------------------------------------------------
// Sampling and aggregation
// ---------------------------------------------------------------------------

function aggregate(procs) {
  const rssKb = procs.reduce((sum, p) => sum + p.rssKb, 0);
  const effectiveKb = procs.reduce((sum, p) => sum + p.effectiveKb, 0);
  const pssFallbackCount = procs.filter((p) => p.pssKb == null).length;
  const pssKb =
    procs.length > 0 && pssFallbackCount === 0
      ? procs.reduce((sum, p) => sum + p.pssKb, 0)
      : null;
  return {
    count: procs.length,
    rssKb,
    rssMb: roundMb(rssKb),
    pssKb,
    pssMb: pssKb != null ? roundMb(pssKb) : null,
    effectiveKb,
    effectiveMb: roundMb(effectiveKb),
    effectiveBasis:
      procs.length === 0
        ? "none"
        : pssFallbackCount === 0
          ? "pss"
          : "pss-with-rss-fallback",
    pssFallbackCount,
  };
}

function buildSample(procs, index, startMs) {
  const sorted = sortProcesses(procs);
  const groups = new Map();
  for (const p of sorted) {
    if (!groups.has(p.role)) groups.set(p.role, []);
    groups.get(p.role).push(p);
  }
  const names = [
    ...ROLE_ORDER.filter((name) => groups.has(name)),
    ...[...groups.keys()].filter((name) => !ROLE_ORDER.includes(name)),
  ];
  const byName = {};
  for (const name of names) byName[name] = aggregate(groups.get(name));
  const elapsedMs = Math.max(0, Date.now() - startMs);
  return {
    index,
    elapsedSec: Math.round((elapsedMs / 1000) * 100) / 100,
    timestamp: new Date().toISOString(),
    processCount: sorted.length,
    totals: aggregate(sorted),
    byName,
    processes: sorted,
  };
}

function sampleProcesses(mode, opts) {
  if (mode === "explicit-pids") {
    const found = [];
    for (const pid of opts.pids) {
      const measured = measurePid(pid, { role: "other", command: "" });
      if (measured) found.push(measured);
    }
    return found;
  }
  return scanProcesses();
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function computeDrift(firstKb, lastKb) {
  const deltaKb = lastKb - firstKb;
  const pct = firstKb > 0 ? roundPct((deltaKb / firstKb) * 100) : null;
  return {
    firstKb,
    lastKb,
    deltaKb,
    deltaMb: roundMb(deltaKb),
    pct,
  };
}

function buildSummary(samples, opts, disappeared) {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const drift = computeDrift(first.totals.effectiveKb, last.totals.effectiveKb);
  const rssDrift = computeDrift(first.totals.rssKb, last.totals.rssKb);

  let peakSample = first;
  for (const sample of samples) {
    if (sample.totals.effectiveKb > peakSample.totals.effectiveKb) peakSample = sample;
  }
  const peak = {
    sampleIndex: peakSample.index,
    timestamp: peakSample.timestamp,
    effectiveKb: peakSample.totals.effectiveKb,
    effectiveMb: peakSample.totals.effectiveMb,
    rssKb: peakSample.totals.rssKb,
    rssMb: peakSample.totals.rssMb,
  };

  const allNames = new Set();
  for (const sample of samples) {
    for (const name of Object.keys(sample.byName)) allNames.add(name);
  }
  const orderedNames = [
    ...ROLE_ORDER.filter((name) => allNames.has(name)),
    ...[...allNames].filter((name) => !ROLE_ORDER.includes(name)),
  ];
  const perName = {};
  for (const name of orderedNames) {
    const firstAgg = first.byName[name] ?? aggregate([]);
    const lastAgg = last.byName[name] ?? aggregate([]);
    let peakAgg = firstAgg;
    let peakIndex = first.index;
    for (const sample of samples) {
      const agg = sample.byName[name];
      if (agg && agg.effectiveKb > peakAgg.effectiveKb) {
        peakAgg = agg;
        peakIndex = sample.index;
      }
    }
    perName[name] = {
      countFirst: firstAgg.count,
      countLast: lastAgg.count,
      firstEffectiveKb: firstAgg.effectiveKb,
      firstEffectiveMb: firstAgg.effectiveMb,
      lastEffectiveKb: lastAgg.effectiveKb,
      lastEffectiveMb: lastAgg.effectiveMb,
      drift: computeDrift(firstAgg.effectiveKb, lastAgg.effectiveKb),
      rssDrift: computeDrift(firstAgg.rssKb, lastAgg.rssKb),
      peakEffectiveKb: peakAgg.effectiveKb,
      peakEffectiveMb: peakAgg.effectiveMb,
      peakSampleIndex: peakIndex,
    };
  }

  const failures = [];
  if (disappeared.length > 0) {
    failures.push({
      kind: "process-disappeared",
      message: `process(es) disappeared: ${disappeared
        .map((d) => `pid ${d.pid} (${d.role})`)
        .join(", ")}`,
      pids: disappeared.map((d) => d.pid),
    });
  }
  if (drift.pct != null && drift.pct > opts.maxDriftPct) {
    failures.push({
      kind: "drift-exceeded",
      message:
        `effective memory drift ${drift.pct}% exceeds max ${opts.maxDriftPct}% ` +
        `(first ${first.totals.effectiveMb} MB -> last ${last.totals.effectiveMb} MB)`,
    });
  }
  const processDisappeared = disappeared.length > 0;
  const driftExceeded = failures.some((f) => f.kind === "drift-exceeded");
  const status = processDisappeared
    ? "process-disappeared"
    : driftExceeded
      ? "drift-exceeded"
      : "ok";
  return {
    sampleCount: samples.length,
    startedAt: first.timestamp,
    endedAt: last.timestamp,
    elapsedSec: last.elapsedSec,
    first: first.totals,
    last: last.totals,
    drift,
    rssDrift,
    peak,
    perName,
    disappeared,
    maxDriftPct: opts.maxDriftPct,
    failures,
    status,
    exitCode: failures.length > 0 ? 1 : 0,
  };
}

function buildReport(mode, samples, opts, extra = {}) {
  const disappeared = extra.disappeared ?? [];
  const base = {
    schema: SCHEMA,
    timestamp: new Date().toISOString(),
    platform: platform(),
    hostname: hostname(),
    node_version: process.version,
    mode,
    config: {
      intervalSec: opts.interval,
      durationSec: opts.duration,
      maxDriftPct: opts.maxDriftPct,
      pids: opts.pids ?? null,
    },
    ...extra.extraFields,
  };
  if (samples.length === 0) {
    return {
      ...base,
      status: "no-processes",
      exitCode: 2,
      samples,
      summary: null,
    };
  }
  const summary = buildSummary(samples, opts, disappeared);
  return {
    ...base,
    status: summary.status,
    exitCode: summary.exitCode,
    samples,
    summary,
  };
}

function formatReport(report) {
  const lines = [];
  lines.push(`SOAK ${report.mode}  status=${report.status} (exit ${report.exitCode})`);
  lines.push(
    `host=${report.platform}/${report.hostname}  interval=${report.config.intervalSec}s  ` +
      `duration=${report.config.durationSec}s  maxDrift=${report.config.maxDriftPct}%`,
  );
  if (report.config.pids) lines.push(`pids=${report.config.pids.join(",")}`);
  const s = report.summary;
  if (!s) {
    lines.push("no samples");
    return lines.join("\n");
  }
  lines.push(
    `samples=${s.sampleCount}  elapsed=${s.elapsedSec}s  ` +
      `processes(first/last)=${s.first.count}/${s.last.count}`,
  );
  lines.push(
    `TOTAL effective  first=${s.first.effectiveMb.toFixed(1)} MB  ` +
      `last=${s.last.effectiveMb.toFixed(1)} MB  ` +
      `drift=${s.drift.pct != null ? `${s.drift.pct.toFixed(2)}%` : "n/a"}  ` +
      `peak=${s.peak.effectiveMb.toFixed(1)} MB @sample ${s.peak.sampleIndex} ` +
      `(${s.peak.timestamp})`,
  );
  lines.push(
    `TOTAL RSS        first=${s.first.rssMb.toFixed(1)} MB  ` +
      `last=${s.last.rssMb.toFixed(1)} MB  ` +
      `drift=${s.rssDrift.pct != null ? `${s.rssDrift.pct.toFixed(2)}%` : "n/a"}  ` +
      `peak=${s.peak.rssMb.toFixed(1)} MB  basis=${s.last.effectiveBasis}`,
  );

  const headers = ["NAME", "N(first/last)", "FIRST MB", "LAST MB", "DRIFT %", "PEAK MB"];
  const rows = Object.entries(s.perName).map(([name, d]) => [
    name,
    `${d.countFirst}/${d.countLast}`,
    d.firstEffectiveMb.toFixed(1),
    d.lastEffectiveMb.toFixed(1),
    d.drift.pct != null ? d.drift.pct.toFixed(2) : "n/a",
    d.peakEffectiveMb.toFixed(1),
  ]);
  if (rows.length > 0) {
    lines.push("");
    const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const fmt = (cells) =>
      cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join("  ");
    lines.push(fmt(headers));
    lines.push(widths.map((w) => "-".repeat(w)).join("  "));
    for (const r of rows) lines.push(fmt(r));
  }
  for (const f of s.failures) lines.push(`FAIL ${f.kind}: ${f.message}`);
  if (report.selfTest) {
    lines.push(
      `SELF-TEST childPid=${report.selfTest.childPid} measured=${report.selfTest.measured} ` +
        `samples=${report.selfTest.samplesTaken}/${report.selfTest.samplesRequested}`,
    );
  }
  if (report.error) lines.push(`ERROR ${report.error}`);
  return lines.join("\n");
}

function emitSkip(opts, reason, message) {
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schema: SCHEMA,
          skipped: true,
          reason,
          message,
          timestamp: new Date().toISOString(),
          platform: platform(),
          node_version: process.version,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(`[soak-memory] SKIP: ${message}\n`);
  }
}

function emit(report, opts) {
  if (opts.out) {
    const outPath = resolve(process.cwd(), opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReport(report)}\n`);
    if (opts.out) process.stdout.write(`\nJSON report written to ${resolve(process.cwd(), opts.out)}\n`);
  }
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runSelfTest(opts) {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const childPid = child.pid;
  const command = `${basename(process.execPath)} -e setInterval(()=>{},1000)`;
  const startMs = Date.now();
  const samples = [];
  const samplesRequested = 3;
  let selfTestFailed = false;
  try {
    let measured = null;
    // Give the child a moment to exec, then retry briefly until measurable.
    for (let attempt = 0; attempt < 20 && !measured; attempt += 1) {
      await sleep(100);
      if (child.exitCode != null) break;
      measured = measurePid(childPid, { role: "other", command });
    }
    if (measured) {
      samples.push(buildSample([measured], 0, startMs));
      for (let i = 1; i < samplesRequested; i += 1) {
        await sleep(150);
        const next = measurePid(childPid, { role: "other", command });
        if (!next) {
          selfTestFailed = true;
          break;
        }
        samples.push(buildSample([next], i, startMs));
      }
    } else {
      selfTestFailed = true;
    }
  } finally {
    if (child.exitCode == null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
    child.unref();
  }

  if (samples.length !== samplesRequested) selfTestFailed = true;
  if (samples.some((s) => s.totals.rssKb <= 0)) selfTestFailed = true;

  const report = buildReport("self-test", samples, opts, {
    extraFields: {
      selfTest: {
        childPid,
        measured: !selfTestFailed,
        samplesRequested,
        samplesTaken: samples.length,
        sampleIntervalMs: 150,
        script: SCRIPT_PATH,
      },
      ...(selfTestFailed
        ? { error: "self-test child could not be measured 3 times" }
        : {}),
    },
  });
  if (selfTestFailed) {
    report.status = "self-test-failed";
    report.exitCode = 1;
    if (report.summary) {
      report.summary.status = "self-test-failed";
      report.summary.exitCode = 1;
      report.summary.failures = [
        ...(report.summary.failures ?? []),
        { kind: "self-test-failed", message: "self-test child could not be measured 3 times" },
      ];
    }
  } else {
    // A passing self-test always exits 0, regardless of tiny-child jitter.
    report.status = "ok";
    report.exitCode = 0;
    if (report.summary) {
      report.summary.status = "ok";
      report.summary.exitCode = 0;
      report.summary.failures = [];
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  if (opts.selfTest) {
    const report = await runSelfTest(opts);
    emit(report, opts);
    process.exitCode = report.exitCode;
    return;
  }

  const plat = platform();
  if (!opts.pids && plat !== "linux") {
    emitSkip(
      opts,
      "non-linux",
      `process-tree scan needs Linux /proc (host is ${plat}); pass --pids or use --self-test.`,
    );
    process.exitCode = 2;
    return;
  }

  const mode = opts.pids ? "explicit-pids" : "proc-scan";
  const startMs = Date.now();
  const intervalMs = opts.interval * 1000;
  const durationMs = opts.duration * 1000;

  const samples = [];
  const disappeared = [];
  const seenDisappeared = new Set();
  const recordDisappeared = (pid, role, command, lastSeenSample, firstMissingSample) => {
    if (seenDisappeared.has(pid)) return;
    seenDisappeared.add(pid);
    disappeared.push({
      pid,
      role,
      command,
      lastSeenSample,
      firstMissingSample,
      detectedAt: new Date().toISOString(),
    });
  };

  let firstProcs = sampleProcesses(mode, opts);
  if (firstProcs.length === 0) {
    const message = opts.pids
      ? `no readable processes for pids: ${opts.pids.join(",")}`
      : "no matching Dirgha Desktop processes found";
    emitSkip(opts, "no-processes", message);
    process.exitCode = 2;
    return;
  }
  let current = buildSample(firstProcs, 0, startMs);
  samples.push(current);

  // Explicit PIDs that are not readable at sample 0 count as disappeared.
  if (opts.pids) {
    const present = new Set(current.processes.map((p) => p.pid));
    for (const pid of opts.pids) {
      if (!present.has(pid)) recordDisappeared(pid, "other", "", null, 0);
    }
  }

  let stoppedEarly = null;
  if (disappeared.length === 0) {
    let prevPids = new Map(current.processes.map((p) => [p.pid, p]));
    while (true) {
      const elapsedMs = Date.now() - startMs;
      const remainingMs = durationMs - elapsedMs;
      if (remainingMs <= 0) break;
      await sleep(Math.min(intervalMs, remainingMs));
      const procs = sampleProcesses(mode, opts);
      current = buildSample(procs, samples.length, startMs);
      samples.push(current);

      const currPids = new Map(current.processes.map((p) => [p.pid, p]));
      let anyMissing = false;
      for (const [pid, prev] of prevPids) {
        if (!currPids.has(pid)) {
          recordDisappeared(pid, prev.role, prev.command, current.index - 1, current.index);
          anyMissing = true;
        }
      }
      if (anyMissing) {
        stoppedEarly = "process-disappeared";
        break;
      }
      prevPids = currPids;
      if (current.processes.length === 0) {
        stoppedEarly = "process-disappeared";
        break;
      }
    }
  } else {
    stoppedEarly = "process-disappeared";
  }

  const report = buildReport(mode, samples, opts, {
    disappeared,
    extraFields: { stoppedEarly },
  });
  emit(report, opts);
  process.exitCode = report.exitCode;
}

main().catch((err) => {
  process.stderr.write(`error: ${err?.stack ?? err}\n`);
  process.exitCode = 2;
});
