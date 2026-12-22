/**
 * `dirgha doctor` — environment diagnostics.
 *
 * Checks Node version (≥ 20), that cwd is a git repo, that `~/.dirgha/`
 * exists and is writable, which provider env vars are set, and whether
 * each configured provider's base endpoint is reachable (HEAD/GET with a
 * 3 s timeout). Prints a table by default; emits one JSON envelope line
 * (`{"ok":true,"data":{"checks":[...]}}`) when `--json` is passed.
 * Exit code 0 when every check passes, 1 if any fails.
 *
 * Pass `--strict` to fail on remote-auth/provider checks; by default
 * only local checks (node, git, disk-space, store writes, etc.)
 * affect the exit code. When a stack manifest is present in cwd, strict
 * stack checks (resolution, artifact content, refuseUnsigned, lock,
 * policy, control-plane) are added and gate the exit code in both modes.
 */

import { stat, access, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stdout } from "node:process";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { fail, isJsonFlag, emitJson, ok } from "../json.js";
import type { Subcommand } from "./index.js";
import { getDbTelemetry } from "../../state/db-telemetry.js";
import {
  findStackFiles,
  loadLockfile,
  loadModuleManifests,
  loadStackManifest,
  shippedModulesFile,
  shippedProfileFile,
  SHIPPED_PROFILES_DIR,
  SHIPPED_RELEASE_PUBLIC_KEY,
} from "../../stack/io.js";
import { doctorStackStrict } from "../../stack/doctor.js";
import { loadArtifactKey, loadArtifactKeyring } from "../../stack/artifacts.js";
import type { StackLockfile, StackManifest, StackModuleManifest } from "../../stack/types.js";

const DIRGHA_DIR = join(homedir(), ".dirgha");

type CheckStatus = "pass" | "fail" | "warn";

interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

interface ProviderProbe {
  env: string;
  label: string;
  healthUrl: string;
}

const PROVIDER_PROBES: ProviderProbe[] = [
  {
    env: "NVIDIA_API_KEY",
    label: "NVIDIA NIM",
    healthUrl: "https://integrate.api.nvidia.com/v1/models",
  },
  {
    env: "OPENROUTER_API_KEY",
    label: "OpenRouter",
    healthUrl: "https://openrouter.ai/api/v1/models",
  },
  {
    env: "ANTHROPIC_API_KEY",
    label: "Anthropic",
    healthUrl: "https://api.anthropic.com/v1/models",
  },
  {
    env: "OPENAI_API_KEY",
    label: "OpenAI",
    healthUrl: "https://api.openai.com/v1/models",
  },
  {
    env: "GEMINI_API_KEY",
    label: "Google AI",
    healthUrl: "https://generativelanguage.googleapis.com",
  },
];

const TIMEOUT_MS = 3_000;
const MIN_NODE_MAJOR = 20;

/** Check names that do not talk to a non-localhost network. */
const LOCAL_CHECK_NAMES = new Set([
  "node",
  "git",
  "dirgha-home",
  "terminal",
  "lsp",
  "cron",
  "disk-space",
  "session-store",
  "memory-store",
  "db-errors",
  "sqlite-vec",
  "kb_chunks",
  "Ollama",
  "llama.cpp",
]);

async function checkNode(): Promise<CheckResult> {
  const major = Number.parseInt(process.version.slice(1).split(".")[0], 10);
  if (Number.isNaN(major))
    return {
      name: "node",
      status: "fail",
      detail: `cannot parse ${process.version}`,
    };
  if (major < MIN_NODE_MAJOR)
    return {
      name: "node",
      status: "fail",
      detail: `${process.version} (need ≥ v${MIN_NODE_MAJOR})`,
    };
  return { name: "node", status: "pass", detail: process.version };
}

/**
 * Terminal compatibility — Ink raw-mode + ink-text-input on Windows
 * legacy console (cmd.exe / pre-2019 PowerShell) drops Backspace and
 * fights stdin handoff. Surface a warn when we detect that combo so
 * users can either upgrade to Windows Terminal or run with --readline
 * (DIRGHA_NO_INK=1) which avoids raw mode entirely.
 */
