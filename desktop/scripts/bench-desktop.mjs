#!/usr/bin/env node
/**
 * Desktop shell benchmark against the OpenCode CLI peer.
 *
 * What this measures, precisely:
 *   DESKTOP  median-of-5 of "navigation start -> app shell element present" for
 *            the built web bundle (desktop/dist) served by `vite preview` and
 *            opened in headless Playwright Chromium, plus the working set of the
 *            Chromium process tree for that page.
 *   PEER     median-of-5 wall time of `opencode --version` (CLI process start)
 *            plus the peak working set of the spawned process tree.
 *   BUNDLE   totals already recorded in desktop/bundle-budget.json.
 *
 * These are deliberately NOT presented as an apples-to-apples comparison: a GUI
 * shell mount and a CLI process start are different units of work. The report
 * states what is and is not comparable in a CAVEATS section.
 *
 * Usage:
 *   node scripts/bench-desktop.mjs
 *   node scripts/bench-desktop.mjs --runs 5
 *   node scripts/bench-desktop.mjs --json
 *   node scripts/bench-desktop.mjs --skip-peer
 *
 * Exit codes: 0 = measured or SKIP (with the reason printed), 1 = failed run,
 * 2 = usage. When Chromium or dist/ is unavailable the script exits 0 with a
 * SKIP reason instead of inventing numbers.
 *
 * Only the Node standard library and the already-installed @playwright/test
 * import are used. No new dependencies, no package.json edits.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os, { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const DIST_DIR = join(DESKTOP_ROOT, "dist");
const OUT_DIR = join(DESKTOP_ROOT, "evidence", "benchmarks");
const BUDGET_FILE = join(DESKTOP_ROOT, "bundle-budget.json");

/** Stable shell marker: src/App.tsx renders <main data-inspector=...>. */
const SHELL_SELECTOR = "main[data-inspector]";
const SHELL_TIMEOUT_MS = 45_000;
/** Let the shell settle after the marker appears before reading memory. */
const SETTLE_MS = 400;
const PEER_COMMAND = "opencode --version";
const PEER_ARGS = ["/d", "/s", "/c", PEER_COMMAND];
const IS_WINDOWS = process.platform === "win32";
/** Chromium process image names on Playwright's Windows bundles. */
const BROWSER_IMAGE = /chrome|headless[_-]?shell|chromium/i;

// ── small helpers ──────────────────────────────────────────────────────────

function round(value, digits = 1) {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function median(values) {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const middle = Math.floor(clean.length / 2);
  return clean.length % 2 === 1
    ? clean[middle]
    : (clean[middle - 1] + clean[middle]) / 2;
}

function stats(values, digits = 1) {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return { runs: [], n: 0, median: null, min: null, max: null };
  return {
    runs: clean.map((v) => round(v, digits)),
    n: clean.length,
    median: round(median(clean), digits),
    min: round(Math.min(...clean), digits),
    max: round(Math.max(...clean), digits),
  };
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

// ── arguments ──────────────────────────────────────────────────────────────

export function parseArgs(argv = []) {
  const options = { runs: 5, json: false, skipPeer: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") options.json = true;
    else if (argument === "--skip-peer") options.skipPeer = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--runs") {
      const next = argv[index + 1];
      if (!next) throw new Error("--runs needs a value");
      options.runs = Number(next);
      index += 1;
    } else if (argument.startsWith("--runs=")) {
      options.runs = Number(argument.slice("--runs=".length));
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!Number.isFinite(options.runs) || options.runs < 1 || options.runs > 25) {
    throw new Error("--runs must be an integer between 1 and 25");
  }
  options.runs = Math.trunc(options.runs);
  return options;
}

// ── host information ───────────────────────────────────────────────────────

function hostInfo() {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    os: `${os.type()} ${os.release()}`,
    os_label: IS_WINDOWS ? `${os.version?.() ?? ""}`.trim() || "Windows" : os.type(),
    cpu_model: cpus[0]?.model?.trim() ?? "unknown",
    cpu_count: cpus.length || 1,
    total_mem_mb: Math.round(os.totalmem() / 1048576),
    free_mem_mb: Math.round(os.freemem() / 1048576),
    node: process.version,
    powershell: powershellVersion(),
    measured_at: new Date().toISOString(),
    load_hint: `free_mem_mb=${Math.round(os.freemem() / 1048576)} (unpinned host, no CPU affinity)`,
  };
}

function powershellVersion() {
  if (!IS_WINDOWS) return null;
  const result = spawnSync(
    "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const out = (result.stdout ?? "").trim();
  return out || null;
}

// ── process memory ─────────────────────────────────────────────────────────

/**
 * One CIM snapshot of every process: pid, parent pid, image name, working set
 * and the kernel-tracked peak working set.
 *
 * A full snapshot costs ~2-3 s on this host, so it is taken once per desktop
 * run (after the page settles) rather than polled. `PeakWorkingSetSize` is a
 * monotonic high-water mark, so a single late read still reports the true peak
 * for processes that are still alive.
 */
function processSnapshot() {
  if (!IS_WINDOWS) return { ok: false, reason: "process snapshot is Windows-only" };
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PeakWorkingSetSize | ConvertTo-Json -Compress -Depth 3",
  ].join("; ");
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    return {
      ok: false,
      reason: `CIM query failed: ${(result.stderr ?? result.error?.message ?? "").trim().split("\n")[0]}`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse((result.stdout ?? "").trim() || "[]");
  } catch (error) {
    return { ok: false, reason: `CIM output was not JSON: ${error.message}` };
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return {
    ok: true,
    processes: rows
      .filter((row) => row && Number(row.ProcessId)) // drop PID 0 / idle
      .map((row) => ({
        pid: Number(row.ProcessId),
        ppid: Number(row.ParentProcessId) || 0,
        name: String(row.Name ?? ""),
        ws: Number(row.WorkingSetSize) || 0,
        peak: Number(row.PeakWorkingSetSize) || 0,
      })),
  };
}

/** Breadth-first descendant walk from `rootPid` over a snapshot. */
function subtree(snapshot, rootPid) {
  const byParent = new Map();
  for (const process_ of snapshot) {
    const children = byParent.get(process_.ppid) ?? [];
    children.push(process_);
    byParent.set(process_.ppid, children);
  }
  const collected = [];
  const queue = [rootPid];
  const seen = new Set();
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of byParent.get(pid) ?? []) {
      collected.push(child);
      queue.push(child.pid);
    }
  }
  return collected;
}

