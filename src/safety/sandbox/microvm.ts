/**
 * Local microVM sandbox tier + snapshot/restore contract (DI7).
 *
 * Isolation model: VM-grade — a guest kernel separate from the host, unlike
 * the process-level tiers (bwrap / Seatbelt) which share the host kernel.
 * Host requirements are Linux, a readable/writable KVM device, and an
 * installed microVM provider binary. Detection only checks filesystem access
 * (KVM node + binary executable bit); it never executes the binary.
 *
 * When KVM or the provider binary is missing, describe()/available() report
 * an honest available:false with the reason, and exec()/boot()/snapshot()/
 * restore() throw a named MicroVmUnavailableError. An explicit microVM
 * request never falls back to a process-level sandbox.
 *
 * Snapshot/restore contract:
 *   snapshot(workspace) -> { id, workspace, createdAt }
 *   destroy(id)         -> releases a live instance (and its workspace) or a
 *                          stored snapshot
 *   restore(id)         -> fresh workspace + preserved env + measured bootMs
 *
 * Two providers ship:
 *   - FakeMicroVmProvider: in-process, filesystem-backed fake used by tests
 *     and CI without KVM. It copies workspace trees and env so the
 *     snapshot -> destroy -> restore semantics are exercised for real.
 *   - CliMicroVmProvider: shells out to an installed provider binary with
 *     spawn(..., { shell: false }), a hard timeout, bounded output, and a
 *     JSON request/response protocol on stdin/stdout (env never goes in argv).
 *
 * Provider CLI protocol (argv[1] = subcommand, stdin = JSON request,
 * stdout = JSON response):
 *   boot     { workspace, env } -> { id, bootMs }
 *   snapshot { workspace, env } -> { id, workspace, createdAt }
 *   restore  { id }             -> { id, snapshotId, workspace, env, bootMs }
 *   destroy  { id }             -> { ok: true }
 *   exec     { command, cwd, env, networkAllowed, timeoutMs, ... } ->
 *            { stdout, stderr, exitCode, timedOut }
 */

import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { platform as osPlatform, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  SANDBOX_CAPABILITY_MATRIX,
  type SandboxAdapter,
  type SandboxCapabilities,
  type SandboxDescriptor,
  type SandboxExecOptions,
  type SandboxRestoreResult,
  type SandboxResult,
  type SandboxSnapshot,
  type SandboxSnapshotCapable,
} from "./iface.js";

export const MICROVM_KVM_DEVICE = "/dev/kvm";
/** Default provider binary name; override with DIRGHA_MICROVM_BIN. */
export const DEFAULT_MICROVM_BINARY = "dirgha-microvm";
export const DEFAULT_MICROVM_BOOT_BUDGET_MS = 2000;
export const DEFAULT_MICROVM_CLI_TIMEOUT_MS = 30_000;
export const MAX_MICROVM_CLI_TIMEOUT_MS = 15 * 60_000;
const MAX_MICROVM_OUTPUT_BYTES = 1024 * 1024;

export type MicroVmAccessProbe = (path: string, mode: number) => void;

export interface MicroVmProbeOptions {
  kvmPath?: string;
  /** Explicit provider binary path/name; defaults to DIRGHA_MICROVM_BIN or DEFAULT_MICROVM_BINARY. */
  binaryPath?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** Injectable access check for deterministic tests. */
  access?: MicroVmAccessProbe;
}

export interface MicroVmHostProbe {
  available: boolean;
  reason: string;
  kvmPath: string;
  kvmReadable: boolean;
  binary: string;
  binaryPath: string | null;
  binaryAvailable: boolean;
  issues: string[];
}

