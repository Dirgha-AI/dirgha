/**
 * fleet/gpu-launch.ts — Stage 1 GPU scheduling: provision an InstaBox GPU box
 * through the `instabox` CLI, hold one DAG GPU lease for a gang, run a
 * checkpointed workload, and always tear the box down.
 *
 * The contract with the workload (a `--gpu-cmd` running on the box) is:
 *   - env DIRGHA_RUN_DIR, DIRGHA_CHECKPOINT_EVERY, DIRGHA_RESUME_FROM,
 *     DIRGHA_TOTAL_STEPS (optional);
 *   - write `checkpoint-<step>.json` into DIRGHA_RUN_DIR every N steps;
 *   - append JSON lines to `progress.jsonl`: `{"type":"step","step":n,"loss":l}`
 *     and, when resuming, first `{"type":"resume","step":k,"loss":l}` with the
 *     restored state's loss.
 *
 * Each attempt writes a hash-chained receipt into the run's checkpoint store.
 * A resumed attempt links to the pre-interrupt checkpoint hash and must show
 * no step or loss discontinuity. Teardown (lease release + box stop, verified)
 * runs on clean exit, job failure, abort and — through the stale-run reaper —
 * after a hard crash of the controller.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  GPU_ATTEMPT_RECEIPT_SCHEMA,
  hashBytes,
  receiptHash,
  verifyAttemptChain,
  type AttemptReceipt,
  type ChainVerification,
  type CheckpointRecord,
} from "./gpu-checkpoint.js";
import {
  DagPlane,
  buildFleetNodeDoc,
  buildSandboxPolicy,
  ensureWorkerIdentity,
  fleetNodeId,
  stableRepoId,
  type GpuPlacementLabels,
} from "./dag-plane.js";

export const GPU_TYPES: Record<string, { vramGb: number; instabox: string }> = {
  t4: { vramGb: 16, instabox: "t4" },
  l4: { vramGb: 24, instabox: "l4" },
  rtx4090: { vramGb: 24, instabox: "rtx4090" },
  rtx5090: { vramGb: 32, instabox: "rtx5090" },
  a100: { vramGb: 40, instabox: "a100" },
  rtxpro6000: { vramGb: 96, instabox: "rtxpro6000" },
};

export const GPU_RUN_SCHEMA = "dirgha.gpu-run/v1";
export const REMOTE_RUN_ROOT = "/data/gpu-run";
export const REMOTE_PREFLIGHT_PATH = "/data";

export class GpuLaunchError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
    this.name = "GpuLaunchError";
  }
}

export interface GpuGangSpec {
  type: string;
  count: number;
}

export function parseGpuSpec(spec: string): GpuGangSpec {
  const text = String(spec ?? "").trim().toLowerCase();
  const match = /^([a-z0-9]+)(?::([0-9]+))?$/.exec(text);
  if (!match) throw new GpuLaunchError("invalid_gpu_spec", `--gpu takes TYPE[:COUNT] such as a100:1; got '${spec}'`);
  const type = match[1];
  if (!Object.hasOwn(GPU_TYPES, type)) {
    throw new GpuLaunchError("unknown_gpu_type", `unknown GPU type '${type}'; known types: ${Object.keys(GPU_TYPES).join(", ")}`);
  }
  const count = match[2] === undefined ? 1 : Number(match[2]);
  if (!Number.isInteger(count) || count < 1 || count > 8) {
    throw new GpuLaunchError("invalid_gpu_count", `GPU count must be 1..8; got '${match[2]}'`);
  }
  return { type, count };
}

export function gpuBoxLabels(spec: GpuGangSpec): GpuPlacementLabels {
  return { gpu: spec.type, gpu_count: spec.count, vram_gb: GPU_TYPES[spec.type].vramGb, capabilities: ["cuda"] };
}

/** Parse `--checkpoint every=N` (or legacy `every: N`). */
export function parseCheckpointEvery(raw: string): number {
  const match = /^(?:every[=:])?([0-9]+)$/i.exec(String(raw ?? "").trim());
  const every = match ? Number(match[1]) : NaN;
  if (!Number.isInteger(every) || every < 1) {
    throw new GpuLaunchError("invalid_checkpoint_interval", `--checkpoint takes 'every=N' with N >= 1; got '${raw}'`);
  }
  return every;
}

/* --------------------------- box provisioning --------------------------- */

export interface GpuBox {
  name: string;
  state: string;
  /** GPU type the provider actually allocated; checked against the request. */
  gpuType?: string;
  gpuCount?: number;
}

export interface GpuProvisioner {
  create(input: { runId: string; attempt: number; spec: GpuGangSpec }): Promise<GpuBox>;
  exec(
    box: string,
    command: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
  stop(box: string): Promise<void>;
  /** Current box state from `instabox ls`; "missing" when no box carries the name. */
  state(box: string): Promise<string>;
  measureFreeBytes(box: string): Promise<number>;
}

export type InstaboxExec = (argv: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<{ code: number; stdout: string; stderr: string }>;

function defaultInstaboxExec(argv: string[], timeoutMs?: number, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveExec) => {
    execFile(
      "instabox",
      argv,
      { maxBuffer: 16 * 1024 * 1024, ...(timeoutMs !== undefined ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {}), ...(signal ? { signal } : {}) },
      (error, stdout, stderr) => {
        const err = error as NodeJS.ErrnoException | null;
        const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
        resolveExec({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? err?.message ?? "") });
      },
    );
  });
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