// ── free port + static preview server ──────────────────────────────────────

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      server.close(() => (port ? resolvePort(port) : reject(new Error("no port"))));
    });
  });
}

async function startPreview() {
  const port = await freePort();
  // --host 127.0.0.1: without it Vite binds "localhost", which resolves to ::1
  // on this host, so a 127.0.0.1 probe never connects.
  const command = `npx vite preview --port ${port} --strictPort --bypass-lock --host 127.0.0.1`;
  const child = spawn(
    IS_WINDOWS ? process.env.ComSpec || "cmd.exe" : "npx",
    IS_WINDOWS
      ? ["/d", "/s", "/c", command]
      : [
          "vite",
          "preview",
          "--port",
          String(port),
          "--strictPort",
          "--bypass-lock",
          "--host",
          "127.0.0.1",
        ],
    { cwd: DESKTOP_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk.toString(); });
  child.stderr.on("data", (chunk) => { log += chunk.toString(); });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    // A failed start (bad flag, lock, missing dist) exits fast: fail loudly with
    // Vite's own message instead of waiting out the timeout.
    if (child.exitCode != null) {
      stopProcessTree(child);
      throw new Error(`vite preview exited (${child.exitCode}): ${log.trim().slice(0, 400)}`);
    }
    try {
      const response = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return { child, baseUrl, port, command, log: () => log };
    } catch {
      // not listening yet
    }
    await sleep(150);
  }
  // Kill the whole npx -> node tree: child.kill() alone leaves the node server
  // (and its stdio pipes) alive, which keeps this process from exiting.
  stopProcessTree(child);
  throw new Error(
    `vite preview did not answer on ${baseUrl} within 60 s. Last output: ${log.trim().slice(0, 400) || "(none)"}`,
  );
}

