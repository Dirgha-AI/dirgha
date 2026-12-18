/**
 * Command-line entry for the durable runner worker.
 *
 * Flags: --url, --workspace, --owner, --token, --interval (ms), --once, --help.
 * Fallbacks: DIRGHA_CONTROL_PLANE_URL, DIRGHA_WORKSPACE_ID, DIRGHA_RUNNER_NAME
 * and DIRGHA_RUNNER_TOKEN. The executor module is loaded dynamically so this
 * file stays usable (and typechecks) even when the executor module is absent.
 */

import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import type { RunnerConfig, RunnerExecutor } from "./types.ts";
import { DurableRunner, HttpRunnerApi } from "./worker.ts";

const USAGE = `Usage: node src/runner/cli.ts [options]

Options:
  --url <url>            Control plane base URL (env DIRGHA_CONTROL_PLANE_URL, default http://127.0.0.1:4100)
  --workspace <id>       Workspace id (env DIRGHA_WORKSPACE_ID)
  --owner <name>         Lease owner name (env DIRGHA_RUNNER_NAME, default runner-<hostname>)
  --token <token>        Bearer token (env DIRGHA_RUNNER_TOKEN)
  --interval <ms>        Idle poll interval in ms (default 2000)
  --once                 Claim and execute at most one run, then exit
  -h, --help             Show this help
`;

export interface CliOptions {
  url: string;
  workspace: string;
  owner: string;
  token?: string;
  intervalMs: number;
  once: boolean;
  help: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const flags: Record<string, string | boolean> = {};
  const valueFlags = new Set(["--url", "--workspace", "--owner", "--token", "--interval"]);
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

  return { url, workspace, owner, token, intervalMs, once: flags.once === true, help };
}

async function loadCommandExecutor(): Promise<RunnerExecutor> {
  const modulePath = "./executors.ts";
  let mod: Record<string, unknown>;
  try {
    mod = (await import(modulePath)) as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot load executor module ./executors.ts (${message}). It must export a CommandExecutor class implementing RunnerExecutor.`,
    );
  }
  const ctor = mod.CommandExecutor;
  if (typeof ctor !== "function") {
    throw new Error("./executors.ts does not export CommandExecutor");
  }
  const ExecutorClass = ctor as new () => RunnerExecutor;
  const executor = new ExecutorClass();
  if (!executor || typeof executor.execute !== "function") {
    throw new Error("CommandExecutor is not a RunnerExecutor (missing execute method)");
  }
  return executor;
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
    executor = await loadCommandExecutor();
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
    signal: controller.signal,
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