const STOPPED_STATES = new Set(["stopped", "suspended", "paused", "deleted"]);

export class InstaboxGpuProvisioner implements GpuProvisioner {
  private readonly run: InstaboxExec;

  constructor(options: { exec?: InstaboxExec } = {}) {
    this.run = options.exec ?? defaultInstaboxExec;
  }

  async create(input: { runId: string; attempt: number; spec: GpuGangSpec }): Promise<GpuBox> {
    const name = `gpu-${input.runId}-a${input.attempt}`.slice(0, 60).toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const result = await this.run([
      "create",
      "--name", name,
      "--gpu", `${GPU_TYPES[input.spec.type].instabox}:${input.spec.count}`,
      "--queue",
      "--json",
    ], 15 * 60 * 1000);
    if (result.code !== 0) {
      throw new GpuLaunchError("gpu_provision_failed", `instabox create failed (exit ${result.code}): ${result.stderr.trim().slice(0, 200)}`);
    }
    const parsed = parseJsonLoose(result.stdout) as { name?: string; state?: string; gpu?: string } | null;
    const created = parsed?.name && typeof parsed.name === "string" ? parsed.name : name;
    const gpuField = typeof parsed?.gpu === "string" ? /^([a-z0-9]+)(?::([0-9]+))?$/.exec(parsed.gpu.trim().toLowerCase()) : null;
    return {
      name: created,
      state: String(parsed?.state ?? "running"),
      ...(gpuField?.[1] ? { gpuType: gpuField[1] } : {}),
      ...(gpuField?.[2] ? { gpuCount: Number(gpuField[2]) } : {}),
    };
  }

  async exec(box: string, command: string, timeoutMs?: number, signal?: AbortSignal) {
    if (signal?.aborted) return { exitCode: null, stdout: "", stderr: "aborted" };
    try {
      const result = await this.run(["exec", box, "--", "bash", "-lc", command], timeoutMs, signal);
      return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      if (signal?.aborted) return { exitCode: null, stdout: "", stderr: "aborted" };
      throw error;
    }
  }

  async stop(box: string): Promise<void> {
    const result = await this.run(["stop", box], 120_000);
    if (result.code !== 0 && !/already|stopped|not found|does not exist/i.test(result.stderr)) {
      throw new GpuLaunchError("gpu_stop_failed", `instabox stop ${box} failed (exit ${result.code}): ${result.stderr.trim().slice(0, 200)}`);
    }
  }

  async state(box: string): Promise<string> {
    const result = await this.run(["ls", "--json"], 60_000);
    if (result.code !== 0) return "unknown";
    const parsed = parseJsonLoose(result.stdout);
    const list = Array.isArray(parsed) ? parsed : (parsed as { sandboxes?: unknown[] } | null)?.sandboxes ?? [];
    const entry = (list as Array<{ name?: string; state?: string; desiredState?: string }>).find((s) => s.name === box);
    if (!entry) return "missing";
    return String(entry.state ?? entry.desiredState ?? "unknown");
  }

  async measureFreeBytes(box: string): Promise<number> {
    const result = await this.run(["exec", box, "--", "bash", "-lc", "df -B1 --output=avail /data | tail -1"], 30_000);
    const free = Number(result.stdout.trim());
    if (result.code !== 0 || !Number.isFinite(free) || free < 0) {
      throw new GpuLaunchError("gpu_measure_failed", `could not measure free disk on ${box}: ${result.stderr.trim().slice(0, 120)}`);
    }
    return free;
  }
}

/* ------------------------- checkpoint receipts -------------------------- */

export {
  GPU_ATTEMPT_RECEIPT_SCHEMA,
  hashBytes,
  receiptHash,
  verifyAttemptChain,
  type AttemptReceipt,
  type ChainVerification,
  type CheckpointRecord,
} from "./gpu-checkpoint.js";

/* ----------------------------- run state -------------------------------- */

export interface TeardownReceipt {
  box: string;
  lease_released: boolean;
  box_stopped: boolean;
  verified: boolean;
  reason: string;
  at: string;
  errors: string[];
}

export interface GpuRunState {
  schema: typeof GPU_RUN_SCHEMA;
  run_id: string;
  gpu: string;
  checkpoint_every: number;
  total_steps?: number;
  workload: string;
  attempt: number;
  box?: string;
  node_id?: string;
  lease_id?: string;
  fence_token?: number;
  lease_released?: boolean;
  status: "provisioning" | "running" | "torn_down" | "teardown_failed";
  pid: number;
  heartbeat_at_ms: number;
  teardown?: TeardownReceipt;
}

export function gpuRunsDir(stateDir: string): string {
  return join(resolve(stateDir), "gpu-runs");
}