function stopProcessTree(child) {
  if (!child || child.exitCode != null) return;
  if (IS_WINDOWS) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

// ── metric: desktop shell ──────────────────────────────────────────────────

function ensureDist() {
  const indexFile = join(DIST_DIR, "index.html");
  if (existsSync(indexFile)) {
    return { built: false, command: null, reason: "dist/ already present" };
  }
  const command = "npx vite build";
  const result = spawnSync(
    IS_WINDOWS ? process.env.ComSpec || "cmd.exe" : "npx",
    IS_WINDOWS ? ["/d", "/s", "/c", command] : ["vite", "build"],
    { cwd: DESKTOP_ROOT, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error || result.status !== 0) {
    return {
      built: false,
      command,
      failed: true,
      reason: `build failed (${result.status ?? result.error?.message}): ${(result.stderr ?? "").trim().slice(0, 300)}`,
    };
  }
  if (!existsSync(indexFile)) {
    return { built: false, command, failed: true, reason: "build produced no dist/index.html" };
  }
  return { built: true, command, reason: "dist/ was missing, built now" };
}

/**
 * Playwright's own default executable may be missing when the installed browser
 * revision differs from the revision this Playwright version expects (seen here:
 * the cache holds chromium-1255 but the default path wants 1217). Reuse the
 * cache-scanning approach from desktop-screenshots.mjs and pass an explicit
 * executablePath instead of reporting Chromium as unavailable.
 */
function cachedPlaywrightChromium() {
  const caches = [
    join(homedir(), ".cache", "ms-playwright"),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "ms-playwright") : null,
  ].filter((cache) => typeof cache === "string" && existsSync(cache));
  const candidates = [];
  for (const cache of caches) {
    for (const entry of readdirSync(cache).sort().reverse()) {
      if (entry.startsWith("chromium-")) {
        for (const folder of ["chrome-win64", "chrome-linux64", "chrome-linux"]) {
          candidates.push(
            join(cache, entry, folder, folder.startsWith("chrome-win") ? "chrome.exe" : "chrome"),
          );
        }
      }
      if (entry.startsWith("chromium_headless_shell-")) {
        for (const folder of ["chrome-headless-shell-win64", "chrome-headless-shell-linux64"]) {
          candidates.push(
            join(
              cache,
              entry,
              folder,
              folder.endsWith("win64") ? "chrome-headless-shell.exe" : "chrome-headless-shell",
            ),
          );
        }
      }
    }
  }
  return candidates.filter((candidate) => existsSync(candidate));
}

/**
 * Launch Chromium once and reuse it: browser start-up is reported separately
 * as its own number instead of being folded into each navigation sample.
 */
async function launchBrowser() {
  const attempts = [];
  const candidates = [undefined, ...cachedPlaywrightChromium()];
  for (const executablePath of candidates) {
    try {
      const started = process.hrtime.bigint();
      const browser = await chromium.launch({
        headless: true,
        args: ["--no-sandbox"],
        ...(executablePath ? { executablePath } : {}),
      });
      const launchMs = Number(process.hrtime.bigint() - started) / 1e6;
      return { browser, launchMs, version: browser.version(), executablePath: chromium.executablePath() };
    } catch (error) {
      attempts.push(`${executablePath ?? "playwright-default"}: ${error.message.split("\n")[0]}`);
    }
  }
  return { skipped: attempts };
}

async function measureDesktopOnce(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message.split("\n")[0]));
  const failedRequests = [];
  page.on("response", (response) => {
    if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
  });

  const run = { shellMs: null, method: null, loadMs: null, dclMs: null, rss: null, errors: [] };
  try {
    // "commit" returns as soon as the navigation is committed, so the in-page
    // performance.now() below is measured from the document's own time origin.
    await page.goto(`${baseUrl}/`, { waitUntil: "commit", timeout: 60_000 });

    let shellMs = null;
    try {
      const handle = await page.waitForFunction(
        (selector) => (document.querySelector(selector) ? performance.now() : false),
        SHELL_SELECTOR,
        { timeout: SHELL_TIMEOUT_MS, polling: "raf" },
      );
      shellMs = await handle.jsonValue();
      run.method = "selector";
    } catch {
      // Fallback: networkidle, then read the clock. Recorded as its own method
      // so a fallback can never be mistaken for a selector hit.
      await page.waitForLoadState("networkidle", { timeout: SHELL_TIMEOUT_MS });
      shellMs = await page.evaluate(() => performance.now());
      run.method = "networkidle-fallback";
    }
    run.shellMs = Number(shellMs);

    const timing = await page.evaluate(() => {
      const entry = performance.getEntriesByType("navigation")[0];
      return entry
        ? { load: entry.loadEventEnd, dcl: entry.domContentLoadedEventEnd }
        : { load: null, dcl: null };
    });
    run.loadMs = timing.load || null;
    run.dclMs = timing.dcl || null;

    if (pageErrors.length > 0) run.errors.push(...pageErrors.slice(0, 3));
    if (failedRequests.length > 0) run.errors.push(...failedRequests.slice(0, 3));

    // Memory after the shell has settled (one snapshot, see processSnapshot).
    await sleep(SETTLE_MS);
    const snapshot = processSnapshot();
    if (snapshot.ok) {
      const descendants = subtree(snapshot.processes, process.pid);
      const browser_ = descendants.filter((process_) => BROWSER_IMAGE.test(process_.name));
      run.rss = {
        method: "CIM Win32_Process subtree of the benchmark node process",
        process_count: browser_.length,
        working_set_mb: round(browser_.reduce((sum, p) => sum + p.ws, 0) / 1048576, 1),
        peak_sum_mb: round(browser_.reduce((sum, p) => sum + p.peak, 0) / 1048576, 1),
        note: "peak_sum_mb sums per-process kernel peaks (an upper bound, not a simultaneous peak)",
      };
    } else {
      run.rss = { skipped: snapshot.reason };
    }
  } finally {
    await context.close();
  }
  return run;
}

