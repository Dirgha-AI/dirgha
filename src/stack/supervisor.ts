/**
 * Supervised lifecycle for stack services declared in a stack manifest.
 *
 * Service commands are executed without a shell and with ignored stdio, so the
 * caller can return without retaining the child's pipes. Environment values are
 * never written to the PID state file. Health checks support HTTP and TCP; a service
 * without a health check is reported as started, not healthy. OS process start
 * identifiers prevent `down` from signalling an unrelated reused PID.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { StackService, StackServiceHealth } from "./types.js";

const execFileAsync = promisify(execFile);
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const HEALTH_STABILITY_WINDOW_MS = 100;
const STARTUP_STABILITY_WINDOW_MS = 200;

export interface RunningStackService {
  readonly name: string;
  readonly pid: number;
  readonly processIdentity: string;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly startedAt: string;
  readonly health?: StackServiceHealth;
  readonly shutdownTimeoutMs: number;
}

export interface StackServicesState {
  readonly schema: "dirgha.stack-services/1";
  readonly startedAt: string;
  readonly services: readonly RunningStackService[];
}

export interface StackServiceStatus {
  readonly name: string;
  readonly pid: number;
  readonly running: boolean;
  readonly health: "healthy" | "unhealthy" | "unknown" | "disabled";
}

interface StartedChild {
  readonly child: ChildProcess;
  readonly service: RunningStackService;
}

export function stackServicesStatePath(cwd: string): string {
  return join(cwd, ".dirgha", "stack-services.json");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

async function processIdentity(pid: number): Promise<string | null> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
    throw error;
  }

  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) throw new Error(`invalid process stat for PID ${pid}`);
      const fields = stat.slice(close + 1).trim().split(/\s+/);
      // A zombie still accepts signal 0 and has a /proc entry, but it has
      // exited. Treat it as dead before Node delivers the child exit event.
      if (fields[0] === "Z" || fields[0] === "X") return null;
      const startTime = fields[19];
      if (!startTime) throw new Error(`missing process start time for PID ${pid}`);
      return `linux:${startTime}`;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  if (process.platform === "win32") {
    const command = `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().ToString('o')`;
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
          { windowsHide: true, timeout: 5_000 },
        );
        return `windows:${stdout.trim()}`;
      } catch (error) {
        lastError = error;
        try {
          process.kill(pid, 0);
        } catch (killError) {
          if ((killError as NodeJS.ErrnoException).code === "ESRCH") return null;
        }
        if (attempt < 4) await delay(25);
      }
    }
    throw lastError;
  }

  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
      timeout: 5_000,
    });
    return `posix:${stdout.trim()}`;
  } catch (error) {
    try {
      process.kill(pid, 0);
    } catch (killError) {
      if ((killError as NodeJS.ErrnoException).code === "ESRCH") return null;
    }
    throw error;
  }
}

/**
 * Probe a declared service health endpoint (HTTP 2xx or TCP connect).
 * Exported for `doctor --strict` control-plane reachability checks.
 */
export async function checkStackServiceHealth(
  health: StackServiceHealth,
  timeoutMs = 1_000,
): Promise<boolean> {
  if (health.type === "http") {
    try {
      const response = await fetch(health.url, { signal: AbortSignal.timeout(timeoutMs) });
      return response.ok;
    } catch {
      return false;
    }
  }

  return new Promise<boolean>((resolveHealth) => {
    const socket = connect({ host: health.host, port: health.port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveHealth(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitForHealth(
  service: StackService,
  child: ChildProcess,
  timeoutMs: number,
  expectedProcessIdentity: string,
): Promise<void> {
  if (!service.health) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
      throw new Error("service exited before becoming healthy");
    }
    if (await checkStackServiceHealth(service.health)) {
      await delay(HEALTH_STABILITY_WINDOW_MS);
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
        throw new Error("service exited before becoming healthy");
      }
      if (await processIdentity(child.pid) !== expectedProcessIdentity) {
        throw new Error("service exited before becoming healthy");
      }
      return;
    }
    await delay(100);
  }
  throw new Error(`service health check timed out after ${timeoutMs}ms`);
}

async function stopChild(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await delay(50);
  }
  child.kill("SIGKILL");
}

function validateState(value: unknown): StackServicesState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid stack services state");
  }
  const state = value as Partial<StackServicesState>;
  if (state.schema !== "dirgha.stack-services/1" || !Array.isArray(state.services)) {
    throw new Error("invalid stack services state");
  }
  for (const service of state.services) {
    if (
      typeof service !== "object" ||
      service === null ||
      typeof service.name !== "string" ||
      service.name.length === 0 ||
      !Number.isInteger(service.pid) ||
      service.pid <= 0 ||
      typeof service.processIdentity !== "string" ||
      service.processIdentity.length === 0 ||
      !Array.isArray(service.command) ||
      !service.command.every((part: unknown) => typeof part === "string" && part.length > 0) ||
      typeof service.cwd !== "string" ||
      typeof service.startedAt !== "string" ||
      !Number.isInteger(service.shutdownTimeoutMs) ||
      service.shutdownTimeoutMs <= 0
    ) {
      throw new Error("invalid stack services state");
    }
  }
  return state as StackServicesState;
}

