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
import { constants, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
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
  SHIPPED_ARTIFACT_KEYRING,
} from "../../stack/io.js";
import { doctorStackStrict } from "../../stack/doctor.js";
import { loadArtifactKeyring } from "../../stack/artifacts.js";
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
      // Probe writability, not the user's opt-in: memory writes are off by
      // default, so the default policy would fail this check on a healthy install.
      policy: { writes: true, redact: true },
    });
    // One-shot legacy cleanup: prior versions wrote doctor-probe-<ts> on
    // every doctor run, accumulating in the memory store. Remove any such
    // stale entries (id starts with "doctor-probe-" and is followed by
    // digits). Best-effort — failures are silent.
    try {
      const all = await store.listTrusted();
      for (const m of all) {
        if (/^doctor-probe(-\d+)?$/.test(m.id)) {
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
      modules
        .map((m) => (m.artifact.signature ? m.artifact.signatureRef : undefined))
        .filter((ref): ref is string => typeof ref === "string"),
    );
    if (refs.size > 0) {
      try {
        const keyring = await loadArtifactKeyring(SHIPPED_ARTIFACT_KEYRING);
        const shipped: Record<string, string> = {};
        for (const ref of refs) {
          const key = keyring[ref];
          if (!key) throw new Error(`missing shipped key for ${ref}`);
          shipped[ref] = key;
        }
        keys = shipped;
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
// Human-readable summary (same contract as `bin/dirgha.mjs`: one plain
// verdict, then model provider, policy gate, tools and workspace with the
// exact one-line fix for anything missing or broken; raw checks behind
// `--verbose`).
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

/** Provider probe label → the env var `dirgha keys set` expects. */
const PROVIDER_ENV_BY_LABEL: Record<string, string> = {
  "NVIDIA NIM": "NVIDIA_API_KEY",
  OpenRouter: "OPENROUTER_API_KEY",
  Anthropic: "ANTHROPIC_API_KEY",
  OpenAI: "OPENAI_API_KEY",
  "Google AI": "GEMINI_API_KEY",
};

/** Display names for provider ids found in keys.json, keypool.json or env. */
const PROVIDER_DISPLAY: Record<string, string> = {
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  google: "Google Gemini",
  "nvidia-nim": "NVIDIA NIM",
  nvidia: "NVIDIA NIM",
  deepseek: "DeepSeek",
  groq: "Groq",
  mistral: "Mistral",
  fireworks: "Fireworks AI",
  together: "Together AI",
  xai: "xAI",
  cerebras: "Cerebras",
  deepinfra: "DeepInfra",
  perplexity: "Perplexity",
  cohere: "Cohere",
  kimi: "Kimi (Moonshot)",
  zai: "Z.AI / GLM",
  glm: "Z.AI / GLM",
};

const PROVIDER_ENV_ORDER: ReadonlyArray<readonly [string, string]> = [
  ["OPENROUTER_API_KEY", "openrouter"],
  ["ANTHROPIC_API_KEY", "anthropic"],
  ["OPENAI_API_KEY", "openai"],
  ["GEMINI_API_KEY", "gemini"],
  ["GOOGLE_API_KEY", "gemini"],
  ["NVIDIA_API_KEY", "nvidia-nim"],
  ["DEEPSEEK_API_KEY", "deepseek"],
  ["GROQ_API_KEY", "groq"],
  ["MISTRAL_API_KEY", "mistral"],
  ["FIREWORKS_API_KEY", "fireworks"],
  ["TOGETHER_API_KEY", "together"],
  ["XAI_API_KEY", "xai"],
  ["CEREBRAS_API_KEY", "cerebras"],
  ["DEEPINFRA_API_KEY", "deepinfra"],
  ["PERPLEXITY_API_KEY", "perplexity"],
  ["COHERE_API_KEY", "cohere"],
  ["KIMI_API_KEY", "kimi"],
  ["ZAI_API_KEY", "zai"],
  ["GLM_API_KEY", "zai"],
];

function providerDisplayName(id: string): string {
  const key = id.toLowerCase().replace(/_api_key$/, "");
  return PROVIDER_DISPLAY[key] ?? key;
}

/**
 * Providers configured in env, keys.json or keypool.json. The extended
 * doctor probes five hosted providers; this keeps the summary honest for
 * every provider `dirgha keys set` accepts.
 */
function detectConfiguredProviders(): string[] {
  const ids = new Set<string>();
  const readStore = (name: string, pool: boolean): void => {
    try {
      const parsed = JSON.parse(
        readFileSync(join(homedir(), ".dirgha", name), "utf8"),
      ) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return;
      for (const [key, val] of Object.entries(parsed)) {
        const present = pool
          ? Array.isArray(val) &&
            val.some(
              (entry) =>
                entry !== null &&
                typeof entry === "object" &&
                typeof (entry as { value?: unknown }).value === "string" &&
                (entry as { value: string }).value.trim().length > 0,
            )
          : typeof val === "string" && val.trim().length > 0;
        if (present) ids.add(key.toLowerCase().replace(/_api_key$/, ""));
      }
    } catch {
      // no store yet
    }
  };
  readStore("keys.json", false);
  readStore("keypool.json", true);
  for (const [envName, id] of PROVIDER_ENV_ORDER) {
    if (process.env[envName] && process.env[envName]!.trim().length > 0) ids.add(id);
  }
  const names = new Set<string>();
  for (const id of ids) names.add(providerDisplayName(id));
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}

const LOCAL_MODEL_LABELS = new Set(["Ollama", "llama.cpp"]);

const TOOL_CHECK_NAMES = new Set([
  "node",
  "terminal",
  "playwright",
  "lsp",
  "cron",
  "sqlite-vec",
  "kb_chunks",
  "session-store",
  "memory-store",
  "db-errors",
]);

const WORKSPACE_CHECK_NAMES = new Set(["git", "dirgha-home", "disk-space"]);

interface HumanIssue {
  text: string;
  fix?: string;
  blocking: boolean;
}

interface HumanGroup {
  value: string;
  issue: boolean;
  blocking: boolean;
  fix?: string;
}

function formatNameList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function modelProviderGroup(
  results: CheckResult[],
  strict: boolean,
  configuredProviders: string[],
): HumanGroup {
  const connected: string[] = [];
  const issues: HumanIssue[] = [];
  for (const result of results) {
    const env = PROVIDER_ENV_BY_LABEL[result.name];
    if (env) {
      if (result.status === "pass") {
        connected.push(result.name);
      } else if (result.status === "fail") {
        const fix = `dirgha keys set ${env} <key>`;
        issues.push({
          text: `${result.name} key rejected — run: ${fix}`,
          fix,
          blocking: isGatingFailure(result, strict),
        });
      } else if (result.status === "warn" && !/unset/i.test(result.detail)) {
        issues.push({
          text: `${result.name} unavailable — check your network or key, then run: dirgha doctor`,
          fix: "dirgha doctor",
          blocking: false,
        });
      }
      continue;
    }
    if (LOCAL_MODEL_LABELS.has(result.name) && result.status === "pass") {
      connected.push(`${result.name} (local)`);
    }
  }
  if (issues.length > 0) {
    const first = issues[0]!;
    const prefix = connected.length > 0 ? `${formatNameList(connected)} connected; ` : "";
    return {
      value: `${prefix}${first.text}`,
      issue: true,
      blocking: issues.some((issue) => issue.blocking),
      ...(first.fix ? { fix: first.fix } : {}),
    };
  }
  if (connected.length > 0) {
    return { value: `${formatNameList(connected)} connected`, issue: false, blocking: false };
  }
  if (configuredProviders.length > 0) {
    return { value: `${formatNameList(configuredProviders)} connected`, issue: false, blocking: false };
  }
  const fix = "dirgha keys set OPENROUTER_API_KEY <key>";
  return {
    value: `No model provider connected — run: ${fix}`,
    issue: true,
    blocking: false,
    fix,
  };
}

function policyGateGroup(results: CheckResult[], strict: boolean, gatePresent: boolean): HumanGroup {
  const stackChecks = results.filter((r) => r.name === "stack" || r.name.startsWith("stack."));
  if (stackChecks.length > 0) {
    const failed = stackChecks.filter((r) => r.status === "fail");
    if (failed.length > 0) {
      const fix = "dirgha doctor --strict --verbose";
      return {
        value: `Not working — run: ${fix}`,
        issue: true,
        blocking: failed.some((r) => isGatingFailure(r, strict)),
        fix,
      };
    }
    return { value: "On", issue: false, blocking: false };
  }
  if (!gatePresent) {
    const fix = "npm install -g @dirgha/code";
    return { value: `Not working — run: ${fix}`, issue: true, blocking: true, fix };
  }
  return { value: "On", issue: false, blocking: false };
}

function toolsGroup(results: CheckResult[], strict: boolean): HumanGroup {
  const blockingIssues: HumanIssue[] = [];
  const otherIssues: HumanIssue[] = [];
  for (const result of results) {
    if (!TOOL_CHECK_NAMES.has(result.name) || result.status === "pass") continue;
    const blocking = isGatingFailure(result, strict);
    let text: string | undefined;
    let fix: string | undefined;
    switch (result.name) {
      case "node":
        text = "Not working — Node 20 or later is required (install from nodejs.org)";
        break;
      case "session-store":
        text = "Not working — cannot save sessions; check write access to ~/.dirgha/sessions";
        fix = "dirgha setup --features";
        break;
      case "memory-store":
        text = "Not working — cannot save memory; check write access to ~/.dirgha/memory";
        fix = "dirgha setup --features";
        break;
      case "db-errors":
        text =
          result.status === "fail"
            ? "Not working — cannot save data; run: dirgha setup --features"
            : "Some saves failed — run: dirgha setup --features";
        fix = "dirgha setup --features";
        break;
      case "terminal":
        text = "Legacy console — use Windows Terminal or set DIRGHA_NO_INK=1";
        fix = "set DIRGHA_NO_INK=1";
        break;
      case "cron":
        text = "Cron file unreadable — check ~/.dirgha/cron/jobs.json";
        break;
      default:
        // playwright, lsp, sqlite-vec and kb_chunks are optional extras: verbose only.
        continue;
    }
    if (!text) continue;
    const issue: HumanIssue = { text, blocking, ...(fix ? { fix } : {}) };
    if (blocking) blockingIssues.push(issue);
    else otherIssues.push(issue);
  }
  const first = blockingIssues[0] ?? otherIssues[0];
  if (first) {
    return {
      value: first.text,
      issue: true,
      blocking: blockingIssues.length > 0,
      ...(first.fix ? { fix: first.fix } : {}),
    };
  }
  return { value: "Available", issue: false, blocking: false };
}

function workspaceGroup(results: CheckResult[], strict: boolean): HumanGroup {
  const blockingIssues: HumanIssue[] = [];
  const otherIssues: HumanIssue[] = [];
  for (const result of results) {
    if (!WORKSPACE_CHECK_NAMES.has(result.name) || result.status === "pass") continue;
    const blocking = isGatingFailure(result, strict);
    let text: string | undefined;
    let fix: string | undefined;
    switch (result.name) {
      case "dirgha-home":
        text = "Not working — cannot write to ~/.dirgha; check permissions on ~/.dirgha";
        break;
      case "disk-space":
        text =
          result.status === "fail"
            ? "Not working — low disk space; free at least 100 MB under ~/.dirgha"
            : "Cannot check disk space — check ~/.dirgha";
        break;
      case "git":
        text = "No git repository in this folder — run: git init";
        fix = "git init";
        break;
      default:
        continue;
    }
    if (!text) continue;
    const issue: HumanIssue = { text, blocking, ...(fix ? { fix } : {}) };
    if (blocking) blockingIssues.push(issue);
    else otherIssues.push(issue);
  }
  const first = blockingIssues[0] ?? otherIssues[0];
  if (first) {
    return {
      value: first.text,
      issue: true,
      blocking: blockingIssues.length > 0,
      ...(first.fix ? { fix: first.fix } : {}),
    };
  }
  return { value: "Ready", issue: false, blocking: false };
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
 * the launcher uses: one plain verdict, then model provider, policy gate,
 * tools and workspace with the exact one-line fix for anything missing or
 * broken. Raw checks and their details are shown only with `--verbose`.
 *
 * Deterministic: no timing, no host name, no colour unless `color` is true.
 */
export function renderDoctorHumanReport(
  results: CheckResult[],
  options: {
    color?: boolean;
    strict?: boolean;
    verbose?: boolean;
    gatePresent?: boolean;
    configuredProviders?: string[];
  } = {},
): string {
  const color = options.color === true;
  const strict = options.strict === true;
  const verbose = options.verbose === true;
  const gatePresent = options.gatePresent !== false;
  const configuredProviders = options.configuredProviders ?? detectConfiguredProviders();
  const verdict = doctorVerdict(results, { strict });

  const groups = [
    { label: "Model provider", group: modelProviderGroup(results, strict, configuredProviders) },
    { label: "Policy gate", group: policyGateGroup(results, strict, gatePresent) },
    { label: "Tools", group: toolsGroup(results, strict) },
    { label: "Workspace", group: workspaceGroup(results, strict) },
  ];
  const blocking = verdict.exitCode === 1 || groups.some((entry) => entry.group.blocking);
  const issueCount = groups.filter((entry) => entry.group.issue).length;

  let verdictLabel: string;
  let verdictColor: DoctorColor;
  let sentence: string;
  if (blocking) {
    verdictLabel = "Not ready";
    verdictColor = "red";
    sentence = `Dirgha cannot run until the ${issueCount === 1 ? "problem" : "problems"} below ${issueCount === 1 ? "is" : "are"} fixed.`;
  } else if (issueCount > 0) {
    verdictLabel = `Ready, with ${issueCount} ${issueCount === 1 ? "thing" : "things"} to fix`;
    verdictColor = "yellow";
    sentence = `Dirgha is installed, but ${issueCount} setup ${issueCount === 1 ? "step" : "steps"} still ${issueCount === 1 ? "needs" : "need"} fixing.`;
  } else {
    verdictLabel = "Ready";
    verdictColor = "green";
    sentence = "Dirgha is set up and you can start working.";
  }

  const firstBlocking = groups.find((entry) => entry.group.blocking);
  const firstIssue = groups.find((entry) => entry.group.issue);
  const nextCommand = blocking
    ? firstBlocking?.group.fix ?? "dirgha doctor"
    : issueCount > 0
      ? firstIssue?.group.fix ?? "dirgha doctor"
      : "dirgha";

  const labelWidth = "Model provider".length;
  const lines: string[] = [];
  lines.push(`${paint(color, verdictColor, verdictLabel)} — ${sentence}`);
  lines.push("");
  for (const entry of groups) {
    lines.push(`  ${entry.label.padEnd(labelWidth)}  ${entry.group.value}`);
  }
  lines.push("");
  lines.push(`Next: ${nextCommand}`);

  if (verbose) {
    const nameWidth = results.reduce((w, r) => Math.max(w, r.name.length), 0);
    const tokenWidth = results.reduce((w, r) => Math.max(w, humanStatus(r.status).length), 0);
    lines.push("");
    lines.push("Details");
    for (const result of results) {
      const token = humanStatus(result.status);
      lines.push(
        `  ${paint(color, humanStatusColor(token), token.padEnd(tokenWidth))}  ${result.name.padEnd(nameWidth)}  ${result.detail}`,
      );
      const remediation = checkRemediation(result);
      if (remediation) {
        lines.push(`  ${" ".repeat(tokenWidth)}  ${" ".repeat(nameWidth)}  fix: ${remediation}`);
      }
    }
    lines.push("");
    lines.push("Machine-readable report: dirgha doctor --json");
  }

  return lines.join("\n") + "\n";
}



/** True when the bundled policy gate module is present in this install. */
function checkGatePresent(): boolean {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const wasm = join(root, "extensions", "firefox-mv3", "lokahi_gate.wasm");
    return statSync(wasm).size > 0;
  } catch {
    return false;
  }
}

export const doctorSubcommand: Subcommand = {
  name: "doctor",
  description:
    "Check that Dirgha is ready: model provider, policy gate, tools and workspace.",
  async run(argv, ctx): Promise<number> {
    if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      stdout.write(
        "usage: dirgha doctor [--json] [--strict] [--verbose] [--send-crash-report]\n" +
          "  Checks that Dirgha is ready to use: model provider, policy gate, tools and workspace.\n" +
          "  --json     Emit one JSON envelope line (machine-readable, unchanged).\n" +
          "  --verbose  Show every environment check and its detail.\n" +
          "  --strict   Gate the exit code on remote-auth checks (the git-repo check is\n" +
          "             informational and never gates --strict). With a stack manifest\n" +
          "             (dirgha.stack.json|yaml) present, stack checks are added: resolution,\n" +
          "             artifact content digests, refuseUnsigned, lock drift, stale policy\n" +
           "             and control-plane reachability (keys via DIRGHA_STACK_KEYRING).\n" +
           "  --send-crash-report  Build a sanitised crash bundle for review.\n" +
           "  Global options (place before doctor):\n" +
           "  --log-level <level>  Diagnostic threshold: DEBUG | INFO | WARN | ERROR\n" +
           "  --print-logs         Print diagnostic log lines to stderr\n",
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
    const verbose = argv.includes("--verbose") || argv.includes("--v1");
    const gatePresent = checkGatePresent();
    // One verdict drives both the printed verdict and the exit code, so a
    // reader never sees "Not ready" next to exit 0 (or the reverse).
    const verdict = doctorVerdict(results, { strict });
    const exitCode = verdict.exitCode === 1 || !gatePresent ? 1 : 0;
    if (json) emitJson(ok({ checks: results }));
    else
      stdout.write(
        renderDoctorHumanReport(results, {
          strict,
          verbose,
          gatePresent,
          configuredProviders: detectConfiguredProviders(),
          color: process.stdout.isTTY === true && !process.env.NO_COLOR,
        }),
      );
    return exitCode;
  },
};