async function measureDesktop(runs) {
  const dist = ensureDist();
  if (dist.failed) return { skipped: dist.reason };

  const browser = await launchBrowser();
  if (browser.skipped) return { skipped: `Chromium unavailable (${browser.skipped.join("; ")})` };

  let server = null;
  const samples = [];
  try {
    server = await startPreview();
    for (let index = 0; index < runs; index += 1) {
      const run = await measureDesktopOnce(browser.browser, server.baseUrl);
      samples.push(run);
      const rss = run.rss?.working_set_mb != null ? `${run.rss.working_set_mb} MB` : "n/a";
      console.log(
        `[bench-desktop] desktop run ${index + 1}/${runs}: shell ${round(run.shellMs, 1)} ms (${run.method}), rss ${rss}`,
      );
    }
  } finally {
    if (server) stopProcessTree(server.child);
    await browser.browser.close();
  }

  const shellValues = samples.map((sample) => sample.shellMs);
  const wsValues = samples.map((sample) => sample.rss?.working_set_mb).filter((v) => v != null);
  const peakValues = samples.map((sample) => sample.rss?.peak_sum_mb).filter((v) => v != null);
  const errors = samples.flatMap((sample) => sample.errors ?? []);
  return {
    metric: "desktop",
    label: "Desktop shell (web bundle in headless Chromium)",
    unit: "ms",
    command: `${dist.built ? `${dist.command}; ` : ""}npx vite preview --port <free> --strictPort; Chromium -> ${server?.baseUrl ?? "n/a"}/`,
    selector: SHELL_SELECTOR,
    samples,
    shell_ready_ms: stats(shellValues),
    browser_launch_ms: round(browser.launchMs, 1),
    chromium_version: browser.version,
    chromium_executable: browser.executablePath,
    working_set_mb: stats(wsValues),
    peak_sum_mb: stats(peakValues),
    page_errors: [...new Set(errors)].slice(0, 8),
    notes: [
      `dist ${dist.built ? "was built for this run" : "was reused as-is"} (${dist.reason})`,
      "each sample uses a fresh browser context (fresh renderer, empty cache)",
      "browser launch is timed once and reported separately, not per sample",
    ],
  };
}

// ── metric: CLI peer ───────────────────────────────────────────────────────

/**
 * Peak working set of a short-lived process tree.
 *
 * `tasklist` costs 2-8 s per call on this host and `opencode --version` lives
 * ~1-2 s, so repeated tasklist spawns cannot sample it at all. A fresh `pwsh`
 * costs ~2.7 s to start, which also outlives the process (measured: a cold
 * sampler returned 0 bytes). So one PowerShell sampler is started ONCE, warmed
 * until it prints READY, and then fed target pids over stdin. It polls
 * `PeakWorkingSet64` (a monotonic high-water mark) on the root and its children
 * every 15 ms and keeps the last value seen per pid, so a still-alive process
 * reports its true kernel peak; a process exiting between two reads contributes
 * its last observed value (understates by at most one interval).
 */