function runDir(stateDir: string, runId: string): string {
  return join(gpuRunsDir(stateDir), runId);
}

function stateFile(stateDir: string, runId: string): string {
  return join(runDir(stateDir, runId), "run.json");
}

function receiptsFile(stateDir: string, runId: string): string {
  return join(runDir(stateDir, runId), "receipts.jsonl");
}

function checkpointsDir(stateDir: string, runId: string): string {
  return join(runDir(stateDir, runId), "checkpoints");
}

export function loadRunState(stateDir: string, runId: string): GpuRunState {
  const file = stateFile(stateDir, runId);
  if (!existsSync(file)) throw new GpuLaunchError("run_not_found", `no GPU run '${runId}' in ${gpuRunsDir(stateDir)}`);
  return JSON.parse(readFileSync(file, "utf8")) as GpuRunState;
}

export function writeRunState(stateDir: string, state: GpuRunState): void {
  mkdirSync(runDir(stateDir, state.run_id), { recursive: true });
  const file = stateFile(stateDir, state.run_id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

export function loadReceipts(stateDir: string, runId: string): AttemptReceipt[] {
  const file = receiptsFile(stateDir, runId);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as AttemptReceipt);
}

function appendReceipt(stateDir: string, runId: string, receipt: AttemptReceipt): void {
  mkdirSync(runDir(stateDir, runId), { recursive: true });
  writeFileSync(receiptsFile(stateDir, runId), `${JSON.stringify(receipt)}\n`, { flag: "a" });
}

/* ------------------------------ teardown -------------------------------- */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Release the GPU lease, stop the box and verify both. Idempotent. */
export async function teardownGpuRun(args: {
  stateDir: string;
  state: GpuRunState;
  provisioner: GpuProvisioner;
  plane: DagPlane;
  reason: string;
  settleAttempts?: number;
}): Promise<TeardownReceipt> {
  const errors: string[] = [];
  let leaseReleased = Boolean(args.state.lease_released);
  if (!leaseReleased && args.state.lease_id !== undefined && args.state.fence_token !== undefined) {
    try {
      await args.plane.release(args.state.lease_id, args.state.fence_token, "queued");
      leaseReleased = true;
      args.state.lease_released = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/stale_fence|lease_not_found|lease_not_active/.test(message)) {
        leaseReleased = true;
        args.state.lease_released = true;
      } else {
        errors.push(`lease release failed: ${message}`);
      }
    }
  } else if (args.state.lease_id === undefined) {
    leaseReleased = true;
  }
  let boxStopped = false;
  if (args.state.box) {
    try {
      await args.provisioner.stop(args.state.box);
    } catch (error) {
      errors.push(`box stop failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const attempts = Math.max(1, args.settleAttempts ?? 5);
    for (let i = 0; i < attempts; i++) {
      try {
        const current = await args.provisioner.state(args.state.box);
        if (STOPPED_STATES.has(current) || current === "missing") { boxStopped = true; break; }
      } catch (error) {
        errors.push(`box state check failed: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
      if (i < attempts - 1) await sleep(50);
    }
    if (!boxStopped && !errors.some((e) => e.startsWith("box state check"))) errors.push(`box ${args.state.box} is not stopped after stop`);
  } else {
    boxStopped = true;
  }
  const receipt: TeardownReceipt = {
    box: args.state.box ?? "",
    lease_released: leaseReleased,
    box_stopped: boxStopped,
    verified: leaseReleased && boxStopped && errors.length === 0,
    reason: args.reason,
    at: new Date().toISOString(),
    errors,
  };
  args.state.teardown = receipt;
  args.state.status = receipt.verified ? "torn_down" : "teardown_failed";
  writeRunState(args.stateDir, args.state);
  return receipt;
}

/** Stop boxes and release leases left behind by a controller that died mid-run. */
export async function reapStaleGpuRuns(args: {
  stateDir: string;
  provisioner: GpuProvisioner;
  staleMs?: number;
  now?: number;
  plane?: DagPlane;
}): Promise<Array<{ run_id: string; teardown: TeardownReceipt }>> {
  const dir = gpuRunsDir(args.stateDir);
  if (!existsSync(dir)) return [];
  const now = args.now ?? Date.now();
  const staleMs = args.staleMs ?? 30_000;
  const plane = args.plane ?? new DagPlane({ stateDir: args.stateDir });
  const reaped: Array<{ run_id: string; teardown: TeardownReceipt }> = [];
  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry, "run.json");
    if (!existsSync(file)) continue;
    let state: GpuRunState;
    try {
      state = JSON.parse(readFileSync(file, "utf8")) as GpuRunState;
    } catch {
      continue;
    }
    if (state.status === "torn_down") continue;
    if (now - state.heartbeat_at_ms < staleMs) continue;
    if (state.pid !== process.pid) {
      try {
        process.kill(state.pid, 0);
        continue;
      } catch {
        /* pid is gone: the controller crashed */
      }
    }
    const teardown = await teardownGpuRun({ stateDir: args.stateDir, state, provisioner: args.provisioner, plane, reason: "crash_reaper" });
    reaped.push({ run_id: state.run_id, teardown });
  }
  return reaped;
}

