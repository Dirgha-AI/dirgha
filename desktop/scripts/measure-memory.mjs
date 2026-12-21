#!/usr/bin/env node
/**
 * Measure Dirgha Desktop process-tree memory, honestly.
 *
 * On Linux this scans `/proc` for the desktop process tree and reports, per
 * process:
 *   - VmRSS from `/proc/<pid>/status`
 *   - Pss from `/proc/<pid>/smaps_rollup` (shared pages split proportionally;
 *     falls back to VmRSS when Pss is unavailable, e.g. no permission or old
 *     kernel) — the fallback is labelled in the output, never hidden.
 *
 * Process matching (Linux): any process whose argv contains an entry whose
 * basename matches one of:
 *   - `dirgha-desktop`                    (Tauri shell)
 *   - `WebKitWebProcess`                  (WebKit renderer / web content)
 *   - `WebKitNetworkProcess`              (WebKit network process)
 *   - `deepcode-app-server`               (Python App Server sidecar)
 * Explicit PIDs can be passed with `--pids a,b,c` to bypass the scan.
 *
 * Non-Linux hosts (Windows/macOS) have no `/proc`. On Windows the working set
 * is read through `tasklist` as an RSS-only fallback (Pss is unavailable and
 * labelled `win32-workingset`); this exists so `--self-test` runs everywhere.
 * macOS is not supported and reports no data.
 *
 * Budgets:
 *   --budget-idle-mb N     Exit 1 when the measured total exceeds N MB.
 *   --budget-active-mb N   Exit 1 when the measured total exceeds N MB.
 *   If both are given, both are checked and exceeding either fails the run.
 *   With no budget flag the exit code is 0 whenever processes were measured.
 *
 * Exit codes:
 *   0  measured successfully and within budget (or no budget given)
 *   1  a budget was exceeded, or the self-test failed to measure its child
 *   2  no matching processes were found (or usage/platform error)
 *
 * Node standard library only. No dependencies.
 *
 * Usage:
 *   node scripts/measure-memory.mjs [--json] [--out <file>]
 *        [--pids a,b,c] [--budget-idle-mb N] [--budget-active-mb N]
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

const SCHEMA = "dirgha.desktop.memory/v1";
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROLE_ORDER = ["desktop", "webkit-web", "webkit-network", "sidecar", "other"];

const HELP = `Measure Dirgha Desktop process-tree memory (RSS + Pss on Linux).

Options:
  --json                  Print JSON only to stdout (no table).
  --out <file>            Also write the JSON report to <file>.
  --pids <a,b,c>          Measure exactly these PIDs instead of scanning.
  --budget-idle-mb <N>    Fail (exit 1) when total exceeds N MB.
  --budget-active-mb <N>  Fail (exit 1) when total exceeds N MB.
  --self-test             Spawn a tiny node child, measure it, print, kill it.
  --help                  Show this help.

Exit codes: 0 ok / no budget given, 1 budget exceeded (or self-test failure),
2 no matching processes or usage/platform error.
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

function parseArgs(argv) {
  const opts = {
    json: false,
    out: undefined,
    pids: undefined,
    budgetIdleMb: undefined,
    budgetActiveMb: undefined,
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
      case "--budget-idle-mb":
        opts.budgetIdleMb = parsePositiveNumber(argv[++i], "--budget-idle-mb");
        break;
      case "--budget-active-mb":
        opts.budgetActiveMb = parsePositiveNumber(argv[++i], "--budget-active-mb");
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
// Win32 working-set fallback (for --self-test on Windows hosts)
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

function sortProcesses(procs) {
  return [...procs].sort((a, b) => {
    const ra = ROLE_ORDER.indexOf(a.role);
    const rb = ROLE_ORDER.indexOf(b.role);
    if (ra !== rb) return ra - rb;
    return a.pid - b.pid;
  });
}

function roundMb(kb) {
  return Math.round((kb / 1024) * 10) / 10;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function buildReport(mode, processes, opts, extra = {}) {
  const sorted = sortProcesses(processes);
  const rssKb = sorted.reduce((sum, p) => sum + p.rssKb, 0);
  const effectiveKb = sorted.reduce((sum, p) => sum + p.effectiveKb, 0);
  const pssFallbackCount = sorted.filter((p) => p.pssKb == null).length;
  const effectiveMb = roundMb(effectiveKb);

  const checks = [];
  if (opts.budgetIdleMb != null) {
    checks.push({
      name: "idle",
      budgetMb: opts.budgetIdleMb,
      actualMb: effectiveMb,
      exceeded: effectiveMb > opts.budgetIdleMb,
    });
  }
  if (opts.budgetActiveMb != null) {
    checks.push({
      name: "active",
      budgetMb: opts.budgetActiveMb,
      actualMb: effectiveMb,
      exceeded: effectiveMb > opts.budgetActiveMb,
    });
  }
  const budgetExceeded = checks.some((c) => c.exceeded);

  let exitCode = 0;
  let status = "ok";
  if (sorted.length === 0) {
    exitCode = 2;
    status = "no-processes";
  } else if (budgetExceeded) {
    exitCode = 1;
    status = "budget-exceeded";
  } else if (extra.selfTestFailed) {
    exitCode = 1;
    status = "self-test-failed";
  }

  return {
    schema: SCHEMA,
    timestamp: new Date().toISOString(),
    platform: platform(),
    hostname: hostname(),
    mode,
    status,
    exitCode,
    processes: sorted,
    totals: {
      processCount: sorted.length,
      rssKb,
      rssMb: roundMb(rssKb),
      effectiveKb,
      effectiveMb,
      effectiveBasis:
        sorted.length > 0 && pssFallbackCount === 0
          ? "pss"
          : sorted.length > 0
            ? "pss-with-rss-fallback"
            : "none",
      pssFallbackCount,
    },
    budgets: {
      idleMb: opts.budgetIdleMb ?? null,
      activeMb: opts.budgetActiveMb ?? null,
      checks,
      exceeded: budgetExceeded,
    },
    ...extra,
  };
}

function formatTable(report) {
  const headers = ["PID", "ROLE", "RSS MB", "PSS MB", "SOURCE", "COMMAND"];
  const rows = report.processes.map((p) => [
    String(p.pid),
    p.role,
    p.rssMb.toFixed(1),
    p.pssMb != null ? p.pssMb.toFixed(1) : "-",
    p.pssSource,
    p.command,
  ]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i].length)),
  );
  const fmt = (cells) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i])))
      .join("  ");
  const lines = [fmt(headers), widths.map((w) => "-".repeat(w)).join("  ")];
  for (const r of rows) lines.push(fmt(r));
  lines.push("");
  const t = report.totals;
  lines.push(
    `TOTAL  processes=${t.processCount}  RSS=${t.rssMb.toFixed(1)} MB  ` +
      `effective=${t.effectiveMb.toFixed(1)} MB (${t.effectiveBasis})`,
  );
  for (const c of report.budgets.checks) {
    lines.push(
      `BUDGET ${c.name}: ${c.actualMb.toFixed(1)} MB / ${c.budgetMb} MB -> ` +
        (c.exceeded ? "EXCEEDED" : "within budget"),
    );
  }
  lines.push(`STATUS ${report.status} (exit ${report.exitCode})`);
  return lines.join("\n");
}

function emit(report, opts) {
  if (opts.out) {
    const outPath = resolve(opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatTable(report)}\n\n${JSON.stringify(report, null, 2)}\n`);
    if (opts.out) process.stdout.write(`\nJSON written to ${resolve(opts.out)}\n`);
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
  let measured = null;
  try {
    // Give the child a moment to exec, then retry briefly until measurable.
    for (let attempt = 0; attempt < 20 && !measured; attempt += 1) {
      await sleep(100);
      if (child.exitCode != null) break;
      measured = measurePid(childPid, {
        role: "other",
        command: `${basename(process.execPath)} -e setInterval(()=>{},1000)`,
      });
    }
  } finally {
    if (child.exitCode == null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  const selfTestFailed = !measured || measured.rssKb <= 0;
  const report = buildReport(
    "self-test",
    measured ? [measured] : [],
    opts,
    {
      selfTest: { childPid, measured: !selfTestFailed, script: SCRIPT_PATH },
      ...(selfTestFailed ? { error: "self-test child could not be measured" } : {}),
    },
  );
  // A self-test that could not measure is exit 1, not 2.
  if (selfTestFailed) {
    report.status = "self-test-failed";
    report.exitCode = 1;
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
    process.exit(2);
  }

  if (opts.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  if (opts.selfTest) {
    const report = await runSelfTest(opts);
    emit(report, opts);
    process.exit(report.exitCode);
  }

  if (platform() !== "linux" && platform() !== "win32") {
    process.stderr.write(
      `error: unsupported platform ${platform()} (needs Linux /proc; Windows only supports --self-test/--pids via tasklist)\n`,
    );
    process.exit(2);
  }

  let processes = [];
  let mode;
  if (opts.pids) {
    mode = "explicit-pids";
    for (const pid of opts.pids) {
      const measured = measurePid(pid, { role: "other", command: "" });
      if (measured) processes.push(measured);
    }
  } else {
    if (platform() !== "linux") {
      process.stderr.write(
        "error: process-tree scan needs Linux /proc; on Windows pass --pids or use --self-test\n",
      );
      process.exit(2);
    }
    mode = "proc-scan";
    processes = scanProcesses();
  }

  const report = buildReport(mode, processes, opts);
  if (report.processes.length === 0) {
    report.error = opts.pids
      ? `no readable processes for pids: ${opts.pids.join(",")}`
      : "no matching Dirgha Desktop processes found";
  }
  emit(report, opts);
  process.exit(report.exitCode);
}

main().catch((err) => {
  process.stderr.write(`error: ${err?.stack ?? err}\n`);
  process.exit(2);
});
