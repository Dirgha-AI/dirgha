/**
 * Command-line entry for the durable runner worker.
 *
 * Flags: --url, --workspace, --owner, --token, --interval (ms), --once,
 * --executor (command|http|remote), --command, --args, --cwd, --timeout-ms,
 * --sandbox-mode (off|auto|strict), --model, --model-base-url, --model-api-key,
 * --system-prompt, --relay-workspace-root, --capabilities, --remote-host,
 * --remote-port, --remote-user, --remote-identity-file, --remote-proxy-jump,
 * --remote-command, --remote-allow, --ssh-binary, --help.
 * Fallbacks: DIRGHA_CONTROL_PLANE_URL, DIRGHA_WORKSPACE_ID, DIRGHA_RUNNER_NAME,
 * DIRGHA_RUNNER_TOKEN, DIRGHA_RUNNER_EXECUTOR, DIRGHA_RUNNER_COMMAND,
 * DIRGHA_RUNNER_ARGS, DIRGHA_RUNNER_CWD, DIRGHA_SANDBOX_MODE,
 * DIRGHA_SANDBOX_NETWORK, DIRGHA_RUNNER_MODEL, DIRGHA_MODEL_BASE_URL,
 * DIRGHA_MODEL_API_KEY, DIRGHA_RUNNER_SYSTEM_PROMPT, DIRGHA_RUNNER_RELAY_ROOT,
 * DIRGHA_RUNNER_CAPABILITIES, DIRGHA_RUNNER_REMOTE_HOST,
 * DIRGHA_RUNNER_REMOTE_PORT, DIRGHA_RUNNER_REMOTE_USER,
 * DIRGHA_RUNNER_REMOTE_IDENTITY_FILE, DIRGHA_RUNNER_REMOTE_PROXY_JUMP,
 * DIRGHA_RUNNER_REMOTE_COMMAND, DIRGHA_RUNNER_REMOTE_ALLOW and
 * DIRGHA_SSH_BINARY.
 *
 * The executor module is loaded dynamically so the CLI stays decoupled from the
 * concrete executor implementation. API keys are never printed or logged.
 */

import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import type { RunnerConfig, RunnerExecutor } from "./types.ts";
import { DurableRunner, HttpRunnerApi } from "./worker.ts";
import { isRunnerSandboxMode, resolveRunnerSandboxPolicy } from "./sandbox.ts";

const USAGE = `Usage: node src/runner/cli.ts [options]

Options:
  --url <url>            Control plane base URL (env DIRGHA_CONTROL_PLANE_URL, default http://127.0.0.1:4100)
  --workspace <id>       Workspace id (env DIRGHA_WORKSPACE_ID)
  --owner <name>         Lease owner name (env DIRGHA_RUNNER_NAME, default runner-<hostname>)
  --token <token>        Bearer token (env DIRGHA_RUNNER_TOKEN)
  --interval <ms>        Idle poll interval in ms (default 2000)
  --executor <mode>      Executor backend: command (default), http or remote (env DIRGHA_RUNNER_EXECUTOR)
  --command <cmd>        Command for the command executor (env DIRGHA_RUNNER_COMMAND, default dirgha)
  --args <json>          JSON array of command arguments (env DIRGHA_RUNNER_ARGS)
  --cwd <dir>            Working directory for the command executor (env DIRGHA_RUNNER_CWD)
  --timeout-ms <ms>      Executor timeout in ms (command and http)
  --sandbox-mode <mode>  Command executor sandbox: off (default), auto, strict (env DIRGHA_SANDBOX_MODE)
  --model <id>           Model id for the http executor (env DIRGHA_RUNNER_MODEL)
  --model-base-url <url> OpenAI-compatible base URL for the http executor (env DIRGHA_MODEL_BASE_URL)
  --model-api-key <key>  Bearer key for the model endpoint (env DIRGHA_MODEL_API_KEY)
  --system-prompt <text> Fallback system prompt for the http executor (env DIRGHA_RUNNER_SYSTEM_PROMPT)
  --relay-workspace-root <dir> Root directory for throwaway relay leg workspaces (env DIRGHA_RUNNER_RELAY_ROOT, default OS temp dir)
  --capabilities <list>  Comma-separated or JSON capability list (env DIRGHA_RUNNER_CAPABILITIES, default automations)
  --remote-host <host>   Remote device host for --executor remote (env DIRGHA_RUNNER_REMOTE_HOST)
  --remote-port <port>   Remote SSH port (env DIRGHA_RUNNER_REMOTE_PORT, default 22)
  --remote-user <user>   Remote SSH user (env DIRGHA_RUNNER_REMOTE_USER)
  --remote-identity-file <path> Identity file path reference, never key material (env DIRGHA_RUNNER_REMOTE_IDENTITY_FILE)
  --remote-proxy-jump <spec> SSH ProxyJump hop (env DIRGHA_RUNNER_REMOTE_PROXY_JUMP)
  --remote-command <cmd> Remote command line (env DIRGHA_RUNNER_REMOTE_COMMAND, default dirgha --print)
  --remote-allow <list>  Comma-separated first-token command allowlist (env DIRGHA_RUNNER_REMOTE_ALLOW)
  --ssh-binary <path>    ssh client binary (env DIRGHA_SSH_BINARY, default ssh)
  --once                 Claim and execute at most one run, then exit
  -h, --help             Show this help
`;