/* ----------------------------- the launch ------------------------------- */

export interface GpuLaunchOptions {
  stateDir?: string;
  gpu?: string;
  /** Steps between checkpoints; required for a fresh run, reused from state on resume. */
  checkpointEvery?: number;
  /** DAG lease TTL in seconds (default 300); renewed at a third of the TTL while the job runs. */
  ttlSeconds?: number;
  workload?: string;
  totalSteps?: number;
  resumeRunId?: string;
  runId?: string;
  repoRoot?: string;
  provisioner?: GpuProvisioner;
  /** Test seam: a DAG plane double for the node/lease lifecycle. */
  plane?: DagPlane;
  signal?: AbortSignal;
  execTimeoutMs?: number;
  heartbeatMs?: number;
  /** Remote root for run directories (default /data/gpu-run). */
  remoteRoot?: string;
  /** A run whose heartbeat is older than this is reaped as crashed (default 30s). */
  staleMs?: number;
  log?: (line: string) => void;
}

export interface GpuLaunchResult {
  run_id: string;
  attempt: number;
  status: AttemptReceipt["status"] | "failed";
  box: string;
  gpu: string;
  receipt: AttemptReceipt | null;
  receipts: AttemptReceipt[];
  chain: ChainVerification;
  teardown: TeardownReceipt;
  checkpoint_dir: string;
}

interface CollectedAttempt {
  progress: Array<{ type: string; step: number; loss: number }>;
  checkpoints: Array<{ step: number; loss: number; file: string; bytes: Buffer }>;
}

const EMPTY_COLLECTION: CollectedAttempt = { progress: [], checkpoints: [] };

function parseProgress(text: string): Array<{ type: string; step: number; loss: number }> {
  const out: Array<{ type: string; step: number; loss: number }> = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { type?: string; step?: number; loss?: number };
      if ((row.type === "step" || row.type === "resume") && Number.isInteger(row.step) && typeof row.loss === "number" && Number.isFinite(row.loss)) {
        out.push({ type: row.type, step: row.step as number, loss: row.loss });
      }
    } catch {
      /* ignore a torn trailing line */
    }
  }
  return out;
}

const TRANSFER_CHUNK_BYTES = 1024 * 1024;
const TRANSFER_ARG_RAW_BYTES = 48 * 1024;

/** Read a remote file in chunks so model-sized checkpoints do not hit argv or buffer limits. */
async function readRemoteFile(provisioner: GpuProvisioner, box: string, path: string, signal?: AbortSignal): Promise<Buffer> {
  const quoted = shellQuote(path);
  const stat = await provisioner.exec(box, `stat -c %s ${quoted} 2>/dev/null || wc -c < ${quoted} 2>/dev/null || echo 0`, 60_000, signal);
  const size = Number(stat.stdout.trim().split(/\s+/).pop());
  if (!Number.isFinite(size) || size < 0) {
    throw new GpuLaunchError("checkpoint_collect_failed", `could not size ${path} on ${box}`);
  }
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < size; offset += TRANSFER_CHUNK_BYTES) {
    const got = await provisioner.exec(
      box,
      `dd if=${quoted} bs=${TRANSFER_CHUNK_BYTES} skip=${Math.floor(offset / TRANSFER_CHUNK_BYTES)} count=1 2>/dev/null | base64 -w0 2>/dev/null || dd if=${quoted} bs=${TRANSFER_CHUNK_BYTES} skip=${Math.floor(offset / TRANSFER_CHUNK_BYTES)} count=1 2>/dev/null | base64`,
      120_000,
      signal,
    );
    if (got.exitCode !== 0 || !got.stdout.trim()) {
      throw new GpuLaunchError("checkpoint_collect_failed", `could not read ${path} from ${box} at offset ${offset}`);
    }
    chunks.push(Buffer.from(got.stdout.replace(/\s+/g, ""), "base64"));
  }
  const bytes = Buffer.concat(chunks);
  if (size > 0 && bytes.length === 0) {
    throw new GpuLaunchError("checkpoint_collect_failed", `read an empty transfer for ${path} from ${box}`);
  }
  return size === 0 ? Buffer.alloc(0) : bytes;
}

/** Write a local file to the box in small base64 chunks (argv-safe). */
async function writeRemoteFile(provisioner: GpuProvisioner, box: string, path: string, bytes: Buffer, signal?: AbortSignal): Promise<void> {
  const quoted = shellQuote(path);
  const first = await provisioner.exec(box, `: > ${quoted}`, 30_000, signal);
  if (first.exitCode !== 0) throw new GpuLaunchError("checkpoint_restore_failed", `could not create ${path} on ${box}: ${first.stderr.slice(0, 200)}`);
  for (let offset = 0; offset < bytes.length; offset += TRANSFER_ARG_RAW_BYTES) {
    const b64 = bytes.subarray(offset, offset + TRANSFER_ARG_RAW_BYTES).toString("base64");
    const wrote = await provisioner.exec(box, `printf %s ${shellQuote(b64)} | base64 -d >> ${quoted}`, 60_000, signal);
    if (wrote.exitCode !== 0) throw new GpuLaunchError("checkpoint_restore_failed", `could not write ${path} on ${box}: ${wrote.stderr.slice(0, 200)}`);
  }
}