function resolveBinaryOnPath(
  binary: string,
  pathEnv: string | undefined,
  access: MicroVmAccessProbe,
): string | null {
  const tryExecutable = (candidate: string): boolean => {
    try {
      access(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (binary.includes("/")) {
    return tryExecutable(binary) ? binary : null;
  }
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    if (tryExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Detect KVM and provider-binary availability WITHOUT executing anything.
 * Pure filesystem access checks so callers can describe the tier safely.
 */
export function probeMicroVmHost(
  options: MicroVmProbeOptions = {},
): MicroVmHostProbe {
  const env = options.env ?? process.env;
  const platform = options.platform ?? osPlatform();
  const access: MicroVmAccessProbe = options.access ?? ((p, mode) => accessSync(p, mode));
  const kvmPath = options.kvmPath ?? MICROVM_KVM_DEVICE;
  const binary = options.binaryPath ?? env.DIRGHA_MICROVM_BIN ?? DEFAULT_MICROVM_BINARY;
  const issues: string[] = [];

  if (platform !== "linux") {
    issues.push(`requires Linux with KVM (host platform: ${platform})`);
  }

  let kvmReadable = false;
  try {
    access(kvmPath, constants.R_OK | constants.W_OK);
    kvmReadable = true;
  } catch {
    kvmReadable = false;
    issues.push(`KVM device ${kvmPath} is not readable/writable`);
  }

  const binaryPath = resolveBinaryOnPath(binary, env.PATH, access);
  const binaryAvailable = binaryPath !== null;
  if (!binaryAvailable) {
    issues.push(
      binary.includes("/")
        ? `microVM provider binary not executable at ${binary}`
        : `microVM provider binary "${binary}" not found on PATH (set DIRGHA_MICROVM_BIN)`,
    );
  }

  const available = issues.length === 0;
  return {
    available,
    reason: available
      ? `microVM host ready: KVM ${kvmPath} accessible and provider binary ${binaryPath} available (VM-grade isolation)`
      : `microVM tier unavailable: ${issues.join("; ")}`,
    kvmPath,
    kvmReadable,
    binary,
    binaryPath,
    binaryAvailable,
    issues,
  };
}

/** Named failure for any request that needs an available microVM host. */
export class MicroVmUnavailableError extends Error {
  readonly code = "microvm_unavailable";
  readonly reason: string;

  constructor(reason: string) {
    super(
      `MicroVmSandbox is not available on this host: ${reason}. ` +
        "Refusing to fall back to a process-level sandbox such as bwrap.",
    );
    this.name = "MicroVmUnavailableError";
    this.reason = reason;
  }
}

export interface MicroVmBootResult {
  id: string;
  bootMs: number;
}

export interface MicroVmProvider {
  readonly name: string;
  boot(workspace: string, env: Record<string, string>): Promise<MicroVmBootResult>;
  snapshot(
    workspace: string,
    opts?: { env?: Record<string, string> },
  ): Promise<SandboxSnapshot>;
  restore(id: string): Promise<SandboxRestoreResult>;
  destroy(id: string): Promise<void>;
  exec(opts: SandboxExecOptions): Promise<SandboxResult>;
}

// ────────────────────────────────────────────────────────────
// In-process fake provider (CI / tests; no KVM required)
// ────────────────────────────────────────────────────────────

export interface FakeMicroVmProviderOptions {
  /** Root directory for snapshot/restore storage; temp dir when omitted. */
  rootDir?: string;
  /** Clock used to measure boot/restore time (injectable for deterministic tests). */
  now?: () => number;
  /** Optional exec implementation; tests inject a stub instead of spawning. */
  execHandler?: (opts: SandboxExecOptions) => Promise<SandboxResult>;
}

interface FakeInstance {
  workspace: string;
  env: Record<string, string>;
}

interface FakeSnapshotMeta {
  id: string;
  workspace: string;
  env: Record<string, string>;
  createdAt: string;
  dir: string;
  filesDir: string;
}

export class FakeMicroVmProvider implements MicroVmProvider {
  readonly name = "fake-microvm";
  readonly rootDir: string;
  private readonly now: () => number;
  private readonly execHandler?: (opts: SandboxExecOptions) => Promise<SandboxResult>;
  private readonly snapshotsDir: string;
  private readonly restoredDir: string;
  private readonly instances = new Map<string, FakeInstance>();
  private readonly workspaceToInstance = new Map<string, string>();
  private readonly snapshots = new Map<string, FakeSnapshotMeta>();
  private instanceSeq = 0;
  private snapshotSeq = 0;
  private restoreSeq = 0;

  constructor(options: FakeMicroVmProviderOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.execHandler = options.execHandler;
    this.rootDir = options.rootDir ?? mkdtempSync(join(tmpdir(), "dirgha-microvm-fake-"));
    this.snapshotsDir = join(this.rootDir, "snapshots");
    this.restoredDir = join(this.rootDir, "restored");
    mkdirSync(this.snapshotsDir, { recursive: true });
    mkdirSync(this.restoredDir, { recursive: true });
  }

  private elapsedSince(start: number): number {
    return Math.max(0, Math.round((this.now() - start) * 1000) / 1000);
  }

  private registerInstance(workspace: string, env: Record<string, string>): string {
    const id = `vm-${++this.instanceSeq}`;
    this.instances.set(id, { workspace, env: { ...env } });
    this.workspaceToInstance.set(workspace, id);
    return id;
  }

  async boot(workspace: string, env: Record<string, string>): Promise<MicroVmBootResult> {
    const start = this.now();
    if (!existsSync(workspace)) {
      throw new Error(`microVM workspace does not exist: ${workspace}`);
    }
    const id = this.registerInstance(workspace, env);
    return { id, bootMs: this.elapsedSince(start) };
  }

  async snapshot(
    workspace: string,
    opts?: { env?: Record<string, string> },
  ): Promise<SandboxSnapshot> {
    if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
      throw new Error(`microVM snapshot workspace is not a directory: ${workspace}`);
    }
    const instanceId = this.workspaceToInstance.get(workspace);
    const instance = instanceId ? this.instances.get(instanceId) : undefined;
    const env = { ...(opts?.env ?? instance?.env ?? {}) };
    const id = `snap-${++this.snapshotSeq}`;
    const dir = join(this.snapshotsDir, id);
    const filesDir = join(dir, "files");
    mkdirSync(dir, { recursive: true });
    cpSync(workspace, filesDir, { recursive: true });
    const createdAt = new Date().toISOString();
    const meta: FakeSnapshotMeta = {
      id,
      workspace,
      env,
      createdAt,
      dir,
      filesDir,
    };
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({ id, workspace, env, createdAt }),
      "utf8",
    );
    this.snapshots.set(id, meta);
    return { id, workspace, createdAt };
  }

  async restore(snapshotId: string): Promise<SandboxRestoreResult> {
    const start = this.now();
    const snap = this.snapshots.get(snapshotId);
    if (!snap || !existsSync(snap.filesDir)) {
      throw new Error(`Unknown microVM snapshot: ${snapshotId}`);
    }
    const workspace = join(this.restoredDir, `${snapshotId}-${++this.restoreSeq}`);
    mkdirSync(workspace, { recursive: true });
    cpSync(snap.filesDir, workspace, { recursive: true });
    const id = this.registerInstance(workspace, snap.env);
    return {
      snapshotId,
      id,
      workspace,
      env: { ...snap.env },
      bootMs: this.elapsedSince(start),
    };
  }

  async destroy(targetId: string): Promise<void> {
    const resolvedInstanceId =
      this.instances.has(targetId) ? targetId : this.workspaceToInstance.get(targetId);
    if (resolvedInstanceId) {
      const instance = this.instances.get(resolvedInstanceId)!;
      rmSync(instance.workspace, { recursive: true, force: true });
      this.workspaceToInstance.delete(instance.workspace);
      this.instances.delete(resolvedInstanceId);
      return;
    }
    const snap = this.snapshots.get(targetId);
    if (snap) {
      rmSync(snap.dir, { recursive: true, force: true });
      this.snapshots.delete(targetId);
      return;
    }
    throw new Error(`Unknown microVM id: ${targetId}`);
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    if (!this.execHandler) {
      throw new Error("FakeMicroVmProvider has no execHandler configured");
    }
    return this.execHandler(opts);
  }

  /** Test/inspection helpers. */
  hasSnapshot(id: string): boolean {
    return this.snapshots.has(id);
  }

  hasActiveInstance(id: string): boolean {
    return this.instances.has(id);
  }

  snapshotDir(id: string): string | null {
    return this.snapshots.get(id)?.dir ?? null;
  }
}

// ────────────────────────────────────────────────────────────
// Real provider adapter (shells out, bounded, no shell)
// ────────────────────────────────────────────────────────────

export interface CliMicroVmProviderOptions {
  binaryPath: string;
  /** Bound for lifecycle calls (boot/snapshot/restore/destroy). */
  timeoutMs?: number;
  maxOutputBytes?: number;
}

interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function clampTimeout(value: number | undefined, fallback: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(1, Math.min(raw, MAX_MICROVM_CLI_TIMEOUT_MS));
}

export class CliMicroVmProvider implements MicroVmProvider {
  readonly name = "cli-microvm";
  readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options: CliMicroVmProviderOptions) {
    this.binaryPath = options.binaryPath;
    this.timeoutMs = clampTimeout(options.timeoutMs, DEFAULT_MICROVM_CLI_TIMEOUT_MS);
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_MICROVM_OUTPUT_BYTES;
  }

  private run(
    args: string[],
    request: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<CliRunResult> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error(
          "microVM provider request refused: the abort signal was already set before start",
        );
        err.name = "AbortError";
        reject(err);
        return;
      }
      let settled = false;
      let timedOut = false;
      let stdout = "";
      let stderr = "";
      const child = spawn(this.binaryPath, args, {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      });
      const finish = (result: CliRunResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, clampTimeout(timeoutMs, this.timeoutMs));
      signal?.addEventListener("abort", onAbort, { once: true });

      const append = (which: "out" | "err", chunk: Buffer): void => {
        const current = which === "out" ? stdout : stderr;
        const remaining = Math.max(0, this.maxOutputBytes - Buffer.byteLength(current));
        if (remaining === 0) return;
        const text = chunk.length > remaining ? chunk.subarray(0, remaining).toString("utf8") : chunk.toString("utf8");
        if (which === "out") stdout += text;
        else stderr += text;
      };

      child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
      child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));
      child.on("error", (err: Error) => {
        finish({ stdout, stderr: `${stderr}${err.message}`, exitCode: -1, timedOut });
      });
      child.on("close", (code: number | null) => {
        finish({ stdout, stderr, exitCode: code ?? -1, timedOut });
      });
      try {
        child.stdin?.end(JSON.stringify(request ?? {}), "utf8");
      } catch {
        /* ignore stdin errors; close/error handlers settle the promise */
      }
    });
  }

  private async request<T>(
    subcommand: string,
    payload: unknown,
    timeoutMs = this.timeoutMs,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.run([subcommand], payload, timeoutMs, signal);
    if (res.timedOut) {
      throw new Error(
        `microVM provider ${subcommand} timed out after ${clampTimeout(timeoutMs, this.timeoutMs)}ms`,
      );
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim().slice(0, 300);
      throw new Error(
        `microVM provider ${subcommand} failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = res.stdout.trim() ? JSON.parse(res.stdout) : {};
    } catch (err) {
      throw new Error(
        `microVM provider ${subcommand} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return parsed as T;
  }

  async boot(workspace: string, env: Record<string, string>): Promise<MicroVmBootResult> {
    const raw = await this.request<Record<string, unknown>>("boot", { workspace, env });
    const id = typeof raw.id === "string" ? raw.id : "";
    if (!id) throw new Error("microVM provider boot response missing id");
    const bootMs = typeof raw.bootMs === "number" && Number.isFinite(raw.bootMs) ? raw.bootMs : 0;
    return { id, bootMs };
  }

  async snapshot(
    workspace: string,
    opts?: { env?: Record<string, string> },
  ): Promise<SandboxSnapshot> {
    const raw = await this.request<Record<string, unknown>>("snapshot", {
      workspace,
      env: opts?.env,
    });
    const id = typeof raw.id === "string" ? raw.id : "";
    if (!id) throw new Error("microVM provider snapshot response missing id");
    return {
      id,
      workspace: typeof raw.workspace === "string" ? raw.workspace : workspace,
      createdAt:
        typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
    };
  }

  async restore(snapshotId: string): Promise<SandboxRestoreResult> {
    const raw = await this.request<Record<string, unknown>>("restore", { id: snapshotId });
    const id = typeof raw.id === "string" ? raw.id : "";
    const workspace = typeof raw.workspace === "string" ? raw.workspace : "";
    if (!id || !workspace) {
      throw new Error("microVM provider restore response missing id or workspace");
    }
    const bootMs = typeof raw.bootMs === "number" && Number.isFinite(raw.bootMs) ? raw.bootMs : 0;
    return {
      snapshotId: typeof raw.snapshotId === "string" ? raw.snapshotId : snapshotId,
      id,
      workspace,
      env: asStringRecord(raw.env),
      bootMs,
    };
  }

  async destroy(id: string): Promise<void> {
    await this.request("destroy", { id });
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    const raw = await this.request<Record<string, unknown>>(
      "exec",
      {
        command: opts.command,
        cwd: opts.cwd,
        env: opts.env,
        readOnlyPaths: opts.readOnlyPaths ?? [],
        writablePaths: opts.writablePaths ?? [],
        networkAllowed: opts.networkAllowed,
        timeoutMs: clampTimeout(opts.timeoutMs, this.timeoutMs),
      },
      opts.timeoutMs,
      opts.signal,
    );
    return {
      stdout: typeof raw.stdout === "string" ? raw.stdout : "",
      stderr: typeof raw.stderr === "string" ? raw.stderr : "",
      exitCode: typeof raw.exitCode === "number" ? raw.exitCode : -1,
      timedOut: raw.timedOut === true,
      platform: "linux-microvm",
    };
  }
}

// ────────────────────────────────────────────────────────────
// SandboxAdapter implementation
// ────────────────────────────────────────────────────────────

export interface MicroVmBootSample {
  phase: "boot" | "restore";
  id: string;
  bootMs: number;
  at: string;
  withinBudget: boolean;
}

export interface MicroVmBootMetrics {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  budgetMs: number;
  withinBudget: boolean;
}

export interface MicroVmSandboxOptions extends MicroVmProbeOptions {
  /** Injectable probe result/function (tests). */
  probe?: () => MicroVmHostProbe;
  /** Injectable provider; defaults to CliMicroVmProvider using the probed binary. */
  provider?: MicroVmProvider;
  /** Optional hook invoked for every boot/restore measurement. */
  onBootMeasured?: (sample: MicroVmBootSample) => void;
  /** p95 boot budget used for reporting (default 2000ms per DI7 gate). */
  bootBudgetMs?: number;
  /** Bound for lifecycle CLI calls (default 30s). */
  cliTimeoutMs?: number;
}

export class MicroVmSandbox implements SandboxAdapter, SandboxSnapshotCapable {
  readonly platform = "linux-microvm" as const;
  readonly tier = "microvm" as const;
  private readonly options: MicroVmSandboxOptions;
  private readonly bootSamples: MicroVmBootSample[] = [];
  private readonly envByWorkspace = new Map<string, Record<string, string>>();
  private readonly bootBudgetMs: number;

  constructor(options: MicroVmSandboxOptions = {}) {
    this.options = options;
    this.bootBudgetMs = options.bootBudgetMs ?? DEFAULT_MICROVM_BOOT_BUDGET_MS;
  }

  capabilities(): SandboxCapabilities {
    return { ...SANDBOX_CAPABILITY_MATRIX.microvm };
  }

  probeHost(): MicroVmHostProbe {
    if (this.options.probe) return this.options.probe();
    return probeMicroVmHost({
      kvmPath: this.options.kvmPath,
      binaryPath: this.options.binaryPath,
      env: this.options.env,
      platform: this.options.platform,
      access: this.options.access,
    });
  }

  async describe(): Promise<SandboxDescriptor> {
    const probe = this.probeHost();
    return {
      tier: "microvm",
      available: probe.available,
      reason: probe.reason,
      capabilities: this.capabilities(),
    };
  }

  async available(): Promise<boolean> {
    return (await this.describe()).available;
  }

  private requireAvailable(): MicroVmHostProbe {
    const probe = this.probeHost();
    if (!probe.available) throw new MicroVmUnavailableError(probe.reason);
    return probe;
  }

  private providerFor(probe: MicroVmHostProbe): MicroVmProvider {
    if (this.options.provider) return this.options.provider;
    if (!probe.binaryPath) throw new MicroVmUnavailableError(probe.reason);
    return new CliMicroVmProvider({
      binaryPath: probe.binaryPath,
      timeoutMs: this.options.cliTimeoutMs,
    });
  }

  private recordBoot(phase: "boot" | "restore", id: string, bootMs: number): void {
    const sample: MicroVmBootSample = {
      phase,
      id,
      bootMs,
      at: new Date().toISOString(),
      withinBudget: bootMs <= this.bootBudgetMs,
    };
    this.bootSamples.push(sample);
    this.options.onBootMeasured?.(sample);
  }

  getBootMetrics(): MicroVmBootMetrics {
    const values = this.bootSamples.map((s) => s.bootMs).sort((a, b) => a - b);
    if (values.length === 0) {
      return {
        count: 0,
        p50Ms: null,
        p95Ms: null,
        maxMs: null,
        budgetMs: this.bootBudgetMs,
        withinBudget: false,
      };
    }
    const p95Ms = values[Math.ceil(0.95 * values.length) - 1];
    const p50Ms = values[Math.ceil(0.5 * values.length) - 1];
    return {
      count: values.length,
      p50Ms,
      p95Ms,
      maxMs: values[values.length - 1],
      budgetMs: this.bootBudgetMs,
      withinBudget: p95Ms <= this.bootBudgetMs,
    };
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    const probe = this.requireAvailable();
    return this.providerFor(probe).exec(opts);
  }

  async boot(
    workspace: string,
    env: Record<string, string>,
  ): Promise<MicroVmBootResult> {
    const probe = this.requireAvailable();
    const result = await this.providerFor(probe).boot(workspace, env);
    this.envByWorkspace.set(workspace, { ...env });
    this.recordBoot("boot", result.id, result.bootMs);
    return result;
  }

  async snapshot(
    workspace: string,
    opts?: { env?: Record<string, string> },
  ): Promise<SandboxSnapshot> {
    const probe = this.requireAvailable();
    const env = { ...(opts?.env ?? this.envByWorkspace.get(workspace) ?? {}) };
    return this.providerFor(probe).snapshot(workspace, { env });
  }

  async restore(id: string): Promise<SandboxRestoreResult> {
    const probe = this.requireAvailable();
    const result = await this.providerFor(probe).restore(id);
    this.envByWorkspace.set(result.workspace, { ...result.env });
    this.recordBoot("restore", result.id, result.bootMs);
    return result;
  }

  async destroy(id: string): Promise<void> {
    const probe = this.requireAvailable();
    await this.providerFor(probe).destroy(id);
  }
}