function checkTerminal(): CheckResult {
  if (process.platform !== "win32") {
    return {
      name: "terminal",
      status: "pass",
      detail: `${process.platform} · ${process.env.TERM ?? "unknown"}`,
    };
  }
  // WT_SESSION is set by Windows Terminal; ConEmuANSI by ConEmu/Cmder.
  // Both behave correctly with ink raw mode. Their absence on Windows
  // implies legacy cmd.exe or PowerShell ISE — known to break Backspace.
  const isModern =
    process.env["WT_SESSION"] ||
    process.env["ConEmuANSI"] === "ON" ||
    process.env["TERM_PROGRAM"] === "vscode";
  if (isModern) {
    return {
      name: "terminal",
      status: "pass",
      detail: "Windows · modern terminal detected",
    };
  }
  return {
    name: "terminal",
    status: "warn",
    detail:
      "Windows legacy console — Backspace / arrow keys may misfire. Run inside Windows Terminal, VS Code terminal, or set DIRGHA_NO_INK=1 for the readline fallback.",
  };
}

async function checkGit(cwd: string): Promise<CheckResult> {
  const info = await stat(join(cwd, ".git")).catch(() => undefined);
  if (info?.isDirectory()) return { name: "git", status: "pass", detail: cwd };
  return { name: "git", status: "warn", detail: "cwd is not a git repo" };
}

async function checkDirgaDir(): Promise<CheckResult> {
  const dir = join(homedir(), ".dirgha");
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  try {
    await access(dir, constants.W_OK);
    return { name: "dirgha-home", status: "pass", detail: dir };
  } catch {
    return {
      name: "dirgha-home",
      status: "fail",
      detail: `cannot write to ${dir}`,
    };
  }
}

interface LocalProbe {
  label: string;
  url: string;
}

const LOCAL_PROBES: LocalProbe[] = [
  { label: "Ollama", url: "http://localhost:11434/api/tags" },
  { label: "llama.cpp", url: "http://localhost:8080/v1/models" },
];

async function checkPlaywright(): Promise<CheckResult> {
  const cliRequire = createRequire(import.meta.url);
  try {
    cliRequire.resolve("playwright");
    return { name: "playwright", status: "pass", detail: "installed" };
  } catch {
    return {
      name: "playwright",
      status: "warn",
      detail:
        "not installed — browser tool will fail (run: npm install playwright && npx playwright install chromium)",
    };
  }
}

async function checkLsp(): Promise<CheckResult> {
  try {
    const { detectInstalledServers } = await import("../../lsp/detector.js");
    const installed = await detectInstalledServers();
    if (installed.length === 0) {
      return {
        name: "lsp",
        status: "warn",
        detail:
          "no language servers found — LSP tools will return errors (install typescript-language-server, pyright, rust-analyzer, etc.)",
      };
    }
    return {
      name: "lsp",
      status: "pass",
      detail: `${installed.length} server(s): ${installed.map((s: { id: string }) => s.id).join(", ")}`,
    };
  } catch {
    return { name: "lsp", status: "warn", detail: "LSP detector unavailable" };
  }
}

// ---------------------------------------------------------------------------
// New self-diagnostics (1.20.x hardening)
// ---------------------------------------------------------------------------

async function checkDiskSpace(): Promise<CheckResult> {
  try {
    const { statfs } = await import("node:fs/promises");
    const s = await statfs(DIRGHA_DIR);
    const freeMb = (s.bsize * s.bfree) / (1024 * 1024);
    if (freeMb >= 100) {
      return {
        name: "disk-space",
        status: "pass",
        detail: `${Math.round(freeMb)} MB free in ${DIRGHA_DIR}`,
      };
    }
    return {
      name: "disk-space",
      status: "fail",
      detail: `only ${Math.round(freeMb)} MB free — need >= 100 MB`,
    };
  } catch {
    const { statfsSync } = await import("node:fs");
    try {
      const s = statfsSync(DIRGHA_DIR);
      const freeMb = (s.bsize * s.bfree) / (1024 * 1024);
      if (freeMb >= 100) {
        return {
          name: "disk-space",
          status: "pass",
          detail: `${Math.round(freeMb)} MB free in ${DIRGHA_DIR}`,
        };
      }
      return {
        name: "disk-space",
        status: "fail",
        detail: `only ${Math.round(freeMb)} MB free — need >= 100 MB`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        name: "disk-space",
        status: "warn",
        detail: `cannot stat: ${msg}`,
      };
    }
  }
}

