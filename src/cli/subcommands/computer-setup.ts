/**
 * `dirgha computer setup` — one step from a fresh Dirgha install to a working
 * Dirgha Computer Use (Savvy) engine.
 *
 * Steps, in order:
 *   1. engine  detect the `savvy` executable; when missing, install the
 *              `dirgha-savvy` package with pip (falling back to a dedicated
 *              virtualenv under ~/.dirgha/savvy-venv when the system Python
 *              refuses user installs) and record `savvy.bin` when the console
 *              script lands outside PATH
 *   2. model   resolve the model profile with `savvy models show <id> --json`
 *              and probe the OpenAI-compatible model server at the base URL
 *   3. enable  persist `savvy.enabled = true` plus the chosen model and base
 *              URL in ~/.dirgha/config.json
 *   4. smoke   run `savvy doctor --json` and `savvy demo --quiet`
 *
 * `--dry-run` installs nothing, writes nothing and runs no engine command.
 * Every step reports pass / warn / fail / skipped with the reason. A missing
 * model server is a warning because the engine is dry-run by default; a failed
 * engine install, model profile lookup or smoke test fails the command.
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { SavvyBridgeError } from "../../savvy/bridge.js";
import { createSpawnRunner, type CommandRunner } from "../../savvy/processAdapter.js";
import {
  detectSavvy,
  readSavvyEnabled,
  savvyConfigPath,
  type SavvyDetection,
} from "../../mcp/savvy-mcp.js";
import { writeSavvyConfig } from "./savvy.js";

export const DEFAULT_SAVVY_MODEL = "ui-tars-1.5-7b";
export const DEFAULT_SAVVY_BASE_URL = "http://127.0.0.1:8000/v1";
export const SAVVY_PACKAGE = "dirgha-savvy";
/**
 * Released `dirgha-savvy` version the setup installs. Pinned so an unpinned
 * `pip install --upgrade` cannot silently jump to a different engine release;
 * bump this constant with the engine contract it was verified against.
 */
export const SAVVY_VERSION = "0.2.2";
export const SAVVY_PACKAGE_SPEC = `${SAVVY_PACKAGE}==${SAVVY_VERSION}`;

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INSTALL_TIMEOUT_MS = 300_000;
const COMMAND_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 1_500;

export type SetupStepId = "engine" | "model" | "enable" | "smoke";
export type SetupStepStatus = "pass" | "warn" | "fail" | "skipped";

export interface SetupStep {
  id: SetupStepId;
  status: SetupStepStatus;
  detail: string;
  hint: string | null;
}

export interface ComputerSetupReport {
  ok: boolean;
  dryRun: boolean;
  model: string;
  baseUrl: string;
  engine: {
    installed: boolean;
    command: string | null;
    source: "env" | "config" | "path" | null;
    installedNow: boolean;
  };
  enabled: boolean;
  steps: SetupStep[];
  nextSteps: string[];
}

export interface ModelServerProbeResult {
  reachable: boolean;
  detail: string;
}

/** Probes an OpenAI-compatible model server; injectable so tests stay offline. */
export type ModelServerProbe = (
  baseUrl: string,
  timeoutMs: number,
  apiKey?: string,
) => Promise<ModelServerProbeResult>;

export interface ComputerSetupOptions {
  model?: string;
  baseUrl?: string;
  /** Environment variable holding the hosted endpoint's API key (never stored). */
  apiKeyEnv?: string;
  python?: string;
  dryRun?: boolean;
  install?: boolean;
  enable?: boolean;
  smoke?: boolean;
  runner?: CommandRunner;
  probe?: ModelServerProbe;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  configPath?: string;
  probeTimeoutMs?: number;
}

async function fetchModelServer(
  baseUrl: string,
  timeoutMs: number,
  apiKey?: string,
): Promise<ModelServerProbeResult> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetch(url, { method: "GET", headers, signal: controller.signal });
    if (!response.ok) {
      return { reachable: false, detail: `HTTP ${response.status} from ${url}` };
    }
    return { reachable: true, detail: `HTTP ${response.status} from ${url}` };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { reachable: false, detail: `${url}: ${reason}` };
  } finally {
    clearTimeout(timer);
  }
}

function validateModel(model: string): string {
  if (!MODEL_ID_RE.test(model)) {
    throw new SavvyBridgeError(
      "unsupported",
      `model id must match ${MODEL_ID_RE.source}, got ${JSON.stringify(model)}`,
    );
  }
  return model;
}

function validateBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SavvyBridgeError("unsupported", `base URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SavvyBridgeError(
      "unsupported",
      `base URL must be http or https, got ${url.protocol}`,
    );
  }
  if (url.username || url.password) {
    throw new SavvyBridgeError("unsupported", "base URL must not contain credentials");
  }
  return raw.replace(/\/+$/, "");
}

const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateApiKeyEnv(name: string): string {
  if (!ENV_VAR_RE.test(name)) {
    throw new SavvyBridgeError(
      "unsupported",
      `--api-key-env must be an environment variable name, got ${JSON.stringify(name)}`,
    );
  }
  return name;
}

/** Find the first executable named in `names` on PATH without running it. */
function findOnPath(
  names: readonly string[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | null {
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathVar.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate, platform)) return candidate;
    }
  }
  return null;
}

function isExecutable(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function excerpt(text: string, limit = 300): string {
  const cleaned = text.trim().replace(/\s+/g, " ");
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const asObject = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  try {
    return asObject(JSON.parse(trimmed));
  } catch {
    const lines = trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const parsed = asObject(JSON.parse(lines[index]!));
        if (parsed) return parsed;
      } catch {
        continue;
      }
    }
    return null;
  }
}

interface EngineOutcome {
  step: SetupStep;
  detection: SavvyDetection;
  installedNow: boolean;
}

async function ensureEngine(params: {
  runner: CommandRunner;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  configPath: string;
  python: string;
  dryRun: boolean;
  install: boolean;
}): Promise<EngineOutcome> {
  const { runner, env, platform, configPath, python, dryRun, install } = params;
  let detection = detectSavvy({ env, platform, configPath });
  if (detection.installed && detection.command) {
    return {
      detection,
      installedNow: false,
      step: {
        id: "engine",
        status: "pass",
        detail: `Savvy engine found at ${detection.command} (${detection.source ?? "detected"})`,
        hint: null,
      },
    };
  }
  if (dryRun) {
    return {
      detection,
      installedNow: false,
      step: {
        id: "engine",
        status: "skipped",
        detail: `Would install ${SAVVY_PACKAGE_SPEC} with ${python} -m pip install --user --upgrade ${SAVVY_PACKAGE_SPEC}`,
        hint: null,
      },
    };
  }
  if (!install) {
    return {
      detection,
      installedNow: false,
      step: {
        id: "engine",
        status: "fail",
        detail: "Savvy engine is not installed and --no-install was passed",
        hint: `Install it with: ${python} -m pip install --user --upgrade ${SAVVY_PACKAGE_SPEC} (or set SAVVY_BIN)`,
      },
    };
  }

  const probe = await runner.run(
    [
      python,
      "-c",
      "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}'); print('venv' if sys.prefix != sys.base_prefix else 'system')",
    ],
    { timeoutMs: 15_000 },
  );
  if (probe.spawnError) {
    return {
      detection,
      installedNow: false,
      step: {
        id: "engine",
        status: "fail",
        detail: `Could not run ${python}: ${probe.spawnError}`,
        hint: "Install Python 3.11+ or pass --python <path to a Python 3.11+ interpreter>",
      },
    };
  }
  const [versionLine, envLine] = probe.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim());
  if (probe.exitCode === 0 && versionLine) {
    const [major, minor] = versionLine.split(".").map((part) => Number(part));
    if (
      Number.isFinite(major) &&
      Number.isFinite(minor) &&
      (major! < 3 || (major === 3 && minor! < 11))
    ) {
      return {
        detection,
        installedNow: false,
        step: {
          id: "engine",
          status: "fail",
          detail: `Python 3.11 or newer is required (found ${versionLine})`,
          hint: "Install Python 3.11+ or pass --python <path to a Python 3.11+ interpreter>",
        },
      };
    }
  }
  const inVenv = probe.exitCode === 0 && envLine === "venv";
  const pipArgs = inVenv
    ? ["-m", "pip", "install", "--upgrade", SAVVY_PACKAGE_SPEC]
    : ["-m", "pip", "install", "--user", "--upgrade", SAVVY_PACKAGE_SPEC];
  let attempt = await runner.run([python, ...pipArgs], { timeoutMs: INSTALL_TIMEOUT_MS });

  let venvDir: string | null = null;
  let installedViaVenv = false;
  if (attempt.exitCode !== 0) {
    venvDir = join(dirname(configPath), "savvy-venv");
    const created = await runner.run([python, "-m", "venv", venvDir], {
      timeoutMs: INSTALL_TIMEOUT_MS,
    });
    let venvError: string | null = null;
    if (created.exitCode === 0) {
      const venvPython =
        platform === "win32"
          ? join(venvDir, "Scripts", "python.exe")
          : join(venvDir, "bin", "python");
      attempt = await runner.run(
        [venvPython, "-m", "pip", "install", "--upgrade", SAVVY_PACKAGE_SPEC],
        { timeoutMs: INSTALL_TIMEOUT_MS },
      );
      installedViaVenv = attempt.exitCode === 0;
    } else {
      venvError = excerpt(
        created.stderr || created.stdout || `exit code ${created.exitCode}`,
      );
    }
    if (!installedViaVenv) {
      const reason = excerpt(
        attempt.stderr || attempt.stdout || `exit code ${attempt.exitCode}`,
      );
      const venvNote = venvError ? ` (virtualenv fallback failed: ${venvError})` : "";
      return {
        detection,
        installedNow: false,
        step: {
          id: "engine",
          status: "fail",
          detail: `pip install ${SAVVY_PACKAGE_SPEC} failed: ${reason}${venvNote}`,
          hint: `Install Python 3.11+ with pip, then retry; or install manually: ${python} -m pip install --user ${SAVVY_PACKAGE_SPEC}`,
        },
      };
    }
  }

  let recordedBin: string | null = null;
  let found: string | null = null;
  detection = detectSavvy({ env, platform, configPath });
  if (!detection.installed) {
    const binName = platform === "win32" ? "savvy.exe" : "savvy";
    const candidates: string[] = [];
    if (venvDir) {
      candidates.push(
        platform === "win32"
          ? join(venvDir, "Scripts", binName)
          : join(venvDir, "bin", binName),
      );
    } else {
      const scripts = await runner.run(
        [python, "-c", "import sysconfig; print(sysconfig.get_path('scripts'))"],
        { timeoutMs: 15_000 },
      );
      const scriptsDir = scripts.exitCode === 0 ? scripts.stdout.trim() : "";
      if (scriptsDir) candidates.push(join(scriptsDir, binName));
    }
    found = candidates.find((candidate) => isExecutable(candidate, platform)) ?? null;
    if (found) {
      writeSavvyConfig({ bin: found }, configPath);
      recordedBin = found;
      detection = detectSavvy({ env, platform, configPath });
    }
  }

  if (!detection.installed || !detection.command) {
    const override = env.SAVVY_BIN?.trim();
    return {
      detection,
      installedNow: false,
      step: {
        id: "engine",
        status: "fail",
        detail: `pip install ${SAVVY_PACKAGE} finished but no savvy executable was found`,
        hint: override
          ? `SAVVY_BIN is set to ${override}, which is not an executable; unset it or point it at ${found ?? "the installed savvy script"}`
          : `Locate the script (${python} -m pip show -f ${SAVVY_PACKAGE}) and set SAVVY_BIN to it`,
      },
    };
  }

  const where = installedViaVenv && venvDir ? ` in ${venvDir}` : "";
  const recorded = recordedBin ? " (recorded as savvy.bin)" : "";
  return {
    detection,
    installedNow: true,
    step: {
      id: "engine",
      status: "pass",
      detail: `Installed ${SAVVY_PACKAGE_SPEC}${where}; savvy at ${detection.command}${recorded}`,
      hint: null,
    },
  };
}

interface ModelOutcome {
  step: SetupStep;
  serverReachable: boolean;
}

async function resolveModel(params: {
  model: string;
  baseUrl: string;
  apiKeyEnv: string | null;
  apiKey: string | undefined;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  runner: CommandRunner;
  probe: ModelServerProbe;
  probeTimeoutMs: number;
  detection: SavvyDetection;
  dryRun: boolean;
}): Promise<ModelOutcome> {
  const {
    model,
    baseUrl,
    apiKeyEnv,
    apiKey,
    env,
    platform,
    runner,
    probe,
    probeTimeoutMs,
    detection,
    dryRun,
  } = params;
  const serveHint = (resolved: string): string => {
    const llama = findOnPath(
      platform === "win32" ? ["llama-server.exe", "llama-server"] : ["llama-server"],
      env,
      platform,
    );
    const vllm = findOnPath(
      platform === "win32" ? ["vllm.exe", "vllm"] : ["vllm"],
      env,
      platform,
    );
    const runLine = `then 'savvy run --instruction "..." --base-url ${baseUrl} --model ${resolved}'`;
    if (llama) {
      return `Serve a model and point Savvy at it: llama-server -m <model.gguf> --mmproj <mmproj.gguf> --host 127.0.0.1 --port 8000 --ctx-size 32768 (llama-server found at ${llama}), ${runLine}`;
    }
    if (vllm) {
      return `Serve a model and point Savvy at it: vllm serve <hf-model-id> --served-model-name ${resolved} (vllm found at ${vllm}), ${runLine}`;
    }
    return `No local model runtime found (llama.cpp's llama-server or vLLM); install one, or point --base-url at a hosted OpenAI-compatible endpoint with --api-key-env <VAR>; ${runLine}`;
  };
  const keyNote = apiKeyEnv
    ? apiKey
      ? ` (API key from ${apiKeyEnv})`
      : ` (${apiKeyEnv} is not set in this environment)`
    : "";
  if (dryRun) {
    return {
      serverReachable: false,
      step: {
        id: "model",
        status: "skipped",
        detail: `Would resolve model profile ${model} and probe ${baseUrl}/models`,
        hint: null,
      },
    };
  }
  if (!detection.installed || !detection.command) {
    return {
      serverReachable: false,
      step: {
        id: "model",
        status: "skipped",
        detail: `Skipped: no Savvy engine to resolve model profile ${model}`,
        hint: null,
      },
    };
  }

  const shown = await runner.run([detection.command, "models", "show", model, "--json"], {
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (shown.exitCode !== 0) {
    const combined = `${shown.stdout}\n${shown.stderr}`;
    if (/unknown command:\s*models/i.test(combined)) {
      // Published engines before the model-profile CLI still run doctor/demo;
      // record the choice and report the missing lookup honestly.
      const probed = await probe(baseUrl, probeTimeoutMs, apiKey);
      const serverNote = probed.reachable
        ? `model server reachable at ${baseUrl}${keyNote}`
        : `model server not reachable at ${baseUrl}${keyNote} (${probed.detail})`;
      return {
        serverReachable: probed.reachable,
        step: {
          id: "model",
          status: "warn",
          detail: `Installed engine does not expose 'savvy models'; recorded model ${model} without profile lookup; ${serverNote}`,
          hint: `Upgrade ${SAVVY_PACKAGE} for model profile lookup; ${serveHint(model)}`,
        },
      };
    }
    const reason = excerpt(shown.stderr || shown.stdout || `exit code ${shown.exitCode}`);
    return {
      serverReachable: false,
      step: {
        id: "model",
        status: "fail",
        detail: `savvy models show ${model} failed: ${reason}`,
        hint: `Upgrade the engine: ${SAVVY_PACKAGE} 0.2.0 or newer provides 'savvy models'`,
      },
    };
  }
  const profile = parseJsonObject(shown.stdout);
  if (!profile || typeof profile.id !== "string") {
    return {
      serverReachable: false,
      step: {
        id: "model",
        status: "fail",
        detail: `savvy models show ${model} returned an unexpected reply`,
        hint: null,
      },
    };
  }

  const resolved = typeof profile.resolved === "string" ? profile.resolved : profile.id;
  const family = typeof profile.family === "string" ? profile.family : "unknown";
  const coords =
    typeof profile.coordinate_space === "string" ? profile.coordinate_space : "unknown";
  const licence = typeof profile.licence === "string" ? profile.licence : "unknown";
  const profileDetail = `Model profile ${resolved} (${family}, ${coords} coordinates, ${licence})`;
  const unknownProfile = resolved === "generic" && model.toLowerCase() !== "generic";
  const probed = await probe(baseUrl, probeTimeoutMs, apiKey);

  if (unknownProfile) {
    return {
      serverReachable: probed.reachable,
      step: {
        id: "model",
        status: "warn",
        detail: `Unknown model id ${model}; resolves to the generic profile${probed.reachable ? `; model server reachable at ${baseUrl}${keyNote}` : `; model server not reachable at ${baseUrl}${keyNote} (${probed.detail})`}`,
        hint: "List known profiles with 'savvy models list' and pass --model <id>",
      },
    };
  }
  if (probed.reachable) {
    return {
      serverReachable: true,
      step: {
        id: "model",
        status: "pass",
        detail: `${profileDetail}; model server reachable at ${baseUrl}${keyNote}`,
        hint: null,
      },
    };
  }
  const missingKeyHint =
    apiKeyEnv && !apiKey
      ? ` Set ${apiKeyEnv} to the endpoint's API key (read from the environment, never written to config).`
      : "";
  return {
    serverReachable: false,
    step: {
      id: "model",
      status: "warn",
      detail: `${profileDetail}; model server not reachable at ${baseUrl}${keyNote} (${probed.detail})`,
      hint: `${serveHint(resolved)}.${missingKeyHint} The engine stays dry-run until a model server answers.`,
    },
  };
}

function enableStep(params: {
  configPath: string;
  model: string;
  baseUrl: string;
  apiKeyEnv: string | null;
  dryRun: boolean;
  enable: boolean;
}): SetupStep {
  const { configPath, model, baseUrl, apiKeyEnv, dryRun, enable } = params;
  if (dryRun) {
    return {
      id: "enable",
      status: "skipped",
      detail: `Would write savvy.enabled = true (model ${model}, base URL ${baseUrl}${apiKeyEnv ? `, key from ${apiKeyEnv}` : ""}) to ${configPath}`,
      hint: null,
    };
  }
  if (!enable) {
    return {
      id: "enable",
      status: "skipped",
      detail: "Left disabled (--no-enable)",
      hint: null,
    };
  }
  writeSavvyConfig(
    {
      enabled: true,
      model,
      baseUrl,
      apiKeyEnv: apiKeyEnv ?? null,
    },
    configPath,
  );
  if (!readSavvyEnabled(configPath)) {
    return {
      id: "enable",
      status: "fail",
      detail: `Could not persist savvy.enabled in ${configPath}`,
      hint: `Check that ${configPath} is writable`,
    };
  }
  return {
    id: "enable",
    status: "pass",
    detail: `Enabled in ${configPath} (savvy.enabled = true, model ${model})`,
    hint: null,
  };
}

async function smokeStep(params: {
  runner: CommandRunner;
  detection: SavvyDetection;
  dryRun: boolean;
  smoke: boolean;
}): Promise<SetupStep> {
  const { runner, detection, dryRun, smoke } = params;
  if (dryRun) {
    return {
      id: "smoke",
      status: "skipped",
      detail: "Would run savvy doctor --json and savvy demo --quiet",
      hint: null,
    };
  }
  if (!smoke) {
    return { id: "smoke", status: "skipped", detail: "Skipped (--no-smoke)", hint: null };
  }
  if (!detection.installed || !detection.command) {
    return {
      id: "smoke",
      status: "fail",
      detail: "Cannot run the smoke test: the Savvy engine is not installed",
      hint: null,
    };
  }

  const doctor = await runner.run([detection.command, "doctor", "--json"], {
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const doctorJson = parseJsonObject(doctor.stdout);
  if (doctor.exitCode !== 0 || !doctorJson || doctorJson.ok !== true) {
    const checks = Array.isArray(doctorJson?.checks)
      ? (doctorJson.checks as Array<Record<string, unknown>>)
      : [];
    const failing = checks
      .filter((check) => check.status === "fail")
      .map((check) => `${String(check.name)}: ${String(check.detail ?? "")}`)
      .join("; ");
    const reason = failing || excerpt(doctor.stderr || doctor.stdout || `exit code ${doctor.exitCode}`);
    return {
      id: "smoke",
      status: "fail",
      detail: `savvy doctor failed: ${reason}`,
      hint: "Fix the failing checks, then re-run 'dirgha computer setup'",
    };
  }
  const summary = (doctorJson.summary ?? {}) as Record<string, unknown>;
  const doctorDetail = `savvy doctor: ${summary.pass ?? "?"} passed, ${summary.warn ?? "?"} warnings, ${summary.fail ?? 0} failed`;

  const demo = await runner.run([detection.command, "demo", "--quiet"], {
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (demo.exitCode !== 0) {
    const reason = excerpt(demo.stderr || demo.stdout || `exit code ${demo.exitCode}`);
    return {
      id: "smoke",
      status: "fail",
      detail: `savvy demo failed: ${reason}`,
      hint: `Reinstall the engine: pip install --upgrade ${SAVVY_PACKAGE_SPEC}`,
    };
  }
  const demoLine =
    demo.stdout
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? "ok";
  return {
    id: "smoke",
    status: "pass",
    detail: `${doctorDetail}; demo: ${excerpt(demoLine, 160)}`,
    hint: null,
  };
}

export async function runComputerSetup(
  options: ComputerSetupOptions = {},
): Promise<ComputerSetupReport> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const configPath = options.configPath ?? savvyConfigPath();
  const runner = options.runner ?? createSpawnRunner();
  const probe = options.probe ?? fetchModelServer;
  const python = options.python ?? (platform === "win32" ? "python" : "python3");
  const model = validateModel((options.model ?? DEFAULT_SAVVY_MODEL).trim());
  const baseUrl = validateBaseUrl(
    (options.baseUrl ?? env.DIRGHA_SAVVY_URL ?? DEFAULT_SAVVY_BASE_URL).trim(),
  );
  const apiKeyEnv =
    options.apiKeyEnv !== undefined && options.apiKeyEnv.trim() !== ""
      ? validateApiKeyEnv(options.apiKeyEnv.trim())
      : null;
  const apiKey = apiKeyEnv ? env[apiKeyEnv]?.trim() || undefined : undefined;
  const dryRun = options.dryRun === true;
  const install = options.install !== false;
  const enable = options.enable !== false;
  const smoke = options.smoke !== false;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;

  const engine = await ensureEngine({
    runner,
    env,
    platform,
    configPath,
    python,
    dryRun,
    install,
  });
  const modelOutcome = await resolveModel({
    model,
    baseUrl,
    apiKeyEnv,
    apiKey,
    env,
    platform,
    runner,
    probe,
    probeTimeoutMs,
    detection: engine.detection,
    dryRun,
  });
  const enableOutcome = enableStep({
    configPath,
    model,
    baseUrl,
    apiKeyEnv,
    dryRun,
    enable,
  });
  const smokeOutcome = await smokeStep({
    runner,
    detection: engine.detection,
    dryRun,
    smoke,
  });

  const steps = [engine.step, modelOutcome.step, enableOutcome, smokeOutcome];
  const ok = steps.every((step) => step.status !== "fail");
  const enabled = dryRun ? false : readSavvyEnabled(configPath);

  const nextSteps: string[] = [];
  if (!ok) {
    for (const step of steps) {
      if (step.status === "fail" && step.hint) nextSteps.push(step.hint);
    }
  } else if (dryRun) {
    nextSteps.push("Run 'dirgha computer setup' without --dry-run to install, enable and smoke test.");
  } else {
    if (modelOutcome.step.status === "warn" && modelOutcome.step.hint) {
      nextSteps.push(modelOutcome.step.hint);
    } else {
      nextSteps.push(
        `Point the engine at your model: savvy run --instruction "..." --base-url ${baseUrl} --model ${model}${apiKeyEnv ? ` --api-key-env ${apiKeyEnv}` : ""}`,
      );
    }
    nextSteps.push("Check the engine: dirgha computer status --json");
    nextSteps.push('Start a task: dirgha computer start "open the settings app" --target desktop');
  }

  return {
    ok,
    dryRun,
    model,
    baseUrl,
    engine: {
      installed: engine.detection.installed,
      command: engine.detection.command,
      source: engine.detection.source,
      installedNow: engine.installedNow,
    },
    enabled,
    steps,
    nextSteps,
  };
}

const STATUS_MARK: Record<SetupStepStatus, string> = {
  pass: "pass",
  warn: "warn",
  fail: "FAIL",
  skipped: "skip",
};

export function formatComputerSetup(report: ComputerSetupReport): string {
  const lines = [`Dirgha Computer Use setup${report.dryRun ? " (dry run)" : ""}`];
  for (const step of report.steps) {
    lines.push(`  [${STATUS_MARK[step.status]}] ${step.id.padEnd(6)} ${step.detail}`);
    if (step.hint && step.status !== "pass") lines.push(`         hint: ${step.hint}`);
  }
  lines.push(report.ok ? "Setup complete." : "Setup incomplete — fix the failures above.");
  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const next of report.nextSteps) lines.push(`  - ${next}`);
  }
  return lines.join("\n") + "\n";
}