async function collectFromBox(provisioner: GpuProvisioner, box: string, remoteDir: string, signal?: AbortSignal): Promise<CollectedAttempt> {
  const quotedDir = shellQuote(remoteDir);
  const listing = await provisioner.exec(
    box,
    `for f in ${quotedDir}/checkpoint-*.json; do [ -f "$f" ] && basename "$f"; done; true`,
    60_000,
    signal,
  );
  if (listing.exitCode !== 0) {
    throw new GpuLaunchError("checkpoint_collect_failed", `could not list checkpoints on ${box}: ${listing.stderr.trim().slice(0, 200)}`);
  }
  const progress = await provisioner.exec(box, `cat ${quotedDir}/progress.jsonl 2>/dev/null || true`, 60_000, signal);
  if (progress.exitCode !== 0) {
    throw new GpuLaunchError("checkpoint_collect_failed", `could not read progress on ${box}: ${progress.stderr.trim().slice(0, 200)}`);
  }
  const files = listing.stdout.split("\n").map((l) => l.trim()).filter((l) => /^checkpoint-[0-9]+\.json$/.test(l)).sort();
  const checkpoints: CollectedAttempt["checkpoints"] = [];
  for (const file of files) {
    const bytes = await readRemoteFile(provisioner, box, `${remoteDir}/${file}`, signal);
    let doc: { step?: number; loss?: number };
    try {
      doc = JSON.parse(bytes.toString("utf8")) as { step?: number; loss?: number };
    } catch {
      throw new GpuLaunchError("checkpoint_collect_failed", `checkpoint ${file} on ${box} is not valid JSON`);
    }
    if (!Number.isInteger(doc.step) || typeof doc.loss !== "number" || !Number.isFinite(doc.loss)) {
      throw new GpuLaunchError("checkpoint_collect_failed", `checkpoint ${file} on ${box} has no integer step and numeric loss`);
    }
    checkpoints.push({ step: doc.step as number, loss: doc.loss as number, file, bytes });
  }
  checkpoints.sort((a, b) => a.step - b.step);
  return { progress: parseProgress(progress.stdout), checkpoints };
}

function buildReceipt(args: {
  runId: string;
  attempt: number;
  box: string;
  gpu: string;
  status: AttemptReceipt["status"];
  exitCode: number | null;
  startedAt: string;
  endedAt: string;
  parent: AttemptReceipt | null;
  /** Latest checkpoint of the chain before this attempt (may come from an older receipt). */
  baseline: CheckpointRecord | null;
  collected: CollectedAttempt;
}): AttemptReceipt {
  const { collected, parent } = args;
  // A failed attempt that collected nothing claims no resume: it has no evidence
  // of what it restored, so the receipt records no progress instead.
  const noProgress = collected.progress.length === 0 && collected.checkpoints.length === 0;
  const priorLast = args.status === "failed" && noProgress ? null : args.baseline;
  const resumedFrom = priorLast ? { step: priorLast.step, loss: priorLast.loss, checkpoint_sha256: priorLast.sha256 } : null;
  const minStep = priorLast ? priorLast.step : null;
  const resumeLine = collected.progress.find((p) => p.type === "resume") ?? null;
  const steps = collected.progress.filter((p) => p.type === "step" && (minStep === null || p.step > minStep));
  const firstStepSource = steps[0] ?? null;
  const lastStep = steps.length > 0 ? steps[steps.length - 1] : null;
  const checkpoints: CheckpointRecord[] = collected.checkpoints
    .filter((c) => minStep === null || c.step > minStep)
    .map((c) => ({ step: c.step, loss: c.loss, file: c.file, sha256: hashBytes(c.bytes) }));
  const body: Omit<AttemptReceipt, "receipt_sha256"> = {
    schema: GPU_ATTEMPT_RECEIPT_SCHEMA,
    run_id: args.runId,
    attempt: args.attempt,
    box: args.box,
    gpu: args.gpu,
    status: args.status,
    exit_code: args.exitCode,
    started_at: args.startedAt,
    ended_at: args.endedAt,
    parent_receipt_sha256: parent ? parent.receipt_sha256 : null,
    resumed_from: resumedFrom,
    resume_ack: resumeLine ? { step: resumeLine.step, loss: resumeLine.loss } : null,
    first_step: firstStepSource ? firstStepSource.step : null,
    first_loss: firstStepSource ? firstStepSource.loss : null,
    last_step: lastStep ? lastStep.step : priorLast ? priorLast.step : null,
    last_loss: lastStep ? lastStep.loss : priorLast ? priorLast.loss : null,
    checkpoints,
  };
  return { ...body, receipt_sha256: receiptHash(body) };
}