async function checkNetworkConnectivity(): Promise<CheckResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch("https://api.dirgha.ai/health", {
      method: "HEAD",
      signal: controller.signal,
    });
    clearTimeout(timer);
    return {
      name: "api.dirgha.ai",
      status: "pass",
      detail: `HEAD ${res.status}`,
    };
  } catch (err) {
    clearTimeout(timer);
    const msg = err instanceof Error ? err.message : String(err);
    // Remote probe: warn like the provider probes. An offline host must
    // still be able to pass `doctor --strict` on a good local stack.
    return {
      name: "api.dirgha.ai",
      status: "warn",
      detail: `unreachable (remote probe): ${msg}`,
    };
  }
}

async function checkDbTelemetry(): Promise<CheckResult> {
  try {
    const data = getDbTelemetry();
    if (data.failedWrites === 0) {
      return {
        name: "db-errors",
        status: "pass",
        detail: `${data.totalWrites} write(s), 0 failures`,
      };
    }
    const detail =
      `${data.failedWrites} / ${data.totalWrites} failures` +
      (data.lastError
        ? ` (last: ${data.lastErrorTime}: ${data.lastError.slice(0, 80)})`
        : "");
    return {
      name: "db-errors",
      status: data.failedWrites >= 10 ? "fail" : "warn",
      detail,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: "db-errors",
      status: "warn",
      detail: `cannot read: ${msg}`,
    };
  }
}

async function checkSessionStore(): Promise<CheckResult> {
  try {
    const { createSessionStore } = await import("../../context/session.js");
    const store = createSessionStore({
      directory: join(DIRGHA_DIR, "sessions"),
    });
    const testId = "doctor-probe";
    const session = await store.create(testId);
    await session.append({
      type: "system",
      ts: new Date().toISOString(),
      event: "doctor-probe",
      data: {},
    });
    return {
      name: "session-store",
      status: "pass",
      detail: `writable (${join(DIRGHA_DIR, "sessions")})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: "session-store",
      status: "fail",
      detail: `unwritable: ${msg}`,
    };
  }
}

async function checkMemoryStore(): Promise<CheckResult> {
  try {
    const { createMemoryStore } = await import("../../context/memory.js");
    const store = createMemoryStore({
      directory: join(DIRGHA_DIR, "memory"),
      useFtsIndex: false,
    });
    // One-shot legacy cleanup: prior versions wrote doctor-probe-<ts> on
    // every doctor run, accumulating in the memory store. Remove any such
    // stale entries (id starts with "doctor-probe-" and is followed by
    // digits). Best-effort — failures are silent.
    try {
      const all = await store.listTrusted();
      for (const m of all) {
        if (/^doctor-probe-\d+/.test(m.id)) {
          await store.remove(m.id).catch(() => {});
        }
      }
    } catch {
      /* best-effort sweep */
    }

    await store.upsert({
      id: "doctor-probe",
      type: "user",
      name: "doctor-probe",
      description: "Temporary probe from dirgha doctor",
      body: "probe",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await store.remove("doctor-probe");
    return {
      name: "memory-store",
      status: "pass",
      detail: `writable (${join(DIRGHA_DIR, "memory")})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: "memory-store",
      status: "fail",
      detail: `unwritable: ${msg}`,
    };
  }
}

async function checkAllProviderAuth(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const probe of PROVIDER_PROBES) {
    const envPresent = Boolean(process.env[probe.env]);
    if (!envPresent) {
      results.push({
        name: probe.label,
        status: "warn",
        detail: `${probe.env} unset (skip auth check)`,
      });
      continue;
    }
    // Do a HEAD/GET to the provider's health URL as a token-validity test.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(probe.healthUrl, {
        method: "GET",
        signal: controller.signal,
        headers: { authorization: `Bearer ${process.env[probe.env]}` },
      });
      clearTimeout(timer);
      if (res.status === 200 || res.status === 401) {
        // 401 = key is wrong but endpoint is reachable; 200 = key valid.
        const authOk = res.status !== 401;
        results.push({
          name: probe.label,
          status: authOk ? "pass" : "fail",
          detail: authOk
            ? `auth valid (${res.status})`
            : `invalid API key (401)`,
        });
      } else {
        results.push({
          name: probe.label,
          status: "warn",
          detail: `HTTP ${res.status}`,
        });
      }
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        name: probe.label,
        status: "warn",
        detail: `unreachable: ${msg}`,
      });
    }
  }
  return results;
}