export type ExecutorFlagRecord = Record<string, string | boolean | undefined>;

export interface CliOptions {
  url: string;
  workspace: string;
  owner: string;
  token?: string;
  intervalMs: number;
  once: boolean;
  help: boolean;
  relayWorkspaceRoot?: string;
  capabilities?: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  "--url",
  "--workspace",
  "--owner",
  "--token",
  "--interval",
  "--executor",
  "--command",
  "--args",
  "--cwd",
  "--timeout-ms",
  "--sandbox-mode",
  "--model",
  "--model-base-url",
  "--model-api-key",
  "--system-prompt",
  "--relay-workspace-root",
  "--capabilities",
  "--remote-host",
  "--remote-port",
  "--remote-user",
  "--remote-identity-file",
  "--remote-proxy-jump",
  "--remote-command",
  "--remote-allow",
  "--ssh-binary",
]);

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const flags: Record<string, string | boolean> = {};
  const valueFlags = VALUE_FLAGS;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "--once") {
      flags.once = true;
      continue;
    }
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 0) {
      const name = arg.slice(0, eq);
      if (!valueFlags.has(name)) throw new Error(`Unknown flag: ${name}`);
      flags[name] = arg.slice(eq + 1);
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      flags[arg] = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  const url = String(flags["--url"] ?? env.DIRGHA_CONTROL_PLANE_URL ?? "http://127.0.0.1:4100");
  const workspace = String(flags["--workspace"] ?? env.DIRGHA_WORKSPACE_ID ?? "");
  const owner = String(flags["--owner"] ?? env.DIRGHA_RUNNER_NAME ?? `runner-${hostname()}`);
  const tokenValue = flags["--token"] ?? env.DIRGHA_RUNNER_TOKEN;
  const token = tokenValue === undefined || tokenValue === "" ? undefined : String(tokenValue);
  const relayRootRaw = flags["--relay-workspace-root"] ?? env.DIRGHA_RUNNER_RELAY_ROOT;
  const relayRootTrimmed = typeof relayRootRaw === "string" ? relayRootRaw.trim() : "";
  const relayWorkspaceRoot = relayRootTrimmed.length > 0 ? relayRootTrimmed : undefined;
  const capabilitiesRaw = flags["--capabilities"] ?? env.DIRGHA_RUNNER_CAPABILITIES;
  let capabilities: string[] | undefined;
  if (typeof capabilitiesRaw === "string" && capabilitiesRaw.trim().length > 0) {
    const trimmed = capabilitiesRaw.trim();
    let parsed: unknown;
    if (trimmed.startsWith("[")) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error("--capabilities must be a JSON array of strings or a comma-separated list");
      }
    } else {
      parsed = trimmed.split(",").map((item) => item.trim());
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string" && item.trim().length > 0)) {
      throw new Error("--capabilities must be a JSON array of non-empty strings or a comma-separated list");
    }
    capabilities = [...new Set((parsed as string[]).map((item) => item.trim()))];
  }

  let intervalMs = 2000;
  const intervalValue = flags["--interval"];
  if (intervalValue !== undefined) {
    const parsed = Number(intervalValue);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error("--interval must be a positive integer (milliseconds)");
    }
    intervalMs = parsed;
  }

  const help = flags.help === true;
  if (!help && workspace === "") {
    throw new Error("Missing workspace: pass --workspace <id> or set DIRGHA_WORKSPACE_ID");
  }

  return {
    url,
    workspace,
    owner,
    token,
    intervalMs,
    once: flags.once === true,
    help,
    ...(relayWorkspaceRoot !== undefined ? { relayWorkspaceRoot } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    flags,
  };
}