const RUN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export async function runGpuLaunch(options: GpuLaunchOptions): Promise<GpuLaunchResult> {
  const stateDir = resolve(options.stateDir ?? join(homedir(), ".dirgha", "fleet-dag"));
  const provisioner = options.provisioner ?? new InstaboxGpuProvisioner();
  const log = options.log ?? (() => {});

  let prior: GpuRunState | null = null;
  let receipts: AttemptReceipt[] = [];
  let runId: string;
  let gpu: GpuGangSpec;
  let workload: string | undefined = options.workload;
  let totalSteps = options.totalSteps;
  if (options.resumeRunId) {
    prior = loadRunState(stateDir, options.resumeRunId);
    receipts = loadReceipts(stateDir, options.resumeRunId);
    if (prior.attempt < receipts.length) {
      throw new GpuLaunchError("run_state_inconsistent", `run ${prior.run_id} state records attempt ${prior.attempt} but ${receipts.length} receipts exist`);
    }
    runId = prior.run_id;
    gpu = parseGpuSpec(options.gpu ?? prior.gpu);
    workload = options.workload || prior.workload;
    totalSteps = options.totalSteps ?? prior.total_steps;
  } else {
    if (!options.gpu) throw new GpuLaunchError("gpu_spec_required", "--gpu TYPE[:COUNT] is required for a GPU launch");
    gpu = parseGpuSpec(options.gpu);
    runId = options.runId ?? randomUUID().slice(0, 8);
    if (RUN_ID_RE.test(runId) && existsSync(stateFile(stateDir, runId))) {
      throw new GpuLaunchError("run_exists", `run '${runId}' already exists; resume it with --resume ${runId} or pick another run id`);
    }
  }
  if (!RUN_ID_RE.test(runId)) {
    throw new GpuLaunchError("invalid_run_id", `run id '${runId}' must match ^[a-z0-9][a-z0-9._-]{0,47}$`);
  }
  if (!prior && !workload) throw new GpuLaunchError("workload_required", "--gpu-cmd <command> is required: the checkpointed training command to run on the GPU box");
  const every = options.checkpointEvery ?? prior?.checkpoint_every;
  if (every === undefined || !Number.isInteger(every) || every < 1) {
    throw new GpuLaunchError("invalid_checkpoint_interval", "--checkpoint every=N (N >= 1) is required for a GPU launch");
  }
  const parentReceipt = receipts.length > 0 ? receipts[receipts.length - 1] : null;
  const existingChain = verifyAttemptChain(receipts);
  if (receipts.length > 0 && !existingChain.ok) {
    throw new GpuLaunchError("receipt_chain_broken", `existing receipt chain for run ${runId} does not verify: ${existingChain.errors.join("; ")}`);
  }
  const baselineReceipt = [...receipts].reverse().find((r) => r.checkpoints.length > 0) ?? null;
  const baselineCheckpoint = baselineReceipt ? baselineReceipt.checkpoints[baselineReceipt.checkpoints.length - 1] : null;
  if (prior && !baselineCheckpoint) {
    throw new GpuLaunchError("no_checkpoint_to_resume", `run ${runId} has no checkpoint to resume from`);
  }
  // The launch counter names the box, node and remote dir and is persisted with
  // the run state; the receipt attempt is the chain position, so a hard crash
  // before a receipt is written never leaves a gap in the chain.
  const launchAttempt = (prior?.attempt ?? 0) + 1;
  const attempt = receipts.length + 1;

  const plane = options.plane ?? new DagPlane({ stateDir });
  await plane.init();
  // A resume overwrites run.json, so the prior attempt must be torn down first:
  // a crashed or half-torn-down attempt would otherwise orphan its box and lease.
  if (prior && (prior.status !== "torn_down" || prior.teardown?.verified !== true)) {
    const staleMs = options.staleMs ?? 30_000;
    const heartbeatFresh = Date.now() - prior.heartbeat_at_ms < staleMs;
    let priorAlive = prior.pid === process.pid;
    if (!priorAlive) {
      try {
        process.kill(prior.pid, 0);
        priorAlive = true;
      } catch {
        priorAlive = false;
      }
    }
    if (priorAlive && heartbeatFresh) {
      throw new GpuLaunchError("run_active", `run ${runId} is still active (pid ${prior.pid}); wait for it to finish or crash before resuming`);
    }
    const priorTeardown = await teardownGpuRun({ stateDir, state: prior, provisioner, plane, reason: "resume_preempt" });
    if (!priorTeardown.verified) {
      throw new GpuLaunchError(
        "prior_teardown_failed",
        `prior attempt of run ${runId} could not be torn down: ${priorTeardown.errors.join("; ")}`,
      );
    }
    log(`[gpu] tore down the prior attempt of run ${runId} (box ${priorTeardown.box || "(none)"}) before resuming`);
  }
  // Zero-idle sweep: tear down boxes left running by a controller that died mid-run.
  try {
    const reaped = await reapStaleGpuRuns({ stateDir, provisioner, plane, staleMs: options.staleMs ?? 30_000 });
    for (const r of reaped) log(`[gpu] reaped stale run ${r.run_id} on ${r.teardown.box} (verified=${r.teardown.verified})`);
  } catch (error) {
    log(`[gpu] stale-run reaper failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  const repoId = stableRepoId(repoRoot);
  const nodeId = fleetNodeId(`gpu-${runId}`, `attempt-${launchAttempt}`);
  const remoteDir = `${(options.remoteRoot ?? REMOTE_RUN_ROOT).replace(/\/+$/, "")}/${runId}/attempt-${launchAttempt}`;
  const checkpointDir = checkpointsDir(stateDir, runId);
  mkdirSync(checkpointDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const state: GpuRunState = {
    schema: GPU_RUN_SCHEMA,
    run_id: runId,
    gpu: `${gpu.type}:${gpu.count}`,
    checkpoint_every: every,
    ...(totalSteps !== undefined ? { total_steps: totalSteps } : {}),
    workload: workload ?? "",
    attempt: launchAttempt,
    node_id: nodeId,
    status: "provisioning",
    pid: process.pid,
    heartbeat_at_ms: Date.now(),
  };
  writeRunState(stateDir, state);

  const heartbeatMs = Math.max(50, options.heartbeatMs ?? 2000);
  const heartbeat = setInterval(() => {
    state.heartbeat_at_ms = Date.now();
    try { writeRunState(stateDir, state); } catch { /* best effort */ }
  }, heartbeatMs);
  heartbeat.unref?.();

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  let box = "";
  let teardownReason = "clean_exit";
  let resultStatus: AttemptReceipt["status"] = "failed";
  let exitCode: number | null = null;
  let collected: CollectedAttempt = EMPTY_COLLECTION;
  let receipt: AttemptReceipt | null = null;
  let teardown: TeardownReceipt | undefined;
  let leaseTimer: ReturnType<typeof setInterval> | undefined;
  let leaseRenewalError: string | null = null;

  try {
    // Provision the GPU box through the instabox CLI.
    const created = await provisioner.create({ runId, attempt: launchAttempt, spec: gpu });
    box = created.name;
    state.box = box;
    state.heartbeat_at_ms = Date.now();
    writeRunState(stateDir, state);
    if (created.gpuType !== undefined && created.gpuType !== gpu.type) {
      throw new GpuLaunchError("gpu_box_mismatch", `requested gpu ${gpu.type} but the box was provisioned with ${created.gpuType}`);
    }
    if (created.gpuCount !== undefined && created.gpuCount !== gpu.count) {
      throw new GpuLaunchError("gpu_box_mismatch", `requested ${gpu.count} GPU(s) but the box was provisioned with ${created.gpuCount}`);
    }
    state.status = "running";
    state.heartbeat_at_ms = Date.now();
    writeRunState(stateDir, state);
    log(`[gpu] box ${box} (${state.gpu}) provisioned for run ${runId} attempt ${launchAttempt}`);

    // Admission: a 10 GiB disk preflight on the new box, then a GPU-labeled DAG node + lease.
    const freeBytes = await provisioner.measureFreeBytes(box);
    await plane.preflightMeasured(box, REMOTE_PREFLIGHT_PATH, freeBytes);
    const policyPath = join(stateDir, "fleet-sandbox-policy.json");
    if (!existsSync(policyPath)) writeFileSync(policyPath, JSON.stringify(buildSandboxPolicy()), { mode: 0o600 });
    const doc = buildFleetNodeDoc({
      nodeId,
      title: `gpu ${state.gpu} run ${runId} attempt ${launchAttempt}`,
      repoId,
      scopePath: `gpu/${runId}/`,
      box,
      labels: { gpu: gpu.type, gpu_count: gpu.count, vram_gb: GPU_TYPES[gpu.type].vramGb, capabilities: ["cuda"] },
    });
    const nodeFile = join(runDir(stateDir, runId), `node-a${launchAttempt}.json`);
    writeFileSync(nodeFile, JSON.stringify(doc), "utf8");
    await plane.addNode(nodeFile);
    const workerId = `gpu-${runId}-a${launchAttempt}`.slice(0, 64);
    ensureWorkerIdentity(workerId);
    const ttlSeconds = options.ttlSeconds ?? 300;
    const lease = await plane.claim({
      workerId,
      nodeId,
      box,
      policyPath,
      boxLabels: gpuBoxLabels(gpu),
      ttlSeconds,
    });
    state.lease_id = lease.lease_id;
    state.fence_token = lease.fence_token;
    state.heartbeat_at_ms = Date.now();
    writeRunState(stateDir, state);
    log(`[gpu] lease ${lease.lease_id} fence ${lease.fence_token} held for ${nodeId} on ${box}`);

    // Keep the GPU lease alive for runs longer than its TTL; a lost lease aborts the job.
    leaseTimer = setInterval(() => {
      void plane.renewLease(lease.lease_id, lease.fence_token, ttlSeconds).catch((error) => {
        leaseRenewalError = error instanceof Error ? error.message : String(error);
        controller.abort();
      });
    }, Math.max(1000, Math.floor((ttlSeconds * 1000) / 3)));
    leaseTimer.unref?.();

    // Restore the pre-interrupt checkpoint onto the fresh box when resuming.
    const resumeCheckpoint = baselineCheckpoint;
    let resumePath = "";
    if (resumeCheckpoint) {
      const local = join(checkpointDir, resumeCheckpoint.file);
      if (!existsSync(local)) throw new GpuLaunchError("checkpoint_missing", `resume checkpoint ${resumeCheckpoint.file} is missing from ${checkpointDir}`);
      const bytes = readFileSync(local);
      if (hashBytes(bytes) !== resumeCheckpoint.sha256) {
        throw new GpuLaunchError("checkpoint_corrupt", `resume checkpoint ${resumeCheckpoint.file} does not match its recorded sha256`);
      }
      const mkdir = await provisioner.exec(box, `mkdir -p ${shellQuote(remoteDir)}`, 30_000, controller.signal);
      if (mkdir.exitCode !== 0) throw new GpuLaunchError("checkpoint_restore_failed", `could not create ${remoteDir} on ${box}`);
      await writeRemoteFile(provisioner, box, `${remoteDir}/${resumeCheckpoint.file}`, bytes, controller.signal);
      resumePath = `${remoteDir}/${resumeCheckpoint.file}`;
    }

    const env = [
      `DIRGHA_RUN_ID=${shellQuote(runId)}`,
      `DIRGHA_RUN_DIR=${shellQuote(remoteDir)}`,
      `DIRGHA_CHECKPOINT_EVERY=${shellQuote(String(every))}`,
      `DIRGHA_RESUME_FROM=${shellQuote(resumePath)}`,
      ...(totalSteps !== undefined ? [`DIRGHA_TOTAL_STEPS=${shellQuote(String(totalSteps))}`] : []),
    ].join(" ");
    const command = `mkdir -p ${shellQuote(remoteDir)} && cd ${shellQuote(remoteDir)} && ${env} bash -lc ${shellQuote(workload ?? "true")}`;
    const run = await provisioner.exec(box, command, options.execTimeoutMs, controller.signal);
    exitCode = run.exitCode;
    if (leaseRenewalError) {
      resultStatus = "failed";
      teardownReason = `lease_lost: ${String(leaseRenewalError).slice(0, 80)}`;
    } else if (controller.signal.aborted) {
      resultStatus = "interrupted";
      teardownReason = "aborted";
    } else if (exitCode === 0) {
      resultStatus = "completed";
    } else {
      resultStatus = "interrupted";
      teardownReason = "job_interrupted";
    }
    log(`[gpu] workload exited ${String(exitCode)} (${resultStatus})`);

    // Collect whatever checkpoints and progress the attempt produced. A failed
    // transfer fails the attempt: a completed job whose checkpoints never left
    // the box must not be recorded as a success.
    let collectionError: string | null = null;
    try {
      collected = await collectFromBox(provisioner, box, remoteDir);
    } catch (error) {
      collectionError = error instanceof Error ? error.message : String(error);
    }
    for (const c of collected.checkpoints) writeFileSync(join(checkpointDir, c.file), c.bytes);
    if (collectionError) {
      resultStatus = "failed";
      teardownReason = `collect_failed: ${collectionError.slice(0, 80)}`;
      log(`[gpu] checkpoint collection failed: ${collectionError.slice(0, 160)}`);
    }

    receipt = buildReceipt({
      runId,
      attempt,
      box,
      gpu: state.gpu,
      status: resultStatus,
      exitCode,
      startedAt,
      endedAt: new Date().toISOString(),
      parent: parentReceipt,
      baseline: baselineCheckpoint,
      collected,
    });
    appendReceipt(stateDir, runId, receipt);
    receipts = [...receipts, receipt];
  } catch (error) {
    resultStatus = "failed";
    teardownReason = `error:${error instanceof Error ? error.message.slice(0, 80) : String(error)}`;
    // Record the failed attempt so the chain keeps one receipt per attempt and
    // the next resume continues at the next chain position.
    if (!receipt) {
      receipt = buildReceipt({
        runId,
        attempt,
        box,
        gpu: state.gpu,
        status: "failed",
        exitCode,
        startedAt,
        endedAt: new Date().toISOString(),
        parent: parentReceipt,
        baseline: baselineCheckpoint,
        collected,
      });
      appendReceipt(stateDir, runId, receipt);
      receipts = [...receipts, receipt];
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    if (leaseTimer) clearInterval(leaseTimer);
    options.signal?.removeEventListener("abort", onParentAbort);
    state.attempt = launchAttempt;
    teardown = await teardownGpuRun({ stateDir, state, provisioner, plane, reason: teardownReason });
    log(`[gpu] teardown ${teardown.verified ? "verified" : "FAILED"} on ${teardown.box || "(no box)"}: lease_released=${teardown.lease_released} box_stopped=${teardown.box_stopped}`);
  }

  const chain = verifyAttemptChain(receipts);
  return {
    run_id: runId,
    attempt,
    status: resultStatus,
    box,
    gpu: state.gpu,
    receipt,
    receipts,
    chain,
    teardown: teardown!,
    checkpoint_dir: checkpointDir,
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