async function checkCron(): Promise<CheckResult> {
  const cronPath = join(homedir(), ".dirgha", "cron", "jobs.json");
  try {
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(cronPath, "utf8");
    const jobs = JSON.parse(raw);
    const count = Array.isArray(jobs) ? jobs.length : 0;
    return {
      name: "cron",
      status: "pass",
      detail: `${count} job(s) scheduled at ${cronPath}`,
    };
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { name: "cron", status: "pass", detail: "no jobs scheduled yet" };
    }
    return {
      name: "cron",
      status: "warn",
      detail: `cron file unreadable: ${err?.message}`,
    };
  }
}

async function checkVecExtension(): Promise<CheckResult> {
  try {
    const { openDb, waitForDeferredInit } = await import("../../state/db.js");
    const { vecVersion } = await import("../../state/vec.js");
    const db = openDb();
    await waitForDeferredInit();
    const version = vecVersion(db);
    if (version) {
      return {
        name: "sqlite-vec",
        status: "pass",
        detail: `v${version} loaded`,
      };
    }
  } catch {
    /* extension not available */
  }
  return {
    name: "sqlite-vec",
    status: "warn",
    detail: "vec extension not loaded (vector search disabled, optional)",
  };
}

/**
 * Reports the count of memory + KB chunks indexed in SQLite plus the
 * timestamp of the most recent sync. The index is derived from
 * ~/.dirgha/memory/*.md and ~/.dirgha/knowledge/*.md and is rebuilt
 * automatically on first openDb() per process — see sync-index.ts.
 */