function readFlag(flags: ExecutorFlagRecord, name: string): string | undefined {
  const prefixed = flags[`--${name}`];
  const bare = flags[name];
  const value = prefixed !== undefined ? prefixed : bare;
  return typeof value === "string" ? value : undefined;
}

function readSetting(
  flags: ExecutorFlagRecord,
  env: NodeJS.ProcessEnv,
  name: string,
  envName: string,
  fallback?: string,
): string | undefined {
  const fromFlag = readFlag(flags, name);
  if (fromFlag !== undefined && fromFlag !== "") return fromFlag;
  const fromEnv = env[envName];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return fallback;
}

function parseCommandArgs(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Executor args must be a JSON array of strings (--args or DIRGHA_RUNNER_ARGS)");
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("Executor args must be a JSON array of strings (--args or DIRGHA_RUNNER_ARGS)");
  }
  return parsed as string[];
}

async function loadExecutorsModule(): Promise<Record<string, unknown>> {
  const modulePath = "./executors.ts";
  try {
    return (await import(modulePath)) as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot load executor module ./executors.ts (${message})`);
  }
}

type ExecutorConstructor = new (options: Record<string, unknown>) => RunnerExecutor;

function instantiate(mod: Record<string, unknown>, exportName: string, options: Record<string, unknown>): RunnerExecutor {
  const ctor = mod[exportName];
  if (typeof ctor !== "function") {
    throw new Error(`./executors.ts does not export ${exportName}`);
  }
  const ExecutorClass = ctor as unknown as ExecutorConstructor;
  const executor = new ExecutorClass(options);
  if (!executor || typeof executor.execute !== "function") {
    throw new Error(`${exportName} is not a RunnerExecutor (missing execute method)`);
  }
  return executor;
}

/**
 * Build the configured executor backend (command or OpenAI-compatible HTTP)
 * from raw CLI flags and environment fallbacks. Never performs I/O.
 */
export async function createExecutorFromConfig(
  flags: ExecutorFlagRecord = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunnerExecutor> {
  const mode = (readSetting(flags, env, "executor", "DIRGHA_RUNNER_EXECUTOR", "command") ?? "command")
    .trim()
    .toLowerCase();
  if (mode !== "command" && mode !== "http" && mode !== "remote") {
    throw new Error("--executor must be command or http or remote");
  }

  const timeoutRaw = readSetting(flags, env, "timeout-ms", "DIRGHA_RUNNER_TIMEOUT_MS");
  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined) {
    const parsed = Number(timeoutRaw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error("--timeout-ms must be a positive integer (milliseconds)");
    }
    timeoutMs = parsed;
  }

  const mod = await loadExecutorsModule();

  if (mode === "remote") {
    const host = readSetting(flags, env, "remote-host", "DIRGHA_RUNNER_REMOTE_HOST");
    if (!host) {
      throw new Error("Missing remote host: pass --remote-host <host> or set DIRGHA_RUNNER_REMOTE_HOST");
    }
    const options: Record<string, unknown> = { host };
    const portRaw = readSetting(flags, env, "remote-port", "DIRGHA_RUNNER_REMOTE_PORT");
    if (portRaw !== undefined) {
      const parsed = Number(portRaw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error("--remote-port must be an integer between 1 and 65535");
      }
      options.port = parsed;
    }
    const user = readSetting(flags, env, "remote-user", "DIRGHA_RUNNER_REMOTE_USER");
    if (user !== undefined) options.user = user;
    const identityFile = readSetting(flags, env, "remote-identity-file", "DIRGHA_RUNNER_REMOTE_IDENTITY_FILE");
    if (identityFile !== undefined) options.identityFile = identityFile;
    const proxyJump = readSetting(flags, env, "remote-proxy-jump", "DIRGHA_RUNNER_REMOTE_PROXY_JUMP");
    if (proxyJump !== undefined) options.proxyJump = proxyJump;
    const remoteCommand = readSetting(flags, env, "remote-command", "DIRGHA_RUNNER_REMOTE_COMMAND");
    if (remoteCommand !== undefined) options.command = remoteCommand;
    const allowRaw = readSetting(flags, env, "remote-allow", "DIRGHA_RUNNER_REMOTE_ALLOW");
    if (allowRaw !== undefined) {
      const allowed = allowRaw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      if (allowed.length === 0) throw new Error("--remote-allow must list at least one command");
      options.allowedCommands = allowed;
    }
    const sshBinary = readSetting(flags, env, "ssh-binary", "DIRGHA_SSH_BINARY");
    if (sshBinary !== undefined) options.sshBinary = sshBinary;
    if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
    return instantiate(mod, "RemoteCommandExecutor", options);
  }

  if (mode === "http") {
    const baseUrl = readSetting(flags, env, "model-base-url", "DIRGHA_MODEL_BASE_URL");
    if (!baseUrl) {
      throw new Error("Missing model base URL: pass --model-base-url <url> or set DIRGHA_MODEL_BASE_URL");
    }
    const model = readSetting(flags, env, "model", "DIRGHA_RUNNER_MODEL");
    if (!model) {
      throw new Error("Missing model: pass --model <id> or set DIRGHA_RUNNER_MODEL");
    }
    const apiKey = readSetting(flags, env, "model-api-key", "DIRGHA_MODEL_API_KEY");
    const systemPrompt = readSetting(flags, env, "system-prompt", "DIRGHA_RUNNER_SYSTEM_PROMPT");
    const options: Record<string, unknown> = { baseUrl, model };
    if (apiKey !== undefined) options.apiKey = apiKey;
    if (systemPrompt !== undefined) options.systemPrompt = systemPrompt;
    if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
    return instantiate(mod, "HttpExecutor", options);
  }

  const command = readSetting(flags, env, "command", "DIRGHA_RUNNER_COMMAND", "dirgha") ?? "dirgha";
  const args = parseCommandArgs(readSetting(flags, env, "args", "DIRGHA_RUNNER_ARGS"));
  const cwd = readSetting(flags, env, "cwd", "DIRGHA_RUNNER_CWD");
  const sandboxMode = readSetting(flags, env, "sandbox-mode", "DIRGHA_SANDBOX_MODE");
  if (sandboxMode !== undefined && !isRunnerSandboxMode(sandboxMode)) {
    throw new Error("--sandbox-mode must be off, auto, or strict");
  }
  const sandboxPolicy = resolveRunnerSandboxPolicy({
    mode: sandboxMode,
    env: env as Record<string, string | undefined>,
  });
  const options: Record<string, unknown> = { command, args, sandboxPolicy };
  if (cwd !== undefined) options.cwd = cwd;
  if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
  return instantiate(mod, "CommandExecutor", options);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`[runner] ${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(USAGE);
    return 2;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  let executor: RunnerExecutor;
  try {
    executor = await createExecutorFromConfig(options.flags, process.env);
  } catch (error) {
    process.stderr.write(`[runner] ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const controller = new AbortController();
  const onSignal = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const config: RunnerConfig = {
    baseUrl: options.url,
    workspaceId: options.workspace,
    owner: options.owner,
    token: options.token,
    pollIntervalMs: options.intervalMs,
    autoRegister: true,
    signal: controller.signal,
    ...(options.relayWorkspaceRoot !== undefined ? { relayWorkspaceRoot: options.relayWorkspaceRoot } : {}),
    ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
  };
  const api = new HttpRunnerApi({
    baseUrl: options.url,
    workspaceId: options.workspace,
    token: options.token,
  });
  const runner = new DurableRunner(api, executor, config);

  try {
    if (options.once) {
      const outcome = await runner.runOnce();
      process.stdout.write(`${JSON.stringify(outcome)}\n`);
      return 0;
    }
    await runner.runLoop(controller.signal);
    return 0;
  } catch (error) {
    process.stderr.write(`[runner] ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main();
  process.exitCode = code;
}