async function readState(statePath: string): Promise<StackServicesState> {
  return validateState(JSON.parse(await readFile(statePath, "utf8")) as unknown);
}

async function writeState(statePath: string, state: StackServicesState): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${statePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporaryPath, statePath);
}

async function reserveState(statePath: string, startedAt: string): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(
      statePath,
      `${JSON.stringify({ schema: "dirgha.stack-services/1", startedAt, services: [] }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`stack services state already exists at ${statePath}`);
    }
    throw error;
  }
}

export async function startStackServices(
  services: Readonly<Record<string, StackService>>,
  baseDir: string,
  statePath: string = stackServicesStatePath(baseDir),
): Promise<StackServicesState> {
  const startedAt = new Date().toISOString();
  await reserveState(statePath, startedAt);
  const started: StartedChild[] = [];
  try {
    for (const [name, service] of Object.entries(services)) {
      const cwd = resolve(baseDir, service.cwd ?? ".");
      const child = spawn(service.command[0]!, service.command.slice(1), {
        cwd,
        env: { ...process.env, ...(service.env ?? {}) },
        stdio: "ignore",
        shell: false,
        detached: true,
        windowsHide: true,
      });
      const running: RunningStackService = {
        name,
        pid: child.pid ?? -1,
        processIdentity: "",
        command: service.command,
        cwd,
        startedAt: new Date().toISOString(),
        ...(service.health ? { health: service.health } : {}),
        shutdownTimeoutMs: service.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
      };
      started.push({ child, service: running });

      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        child.once("spawn", resolveSpawn);
        child.once("error", rejectSpawn);
      });
      if (child.pid === undefined) throw new Error(`service ${name} did not start`);
      // Keep the child referenced until it is verified, and watch for exit from
      // the moment it exists. A service that dies during the stability window
      // (for example a one-shot process) must fail startup even when Node has
      // not delivered the exit event yet; re-sampling the OS identity after the
      // window catches a dead/zombie process instead of trusting one early
      // sample of a short-lived child.
      let exitedEarly = false;
      child.once("exit", () => {
        exitedEarly = true;
      });
      const identity = await processIdentity(child.pid);
      if (identity === null) throw new Error(`service ${name} exited before becoming healthy`);
      await delay(STARTUP_STABILITY_WINDOW_MS);
      if (exitedEarly || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`service ${name} exited before becoming healthy`);
      }
      const stableIdentity = await processIdentity(child.pid);
      if (stableIdentity !== identity) {
        throw new Error(`service ${name} exited before becoming healthy`);
      }
      child.unref();
      started[started.length - 1] = {
        child,
        service: { ...running, pid: child.pid, processIdentity: identity },
      };
      await writeState(statePath, {
        schema: "dirgha.stack-services/1",
        startedAt,
        services: started.map((item) => item.service),
      });
      await waitForHealth(
        service,
        child,
        service.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
        identity,
      );
    }
  } catch (error) {
    for (const item of [...started].reverse()) await stopChild(item.child, item.service.shutdownTimeoutMs);
    await rm(statePath, { force: true });
    throw error;
  }

  return {
    schema: "dirgha.stack-services/1",
    startedAt,
    services: started.map((item) => item.service),
  };
}

export async function stopStackServices(
  statePath: string = stackServicesStatePath(process.cwd()),
): Promise<StackServicesState> {
  let state: StackServicesState;
  try {
    state = await readState(statePath);
  } catch (error) {
    // Nothing running is a clean no-op, not an error: `stack down` on a
    // fresh machine (or twice in a row) succeeds with an empty state.
    if (isMissing(error)) {
      return { schema: "dirgha.stack-services/1", startedAt: new Date().toISOString(), services: [] };
    }
    throw error;
  }
  for (const service of [...state.services].reverse()) {
    const identity = await processIdentity(service.pid);
    if (identity === null || identity !== service.processIdentity) continue;
    try {
      process.kill(service.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const deadline = Date.now() + service.shutdownTimeoutMs;
    while (Date.now() < deadline) {
      if (await processIdentity(service.pid) !== service.processIdentity) break;
      await delay(50);
    }
    if (await processIdentity(service.pid) === service.processIdentity) {
      try {
        process.kill(service.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }
  await rm(statePath, { force: true });
  return state;
}

export async function stackServicesStatus(
  statePath: string = stackServicesStatePath(process.cwd()),
): Promise<{ running: boolean; services: StackServiceStatus[] }> {
  let state: StackServicesState;
  try {
    state = await readState(statePath);
  } catch (error) {
    if (isMissing(error)) return { running: false, services: [] };
    throw error;
  }
  const services: StackServiceStatus[] = [];
  for (const service of state.services) {
    const identity = await processIdentity(service.pid);
    const running = identity !== null && identity === service.processIdentity;
    const health = service.health
      ? (running && await checkStackServiceHealth(service.health) ? "healthy" : "unhealthy")
      : (running ? "unknown" : "disabled");
    services.push({ name: service.name, pid: service.pid, running, health });
  }
  return { running: services.some((service) => service.running), services };
}