async function checkKbChunks(): Promise<CheckResult> {
  try {
    const { openDb } = await import("../../state/db.js");
    const { getKbChunkStats } = await import("../../state/sync-index.js");
    const db = openDb();
    const stats = getKbChunkStats(db);
    const synced = stats.latestSync
      ? new Date(stats.latestSync).toISOString()
      : "never";
    if (stats.count === 0) {
      return {
        name: "kb_chunks",
        status: "warn",
        detail: `0 indexed (no markdown files in ~/.dirgha/memory or ~/.dirgha/knowledge)`,
      };
    }
    return {
      name: "kb_chunks",
      status: "pass",
      detail: `${stats.count} indexed (synced ${synced})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: "kb_chunks",
      status: "warn",
      detail: `cannot read index: ${msg}`,
    };
  }
}

async function probeLocal(p: LocalProbe): Promise<CheckResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(p.url, {
      method: "GET",
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.status === 200)
      return { name: p.label, status: "pass", detail: `${p.url} (200)` };
    return {
      name: p.label,
      status: "warn",
      detail: `${p.url} (HTTP ${res.status})`,
    };
  } catch {
    clearTimeout(timer);
    return { name: p.label, status: "warn", detail: `${p.url} not running` };
  }
}

/**
 * Stack checks, only when a stack manifest is present in `cwd`
 * (`dirgha.stack.json|yaml|yml` discovered by convention). Runs the strict
 * stack doctor: resolution, artifact content digests recomputed from bytes,
 * refuseUnsigned enforcement, lock drift, stale policy and control-plane
 * reachability. Trusted keys come from `DIRGHA_STACK_KEYRING` when set;
 * without keys, content digests still gate (signatures warn).
 */
async function checkStackStrict(cwd: string): Promise<CheckResult[]> {
  const found = await findStackFiles(cwd);
  const fail = (detail: string): CheckResult[] => [{ name: "stack", status: "fail", detail }];
  let manifestPath = found.manifestPath;
  let modulesPath = found.modulesPath;
  let lock: StackLockfile | undefined;
  if (!manifestPath && found.lockPath) {
    // Stranger path: `stack up --profile solo` from a bare directory writes
    // only the lock here; locate the shipped profile it was brought up with.
    try {
      lock = await loadLockfile(found.lockPath);
      manifestPath = await shippedProfileFile(lock.profile);
    } catch (error) {
      return fail(`stack files unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!manifestPath) return [];
  if (!modulesPath) modulesPath = await shippedModulesFile();
  if (!modulesPath) {
    return fail(
      `stack manifest found at ${manifestPath} but no module registry (modules.json/modules.yaml) was found`,
    );
  }
  let manifest: StackManifest;
  let modules: StackModuleManifest[];
  try {
    manifest = await loadStackManifest(manifestPath);
    modules = await loadModuleManifests(modulesPath);
    if (!lock && found.lockPath) lock = await loadLockfile(found.lockPath);
  } catch (error) {
    return fail(`stack files unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  let keys;
  const keyringPath = process.env.DIRGHA_STACK_KEYRING;
  if (keyringPath) {
    try {
      keys = await loadArtifactKeyring(resolve(cwd, keyringPath));
    } catch (error) {
      return fail(
        `stack artifact keyring unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!keys && dirname(modulesPath) === SHIPPED_PROFILES_DIR) {
    const refs = new Set(
      modules.map((m) => (m.artifact.signature ? m.artifact.signatureRef : undefined)).filter(Boolean),
    );
    if (refs.size === 1) {
      try {
        keys = { [refs.values().next().value as string]: await loadArtifactKey(SHIPPED_RELEASE_PUBLIC_KEY) };
      } catch {
        keys = undefined;
      }
    }
  }
  const report = await doctorStackStrict(manifest, modules, {
    registryDir: dirname(modulesPath),
    ...(keys ? { keys } : {}),
    ...(lock ? { lock } : {}),
  });
  return report.checks.map((check) => ({
    name: check.name,
    status: check.status,
    detail: check.detail,
  }));
}

// ---------------------------------------------------------------------------
// Human-readable summary (same contract as `bin/dirgha.mjs`: STATUS,
// DIAGNOSIS, CHECKS with `fix:` lines, NEXT STEPS).
//
// This path is reached with `--v1` and with `--strict` in a stack directory,
// i.e. exactly the invocations where the launcher hands off to the TypeScript
// subcommand. `--json` is untouched: the envelope keeps one check object per
// check with exactly `{name,status,detail}`.
// ---------------------------------------------------------------------------

/** Minimal ANSI palette — no dependency, opt-in via `color`. */
const DOCTOR_ANSI = {
  green: [32, 39],
  red: [31, 39],
  yellow: [33, 39],
} as const;

type DoctorColor = keyof typeof DOCTOR_ANSI;

function paint(color: boolean, name: DoctorColor, text: string): string {
  if (!color) return text;
  const [open, close] = DOCTOR_ANSI[name];
  return `\u001b[${open}m${text}\u001b[${close}m`;
}

/** Terminal status token: the raw check status in upper case. */
function humanStatus(status: CheckStatus): "PASS" | "FAIL" | "WARN" {
  return status === "pass" ? "PASS" : status === "fail" ? "FAIL" : "WARN";
}

function humanStatusColor(token: string): DoctorColor {
  if (token === "PASS") return "green";
  if (token === "FAIL") return "red";
  return "yellow";
}

/**
 * The exact command that clears a non-passing check. Human output only —
 * never part of the `--json` payload, so the envelope stays byte-compatible.
 */
const CHECK_REMEDIATION: Record<string, string> = {
  node: "Install Node ≥ 20 (https://nodejs.org), then: dirgha doctor",
  git: "Run inside a git repository, or `git init` first (informational, never gating)",
  "dirgha-home": "Fix ownership/permissions on ~/.dirgha, then: dirgha doctor",
  terminal: "Use Windows Terminal or the VS Code terminal, or set DIRGHA_NO_INK=1 for the readline fallback",
  playwright: "Run: npm install playwright && npx playwright install chromium",
  lsp: "Install a language server for your language, or ignore — LSP is optional",
  "disk-space": "Free at least 100 MB under ~/.dirgha, then: dirgha doctor",
  "session-store": "Check write access under ~/.dirgha/sessions, then: dirgha setup --features",
  "memory-store": "Check write access under ~/.dirgha/memory, then: dirgha setup --features",
  "api.dirgha.ai": "Check your network or proxy settings (remote probe, advisory unless --strict)",
  "db-errors": "Run: dirgha setup --features (repairs the SQLite store), then: dirgha doctor",
  "sqlite-vec": "Optional: vector search stays disabled until the extension loads",
  kb_chunks: "Add markdown to ~/.dirgha/memory or ~/.dirgha/knowledge, then re-run: dirgha doctor",
  cron: "Check that ~/.dirgha/cron/jobs.json is valid JSON, then re-run: dirgha doctor",
  Ollama: "Start the local server, or ignore — local models are optional",
  "llama.cpp": "Start the local server, or ignore — local models are optional",
  stack: "Fix the stack manifest/artifact issue above, then: dirgha doctor --strict",
};

/** Provider probes have one remediation shape: set the key, then re-check. */
for (const probe of PROVIDER_PROBES) {
  CHECK_REMEDIATION[probe.label] =
    `Run: dirgha keys set ${probe.env} <key>, then: dirgha doctor --strict`;
}

/** The `fix:` line for a check, or undefined when it already passes. */
export function checkRemediation(result: CheckResult): string | undefined {
  if (result.status === "pass") return undefined;
  if (result.name.startsWith("stack.")) return CHECK_REMEDIATION.stack;
  return CHECK_REMEDIATION[result.name];
}

/** True when this check's failure changes the exit code. */
function isGatingFailure(result: CheckResult, strict: boolean): boolean {
  if (result.status !== "fail") return false;
  return (
    strict ||
    LOCAL_CHECK_NAMES.has(result.name) ||
    result.name === "stack" ||
    result.name.startsWith("stack.")
  );
}

export interface DoctorVerdict {
  status: "HEALTHY" | "READY" | "DEGRADED";
  diagnosis: string;
  /** 0 healthy/ready, 1 degraded — the same value `run()` returns. */
  exitCode: 0 | 1;
}

/**
 * One verdict for the exit code and the printed summary, so a reader never
 * sees `STATUS DEGRADED` next to exit 0 (or the reverse).
 */
export function doctorVerdict(
  results: CheckResult[],
  options: { strict?: boolean } = {},
): DoctorVerdict {
  const strict = options.strict === true;
  const gating = results.filter((r) => isGatingFailure(r, strict));
  const advisory = results.filter(
    (r) => r.status === "fail" && !isGatingFailure(r, strict),
  );
  const warned = results.filter((r) => r.status === "warn");
  if (gating.length > 0) {
    const names = gating.map((r) => r.name).join(", ");
    return {
      status: "DEGRADED",
      diagnosis: `Failed check(s): ${names}. Fix each FAIL below, then re-run: dirgha doctor${strict ? " --strict" : ""}`,
      exitCode: 1,
    };
  }
  if (advisory.length > 0) {
    return {
      status: "READY",
      diagnosis: `No gating check failed; ${advisory.length} remote check(s) failed and stay advisory without --strict`,
      exitCode: 0,
    };
  }
  if (warned.length > 0) {
    return {
      status: "READY",
      diagnosis: `All gating checks passed; ${warned.length} optional check(s) did not pass (advisory, never gating)`,
      exitCode: 0,
    };
  }
  return {
    status: "HEALTHY",
    diagnosis: `All ${results.length} check(s) passed`,
    exitCode: 0,
  };
}

/**
 * Render the diagnostic for a person reading a terminal, in the same shape
 * the launcher uses: verdict, diagnosis, one line per check with a `fix:`
 * line when something needs doing, then the next commands.
 *
 * Deterministic: no timing, no host name, no colour unless `color` is true.
 */
export function renderDoctorHumanReport(
  results: CheckResult[],
  options: { color?: boolean; strict?: boolean } = {},
): string {
  const color = options.color === true;
  const verdict = doctorVerdict(results, { strict: options.strict === true });
  const nameWidth = results.reduce((w, r) => Math.max(w, r.name.length), 0);
  const tokenWidth = results.reduce((w, r) => Math.max(w, humanStatus(r.status).length), 0);

  const lines: string[] = [];
  lines.push("Dirgha doctor");
  lines.push("");
  lines.push(`  STATUS     ${paint(color, humanStatusColor(verdict.status === "DEGRADED" ? "FAIL" : "PASS"), verdict.status)}`);
  lines.push(`  DIAGNOSIS  ${verdict.diagnosis}`);
  lines.push("");
  lines.push("  CHECKS");
  for (const result of results) {
    const token = humanStatus(result.status);
    lines.push(
      `    ${paint(color, humanStatusColor(token), token.padEnd(tokenWidth))}  ${result.name.padEnd(nameWidth)}  ${result.detail}`,
    );
    const remediation = checkRemediation(result);
    if (remediation) {
      lines.push(
        `    ${" ".repeat(tokenWidth)}  ${" ".repeat(nameWidth)}  fix: ${remediation}`,
      );
    }
  }
  lines.push("");
  lines.push("  NEXT STEPS");
  const nextSteps =
    verdict.status === "DEGRADED"
      ? [
          `Fix the FAIL check above, then re-run: dirgha doctor${options.strict === true ? " --strict" : ""}`,
          "Run the offline proof with no build step: dirgha demo",
        ]
      : verdict.status === "READY"
        ? [
            "Run the offline proof with no build step: dirgha demo",
            options.strict === true
              ? "Start a session: dirgha"
              : "Re-run with the strict gate: dirgha doctor --strict",
          ]
        : [
            "Run the offline proof with no build step: dirgha demo",
            "Add a provider key, then start a session: dirgha keys set OPENROUTER_API_KEY <key> && dirgha",
          ];
  nextSteps.forEach((step, index) => {
    lines.push(`    ${index + 1}. ${step}`);
  });
  lines.push("");
  lines.push("  Machine-readable report: dirgha doctor --json");
  return lines.join("\n") + "\n";
}



export const doctorSubcommand: Subcommand = {
  name: "doctor",
  description:
    "Environment diagnostics (node, git, providers). Pass --strict to gate on remote auth.",
  async run(argv, ctx): Promise<number> {
    if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      stdout.write(
        "usage: dirgha doctor [--json] [--strict] [--send-crash-report]\n" +
          "  Environment diagnostics (node, git, providers, probes). --json emits one JSON envelope line;\n" +
          "  --strict also gates the exit code on remote-auth checks (the git-repo\n" +
          "  check is informational and never gates --strict). When a stack\n" +
          "  manifest (dirgha.stack.json|yaml) is present, stack checks are added:\n" +
          "  resolution, artifact content digests, refuseUnsigned, lock drift,\n" +
          "  stale policy and control-plane reachability (keys via DIRGHA_STACK_KEYRING).\n",
      );
      return 0;
    }
    // CI-6b: --send-crash-report builds a sanitised bundle of doctor
    // output + audit log tail + recent error, shows the user a preview,
    // and only sends with explicit consent.
    if (argv.includes("--send-crash-report")) {
      const { runCrashReport } =
        await import("../../telemetry/crash-report.js");
      return runCrashReport({ argv });
    }

    const json = isJsonFlag(argv);
    const cwd = resolve(ctx?.cwd ?? process.cwd());
    const results: CheckResult[] = [];
    try {

    results.push(await checkNode());
    results.push(await checkGit(cwd));
    results.push(await checkDirgaDir());
    results.push(checkTerminal());

    // Provider auth (with token validity check, skip if no key)
    const authResults = await checkAllProviderAuth();
    results.push(...authResults);

    const locals = await Promise.all(LOCAL_PROBES.map(probeLocal));
    results.push(...locals);

    results.push(await checkPlaywright());
    results.push(await checkLsp());
    results.push(await checkCron());

    // sqlite-vec extension status
    results.push(await checkVecExtension());
    // Markdown → SQLite index status (Sprint 6 — sync-index.ts)
    results.push(await checkKbChunks());

    // New self-diagnostics
    results.push(await checkDiskSpace());
    results.push(await checkSessionStore());
    results.push(await checkMemoryStore());
    results.push(await checkNetworkConnectivity());
    results.push(await checkDbTelemetry());

    // Stack checks run only when a stack manifest is present; a broken
    // stack fails doctor in both modes (it would refuse to start).
    results.push(
      ...(await checkStackStrict(cwd).catch((error: unknown) => [
        {
          name: "stack",
          status: "fail" as const,
          detail: `stack diagnostics failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      ])),
    );

    } catch (err) {
      // JSON mode reports failures through the envelope; the human path
      // keeps the historical throw-to-main behaviour (exit 1).
      if (!json) throw err;
      emitJson(
        fail("INTERNAL", err instanceof Error ? err.message : String(err)),
      );
      return 1;
    }

    const strict = argv.includes("--strict");
    // One verdict drives both the printed STATUS and the exit code, so a
    // reader never sees `STATUS DEGRADED` next to exit 0.
    const verdict = doctorVerdict(results, { strict });
    if (json) emitJson(ok({ checks: results }));
    else
      stdout.write(
        renderDoctorHumanReport(results, {
          strict,
          color: process.stdout.isTTY === true && !process.env.NO_COLOR,
        }),
      );
    return verdict.exitCode;
  },
};