const PEER_SAMPLER_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
Write-Output "READY"
while($true){
  $line=[Console]::In.ReadLine()
  if($null -eq $line){break}
  $line=$line.Trim()
  if($line -eq ''){break}
  $root=[int]$line
  $last=@{}
  $peak=[int64]0
  $childIds=@()
  $samples=0
  $limit=[DateTime]::UtcNow.AddSeconds(30)
  while([DateTime]::UtcNow -lt $limit){
    $alive=$false
    try{$null=Get-Process -Id $root -ErrorAction Stop; $alive=$true}catch{}
    if(-not $alive -and $samples -gt 2){break}
    if($childIds.Count -eq 0){
      try{$kids=Get-CimInstance Win32_Process -Filter "ParentProcessId=$root" -ErrorAction Stop
        foreach($k in $kids){$childIds+=[int]$k.ProcessId}}catch{}
    }
    foreach($id in (@($root)+$childIds | Select-Object -Unique)){
      try{$pr=Get-Process -Id $id -ErrorAction Stop;$v=[int64]$pr.PeakWorkingSet64;if($v -gt 0){$last[[string]$id]=$v}}catch{}
    }
    $sum=[int64]0; foreach($k in @($last.Keys)){$sum+=$last[$k]}
    if($sum -gt $peak){$peak=$sum}
    if($alive){$samples++}
    Start-Sleep -Milliseconds 15
  }
  Write-Output ("RESULT " + ([pscustomobject]@{peak_bytes=$peak;samples=$samples;tracked=@($last.Count);children=@($childIds.Count)} | ConvertTo-Json -Compress))
}
`;

class PeerSampler {
  constructor() {
    this.child = null;
    this.ready = false;
    this.buffer = "";
    this.pending = [];
    this.waiters = [];
  }

  async start() {
    if (!IS_WINDOWS) return { ok: false, reason: "peer RSS sampler is Windows-only" };
    this.child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", PEER_SAMPLER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", () => {}); // pwsh warnings are not results
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString();
      let index;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (line === "READY") this.ready = true;
        else if (line.startsWith("RESULT ")) {
          const waiter = this.waiters.shift();
          let payload;
          try {
            const parsed = JSON.parse(line.slice("RESULT ".length));
            payload = {
              peak_mb: round(Number(parsed.peak_bytes) / 1048576, 1),
              samples: Number(parsed.samples) || 0,
              tracked_pids: Number(parsed.tracked) || 0,
            };
          } catch {
            payload = { skipped: `sampler output unreadable: ${line.slice(0, 120)}` };
          }
          if (waiter) waiter(payload);
          else this.pending.push(payload);
        }
      }
    });
    const startedAt = Date.now();
    while (!this.ready && Date.now() - startedAt < 30_000) await sleep(25);
    if (!this.ready) {
      this.stop();
      return { ok: false, reason: "pwsh sampler did not become ready within 30 s" };
    }
    return { ok: true, warmup_ms: Date.now() - startedAt };
  }

  /** Feed a pid and resolve with that run's peak once the tree exits. */
  sample(pid) {
    if (!this.child || this.child.exitCode != null) {
      return Promise.resolve({ skipped: "sampler is not running" });
    }
    const result = new Promise((resolveSample) => {
      const timer = setTimeout(() => resolveSample({ skipped: "sampler timed out" }), 45_000);
      this.waiters.push((payload) => {
        clearTimeout(timer);
        resolveSample(payload);
      });
    });
    this.child.stdin.write(`${pid}\n`);
    return result;
  }

  stop() {
    if (!this.child || this.child.exitCode != null) return;
    try {
      this.child.stdin.end("\n");
    } catch {
      // already closed
    }
    this.child.kill();
  }
}

function measurePeerOnce(sampler) {
  return new Promise((resolveRun) => {
    const started = process.hrtime.bigint();
    const child = spawn(
      IS_WINDOWS ? process.env.ComSpec || "cmd.exe" : "sh",
      IS_WINDOWS ? PEER_ARGS : ["-c", PEER_COMMAND],
      { cwd: DESKTOP_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

    // The sampler is already warm, so the pid reaches it within one poll
    // interval instead of after a multi-second interpreter start-up.
    const samplerResult = child.pid
      ? sampler.sample(child.pid)
      : Promise.resolve({ skipped: "no pid" });

    child.on("error", (error) => {
      resolveRun({ wallMs: null, error: error.message, rss: { skipped: error.message } });
    });
    child.on("close", async (code) => {
      const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
      const memory = await samplerResult;
      resolveRun({
        wallMs,
        exit_code: code,
        output: stdout.trim().split("\n").pop()?.slice(0, 120) ?? "",
        stderr: stderr.trim().slice(0, 200),
        rss: memory,
      });
    });
  });
}

async function measurePeer(runs) {
  const probe = spawnSync(
    IS_WINDOWS ? process.env.ComSpec || "cmd.exe" : "sh",
    IS_WINDOWS ? PEER_ARGS : ["-c", PEER_COMMAND],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (probe.error || probe.status !== 0) {
    return {
      skipped: `${PEER_COMMAND} is not runnable on this host: ${(probe.stderr ?? probe.error?.message ?? "").trim().split("\n")[0]}`,
    };
  }
  const version = (probe.stdout ?? "").trim().split("\n").pop();

  const sampler = new PeerSampler();
  const samplerState = await sampler.start();
  console.log(
    `[bench-desktop] peer sampler ${samplerState.ok ? `warm after ${samplerState.warmup_ms} ms` : `unavailable: ${samplerState.reason}`}`,
  );

  const samples = [];
  try {
    for (let index = 0; index < runs; index += 1) {
      const run = await measurePeerOnce(sampler);
      samples.push(run);
      console.log(
        `[bench-desktop] peer run ${index + 1}/${runs}: ${round(run.wallMs, 1)} ms, rss ${
          run.rss?.peak_mb != null ? `${run.rss.peak_mb} MB` : (run.rss?.skipped ?? "n/a")
        }`,
      );
    }
  } finally {
    sampler.stop();
  }

  const wallValues = samples.map((sample) => sample.wallMs);
  const rssValues = samples.map((sample) => sample.rss?.peak_mb).filter((v) => v != null);
  return {
    metric: "peer",
    label: "OpenCode CLI process start (--version)",
    unit: "ms",
    command: PEER_COMMAND,
    version,
    samples,
    startup_ms: stats(wallValues),
    peak_mb: stats(rssValues),
    rss_method:
      "one pre-warmed PowerShell sampler polls PeakWorkingSet64 of the spawned tree (cmd shim + children) every 15 ms until exit",
    notes: [
      "wall time includes the cmd.exe shim, exactly as a user invokes the CLI on Windows",
      "this is a CLI process start, not a GUI",
    ],
  };
}

// ── metric: bundle ─────────────────────────────────────────────────────────

function measureBundle() {
  if (!existsSync(BUDGET_FILE)) {
    return { skipped: "bundle-budget.json not found" };
  }
  try {
    const budget = JSON.parse(readFileSync(BUDGET_FILE, "utf8"));
    const totals = budget.totals ?? {};
    return {
      metric: "bundle",
      label: "Desktop web bundle (gzip)",
      source: "bundle-budget.json",
      build_mode: budget.build_mode ?? null,
      generated_by: budget.generated_by ?? null,
      total_gz_mb: round((totals.total_gz_bytes ?? 0) / 1048576, 2),
      total_gz_bytes: totals.total_gz_bytes ?? null,
      js_css_gz_mb: round((totals.js_css_gz_bytes ?? 0) / 1048576, 2),
      js_css_gz_bytes: totals.js_css_gz_bytes ?? null,
      file_count: totals.file_count ?? null,
      method: budget.method ?? null,
      notes: [
        "compressed transfer size, not runtime cost; it is not comparable to either timing metric",
        "recorded bundle, not re-measured by this script (run check-bundle-budget.mjs measure to refresh)",
      ],
    };
  } catch (error) {
    return { skipped: `bundle-budget.json unreadable: ${error.message}` };
  }
}

// ── reporting ──────────────────────────────────────────────────────────────

function markdownTable(report) {
  const rows = [];
  const push = (metric, value, unit, n, med, min, max, note) => {
    rows.push(
      `| ${metric} | ${value ?? "SKIP"} | ${unit} | ${n ?? "-"} | ${med ?? "-"} | ${min ?? "-"} | ${max ?? "-"} | ${note} |`,
    );
  };

  const desktop = report.desktop;
  if (desktop.skipped) {
    push("Desktop shell ready", "SKIP", "ms", "-", "-", "-", "-", desktop.skipped);
  } else {
    push(
      "Desktop shell ready",
      desktop.shell_ready_ms.median,
      "ms",
      desktop.shell_ready_ms.n,
      desktop.shell_ready_ms.median,
      desktop.shell_ready_ms.min,
      desktop.shell_ready_ms.max,
      `navigation start -> \`${desktop.selector}\``,
    );
    if (desktop.browser_launch_ms != null) {
      push("Desktop browser launch", desktop.browser_launch_ms, "ms", 1, desktop.browser_launch_ms, desktop.browser_launch_ms, desktop.browser_launch_ms, "Chromium start-up, timed once");
    }
    if (desktop.working_set_mb?.median != null) {
      push(
        "Desktop Chromium working set",
        desktop.working_set_mb.median,
        "MB",
        desktop.working_set_mb.n,
        desktop.working_set_mb.median,
        desktop.working_set_mb.min,
        desktop.working_set_mb.max,
        "sum over the Chromium process tree, after shell ready",
      );
    }
  }

  const peer = report.peer;
  if (peer.skipped) {
    push("Peer CLI start", "SKIP", "ms", "-", "-", "-", "-", peer.skipped);
  } else {
    push(
      "Peer CLI start",
      peer.startup_ms.median,
      "ms",
      peer.startup_ms.n,
      peer.startup_ms.median,
      peer.startup_ms.min,
      peer.startup_ms.max,
      "`opencode --version` wall time",
    );
    if (peer.peak_mb?.median != null) {
      push(
        "Peer CLI peak working set",
        peer.peak_mb.median,
        "MB",
        peer.peak_mb.n,
        peer.peak_mb.median,
        peer.peak_mb.min,
        peer.peak_mb.max,
        "sampled peak of the spawned tree",
      );
    }
  }

  const bundle = report.bundle;
  if (!bundle.skipped) {
    push("Desktop bundle (total gz)", bundle.total_gz_mb, "MB", "-", "-", "-", "-", "from bundle-budget.json");
  }

  return [
    "| Metric | Value | Unit | n | median | min | max | Note |",
    "|---|---:|---|---:|---:|---:|---:|---|",
    ...rows,
  ].join("\n");
}

const CAVEATS = [
  "**Not apples to apples.** The desktop number is a GUI shell mount (HTML parse, module evaluation, React render, styles) in a browser; the peer number is a CLI process start that prints a version string. Neither is a superset of the other, so the two must not be read as \"X is N times faster\".",
  "**jsdom is not involved anywhere here.** Both metrics are real processes; nothing in this report comes from the vitest/jsdom environment, so these numbers are not comparable to unit-test timings.",
  "**The native Tauri build would be faster than the numbers reported for desktop.** This measures the web bundle served over HTTP by `vite preview` and loaded by headless Chromium. A packaged Tauri app serves assets from the local protocol in a native WebView2 window, avoiding HTTP, browser chrome start-up and Playwright's automation overhead. No native build was measured, so no native number is claimed.",
  "**Chromium start-up is excluded from the desktop samples.** The browser is launched once, timed separately, and reused; each sample is a fresh context (fresh renderer, empty HTTP cache) navigating to the same origin. A cold-machine \"double-click to visible window\" number would be larger and is not reported.",
  "**Memory is working set, not PSS.** Working sets double-count shared pages, so summing a process tree overstates unique memory. Desktop reports the simultaneous total after the shell settles; the peer reports a sampled peak of a short-lived tree, which can understate by at most one 25 ms polling interval. The two figures are collected by different samplers and are only order-of-magnitude comparable.",
  "**`tasklist` was not used for sub-second sampling.** A filtered `tasklist` call costs ~2 s and a full one 3-8 s on this host, which cannot sample a 1.7 s process; `PeakWorkingSetSize` from a single long-lived PowerShell sampler was used instead. Peak values therefore come from the kernel high-water mark, not from `tasklist`.",
  "**The bundle figure is a transfer size, not a runtime cost.** It is read from `bundle-budget.json`, not re-measured, and it is not comparable to either timing metric.",
  "**Unpinned, loaded host.** 4 vCPU / 8 GB, no CPU affinity, no isolation; medians of the requested run count are reported with min/max so the spread is visible. Numbers are only meaningful relative to this host at this time.",
];

function markdownReport(report) {
  const lines = [
    "# Desktop shell benchmark vs. the OpenCode CLI peer",
    "",
    `Generated by \`desktop/scripts/bench-desktop.mjs\` at ${report.host.measured_at}.`,
    "",
    "## Host",
    "",
    "| Field | Value |",
    "|---|---|",
    `| CPU | ${report.host.cpu_model} (${report.host.cpu_count} logical) |`,
    `| RAM | ${report.host.total_mem_mb} MB total, ${report.host.free_mem_mb} MB free at start |`,
    `| OS | ${report.host.os} |`,
    `| Node | ${report.host.node} |`,
    `| PowerShell | ${report.host.powershell ?? "n/a"} |`,
    `| Runs per metric | ${report.runs} |`,
    "",
    "## Results",
    "",
    markdownTable(report),
    "",
    "### Desktop samples (ms)",
    "",
    "```",
    report.desktop.skipped
      ? `SKIP: ${report.desktop.skipped}`
      : report.desktop.samples
          .map((sample, index) => `run ${index + 1}: ${round(sample.shellMs, 1)} ms via ${sample.method}`)
          .join("\n"),
    "```",
    "",
    "### Peer samples (ms)",
    "",
    "```",
    report.peer.skipped
      ? `SKIP: ${report.peer.skipped}`
      : report.peer.samples
          .map((sample, index) => `run ${index + 1}: ${round(sample.wallMs, 1)} ms, peak ${sample.rss?.peak_mb ?? "n/a"} MB`)
          .join("\n"),
    "```",
    "",
    "## Exact commands",
    "",
    "```bash",
    ...report.commands.map((command) => command),
    "```",
    "",
    "## Method",
    "",
    `- **Desktop shell ready** — \`${report.desktop.selector ?? SHELL_SELECTOR}\` is checked from inside the page; the reported value is \`performance.now()\` at the first frame the marker exists, i.e. milliseconds from that document's navigation start. If the marker never appears the script falls back to \`networkidle\` and labels the sample \`networkidle-fallback\`; no fallback occurred if every sample says \`selector\`.`,
    `- **Desktop memory** — one \`Get-CimInstance Win32_Process\` snapshot after a ${SETTLE_MS} ms settle, reduced to the Chromium images under this script's own process subtree.`,
    `- **Peer start** — wall time of \`${PEER_COMMAND}\` through the Windows \`cmd.exe\` shim, median of ${report.runs}.`,
    "- **Peer memory** — PowerShell sampler polling \`PeakWorkingSet64\` across the spawned tree every 25 ms until exit.",
    "- **Medians** — reported with n, min and max; a single sample list per metric is included above.",
    "",
    "## CAVEATS",
    "",
    ...CAVEATS.map((caveat) => `- ${caveat}`),
    "",
    "## Reproduce",
    "",
    "```bash",
    "cd desktop",
    `node scripts/bench-desktop.mjs --runs ${report.runs}`,
    "```",
    "",
    "Add `--json` to print the machine-readable report to stdout, `--skip-peer` to",
    "measure only the desktop shell, and `--runs N` (1-25) to change the sample count.",
    "",
  ];
  return lines.join("\n");
}

// ── entry point ────────────────────────────────────────────────────────────

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(
      "Usage: node scripts/bench-desktop.mjs [--runs N] [--json] [--skip-peer]\n" +
        "  --runs N      samples per metric (1-25, default 5)\n" +
        "  --json        print the report as JSON instead of a table\n" +
        "  --skip-peer   skip the OpenCode CLI peer metric",
    );
    return 0;
  }

  console.log(
    `[bench-desktop] desktop=${DESKTOP_ROOT} runs=${options.runs} skipPeer=${options.skipPeer}`,
  );

  const report = {
    schema_version: 1,
    generated_by: "node scripts/bench-desktop.mjs",
    runs: options.runs,
    host: hostInfo(),
    desktop: await measureDesktop(options.runs),
    peer: { skipped: options.skipPeer ? "--skip-peer given" : null },
    bundle: measureBundle(),
    selector: SHELL_SELECTOR,
    settle_ms: SETTLE_MS,
    commands: [
      "cd desktop",
      "npx vite build                                      # only when dist/ is missing; dist/ was reused for this run if sampled",
      "npx vite preview --port <free> --strictPort --bypass-lock --host 127.0.0.1",
      "chromium (Playwright, headless) -> http://127.0.0.1:<port>/",
      `${PEER_COMMAND}                                      # peer, via cmd.exe shim, ${options.runs}x`,
      "node scripts/check-bundle-budget.mjs measure         # refreshes bundle-budget.json (not run here)",
    ],
    caveats: CAVEATS,
  };

  if (!report.peer.skipped) {
    report.peer = await measurePeer(options.runs);
  }

  const table = markdownTable(report);
  report.markdown = markdownReport(report);

  mkdirSync(OUT_DIR, { recursive: true });
  const slug = report.host.measured_at.replace(/[:.]/g, "-");
  const jsonFile = join(OUT_DIR, `desktop-bench-${slug}.json`);
  const markdownFile = join(OUT_DIR, `desktop-bench-${slug}.md`);
  writeFileSync(jsonFile, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(markdownFile, report.markdown);

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("");
    console.log(table);
    if (report.desktop.skipped) console.log(`\n[bench-desktop] desktop SKIP: ${report.desktop.skipped}`);
    if (report.peer.skipped) console.log(`[bench-desktop] peer SKIP: ${report.peer.skipped}`);
    if (report.bundle.skipped) console.log(`[bench-desktop] bundle SKIP: ${report.bundle.skipped}`);
  }
  console.error(`[bench-desktop] wrote ${markdownFile}`);
  console.error(`[bench-desktop] wrote ${jsonFile}`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  try {
    const code = await main();
    process.exitCode = code ?? 0;
  } catch (error) {
    console.error(`[bench-desktop] FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}
