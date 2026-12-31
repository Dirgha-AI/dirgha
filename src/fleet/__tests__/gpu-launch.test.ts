import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GpuLaunchError,
  parseCheckpointEvery,
  parseGpuSpec,
  reapStaleGpuRuns,
  runGpuLaunch,
  loadRunState,
  writeRunState,
  type GpuBox,
  type GpuGangSpec,
  type GpuProvisioner,
} from "../gpu-launch.js";
import type { DagPlane } from "../dag-plane.js";
import { fleetNodeId } from "../dag-plane.js";

const JOB = `
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.DIRGHA_RUN_DIR;
const every = Number(process.env.DIRGHA_CHECKPOINT_EVERY);
const total = Number(process.env.DIRGHA_TOTAL_STEPS);
const progress = join(dir, "progress.jsonl");
const lossAt = (s) => Math.round((10 - s * 0.5) * 100) / 100;
let start = 0;
let loss = 0;
if (process.env.DIRGHA_RESUME_FROM) {
  const ck = JSON.parse(readFileSync(process.env.DIRGHA_RESUME_FROM, "utf8"));
  start = ck.step; loss = ck.loss;
  appendFileSync(progress, JSON.stringify({ type: "resume", step: start, loss }) + "\\n");
}
for (let step = start + 1; step <= total; step++) {
  loss = lossAt(step);
  appendFileSync(progress, JSON.stringify({ type: "step", step, loss }) + "\\n");
  if (step % every === 0 || step === total) {
    writeFileSync(join(dir, "checkpoint-" + step + ".json"), JSON.stringify({ schema: "dirgha.gpu.checkpoint/v1", step, loss, state: "s" + step }));
  }
  if (process.env.FAKE_STOP_AFTER_STEP && step === Number(process.env.FAKE_STOP_AFTER_STEP)) process.exit(42);
}
`;

class FakeProvisioner implements GpuProvisioner {
  boxes = new Map<string, GpuBox>();
  created: string[] = [];
  stopped: string[] = [];
  execOverride?: (box: string, command: string) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

  async create(input: { runId: string; attempt: number; spec: GpuGangSpec }): Promise<GpuBox> {
    const name = `gpu-${input.runId}-a${input.attempt}`;
    const box = { name, state: "running" };
    this.boxes.set(name, box);
    this.created.push(name);
    return box;
  }

  async exec(box: string, command: string, timeoutMs?: number) {
    if (this.execOverride) return this.execOverride(box, command);
    const current = this.boxes.get(box);
    if (!current || current.state !== "running") {
      return { exitCode: 1, stdout: "", stderr: `instabox: sandbox ${box} is stopped` };
    }
    const r = spawnSync("bash", ["-lc", command], { encoding: "utf8", timeout: timeoutMs ?? 60_000 });
    return { exitCode: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  async stop(box: string): Promise<void> {
    const current = this.boxes.get(box);
    if (current) current.state = "stopped";
    this.stopped.push(box);
  }

  async state(box: string): Promise<string> {
    return this.boxes.get(box)?.state ?? "missing";
  }

  async measureFreeBytes(): Promise<number> {
    return 16 * 1024 ** 3;
  }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "gpu-launch-"));
  const jobFile = join(root, "job.cjs");
  writeFileSync(jobFile, JOB);
  return {
    root,
    stateDir: join(root, "dag"),
    remoteRoot: join(root, "remote"),
    workload: `node ${jobFile}`,
  };
}

class FakePlane {
  nodes = new Map<string, { id: string; state: string; labels?: Record<string, unknown> }>();
  claims: Array<{ nodeId: string; box: string; boxLabels?: Record<string, unknown> }> = [];
  activeLease: { lease_id: string; fence_token: number; node_id: string } | null = null;
  preflights: Array<{ box: string; path: string; freeBytes: number }> = [];
  released: Array<{ leaseId: string; fenceToken: number; state: string }> = [];
  refuseClaim?: string;

  async init() {
    return { schema_version: 11, applied: [] };
  }
  async preflightMeasured(box: string, path: string, freeBytes: number) {
    this.preflights.push({ box, path, freeBytes });
    return { preflight_id: "pf-1", participating: true, free_bytes: freeBytes };
  }
  async addNode(file: string) {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { id: string; state: string; labels?: Record<string, unknown> };
    if (this.nodes.has(doc.id)) throw new Error(`duplicate_node: node ${doc.id} already exists`);
    this.nodes.set(doc.id, doc);
    return { node: doc, spec_sha256: "a".repeat(64) };
  }
  async claim(input: { workerId: string; nodeId: string; box: string; boxLabels?: Record<string, unknown> }) {
    if (this.refuseClaim) throw new Error(this.refuseClaim);
    this.claims.push({ nodeId: input.nodeId, box: input.box, boxLabels: input.boxLabels });
    const node = this.nodes.get(input.nodeId);
    if (node) node.state = "leased";
    this.activeLease = { lease_id: `lease-${this.claims.length}`, fence_token: this.claims.length, node_id: input.nodeId };
    return { lease_id: this.activeLease.lease_id, node_id: input.nodeId, owner: `crew:${input.workerId}`, fence_token: this.activeLease.fence_token, expires_at_ms: Date.now() + 300_000, acquired_at_ms: Date.now(), ttl_s: 300, paths: [], gpu: { gpu_type: "a100", gpu_count: 1, vram_gb: 40 } };
  }
  async renewLease(leaseId: string, fenceToken: number) {
    if (this.activeLease && this.activeLease.lease_id === leaseId && this.activeLease.fence_token === fenceToken) {
      return { lease_id: leaseId, fence_token: fenceToken, expires_at_ms: Date.now() + 300_000 };
    }
    throw new Error("lease_expired: lease is no longer active");
  }
  async release(leaseId: string, fenceToken: number, state = "queued") {
    this.released.push({ leaseId, fenceToken, state });
    if (this.activeLease && this.activeLease.lease_id === leaseId) {
      const node = this.nodes.get(this.activeLease.node_id);
      if (node) node.state = state;
      this.activeLease = null;
    }
    return { lease_id: leaseId, node_state: state };
  }
}

describe("gpu launch parsing and receipt chain", () => {
  it("parses GPU specs and refuses unknown types or bad checkpoint intervals", () => {
    expect(parseGpuSpec("a100:1")).toEqual({ type: "a100", count: 1 });
    expect(parseGpuSpec("l4")).toEqual({ type: "l4", count: 1 });
    expect(() => parseGpuSpec("h100:1")).toThrow(GpuLaunchError);
    expect(() => parseGpuSpec("a100:0")).toThrow(GpuLaunchError);
    expect(() => parseGpuSpec("constructor")).toThrow(GpuLaunchError);
    expect(() => parseGpuSpec("__proto__")).toThrow(GpuLaunchError);
    expect(parseCheckpointEvery("every=2")).toBe(2);
    expect(() => parseCheckpointEvery("every=0")).toThrow(GpuLaunchError);
  });

});

describe("gpu launch lifecycle", () => {
  it("runs a checkpointed workload, verifies the chain and tears the box down on clean exit", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    const result = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      checkpointEvery: 2,
      totalSteps: 4,
      workload: env.workload,
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(result.status).toBe("completed");
    expect(result.attempt).toBe(1);
    expect(result.chain.ok).toBe(true);
    expect(result.receipt?.checkpoints.map((c) => c.step)).toEqual([2, 4]);
    expect(result.teardown).toMatchObject({ verified: true, box_stopped: true, lease_released: true, reason: "clean_exit" });
    expect(provisioner.boxes.get(result.box)?.state).toBe("stopped");
    expect(plane.activeLease).toBeNull();
    expect(plane.released).toEqual([{ leaseId: "lease-1", fenceToken: 1, state: "queued" }]);
    const node = plane.nodes.get(loadRunState(env.stateDir, result.run_id).node_id!)!;
    expect(node.state).toBe("queued");
    expect(node.labels).toEqual({ gpu: "a100", gpu_count: 1, vram_gb: 40, capabilities: ["cuda"] });
    expect(plane.claims[0]).toMatchObject({ box: result.box, boxLabels: { gpu: "a100", gpu_count: 1, vram_gb: 40, capabilities: ["cuda"] } });
    expect(plane.preflights).toEqual([{ box: result.box, path: "/data", freeBytes: 16 * 1024 ** 3 }]);
    expect(existsSync(join(result.checkpoint_dir, "checkpoint-4.json"))).toBe(true);
  });

  it("interrupts after a checkpoint, resumes on a fresh box and keeps step and loss continuity", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    process.env.FAKE_STOP_AFTER_STEP = "2";
    let first;
    try {
      first = await runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "l4:1",
        checkpointEvery: 2,
        totalSteps: 6,
        workload: env.workload,
        runId: "resume1",
        provisioner,
        plane: plane as unknown as DagPlane,
      });
    } finally {
      delete process.env.FAKE_STOP_AFTER_STEP;
    }
    expect(first.status).toBe("interrupted");
    expect(first.chain.ok).toBe(true);
    expect(first.receipt?.checkpoints.map((c) => c.step)).toEqual([2]);
    expect(first.teardown).toMatchObject({ verified: true, box_stopped: true, lease_released: true });

    const firstBox = first.box;
    const second = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "l4:1",
      totalSteps: 6,
      workload: env.workload,
      resumeRunId: "resume1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(second.status).toBe("completed");
    expect(second.attempt).toBe(2);
    expect(second.box).not.toBe(firstBox);
    expect(provisioner.created).toEqual([firstBox, second.box]);
    expect(second.chain).toMatchObject({ ok: true, attempts: 2, continuity: { steps: true, loss: true, links: true } });
    const [r1, r2] = second.receipts;
    expect(r2.resumed_from?.checkpoint_sha256).toBe(r1.checkpoints[0].sha256);
    expect(r2.resumed_from?.step).toBe(2);
    expect(r2.resume_ack).toEqual({ step: 2, loss: 9 });
    expect(r2.first_step).toBe(3);
    expect(r2.checkpoints.map((c) => c.step)).toEqual([4, 6]);
    expect(r2.parent_receipt_sha256).toBe(r1.receipt_sha256);
    expect(second.teardown).toMatchObject({ verified: true, box_stopped: true, lease_released: true });
    expect(provisioner.stopped).toEqual([firstBox, second.box]);
    expect(plane.claims).toHaveLength(2);
    expect(plane.claims[1].boxLabels).toEqual({ gpu: "l4", gpu_count: 1, vram_gb: 24, capabilities: ["cuda"] });
    expect(plane.released.map((r) => r.state)).toEqual(["queued", "queued"]);
    expect(plane.activeLease).toBeNull();
  });

  it("tears the box down and releases the lease when the run crashes", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    let realised = "";
    provisioner.execOverride = async () => {
      throw new Error("controller lost the box connection");
    };
    await expect(
      runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "t4:1",
        checkpointEvery: 1,
        totalSteps: 2,
        workload: env.workload,
        runId: "crash1",
        provisioner,
        plane: plane as unknown as DagPlane,
      }),
    ).rejects.toThrow(/controller lost the box connection/);
    const state = loadRunState(env.stateDir, "crash1");
    realised = state.box ?? "";
    expect(realised).toBe("gpu-crash1-a1");
    expect(state.status).toBe("torn_down");
    expect(state.teardown).toMatchObject({ verified: true, box_stopped: true, lease_released: true });
    expect(provisioner.boxes.get(realised)?.state).toBe("stopped");
    expect(plane.activeLease).toBeNull();
    expect(plane.released).toHaveLength(1);
  });

  it("reaps a box and lease left behind by a crashed controller", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    const run = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      checkpointEvery: 2,
      totalSteps: 2,
      workload: env.workload,
      runId: "reap1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    const state = loadRunState(env.stateDir, "reap1");
    const deadPid = 2 ** 22 + 12345;
    const crashed = {
      ...state,
      status: "running" as const,
      pid: deadPid,
      heartbeat_at_ms: Date.now() - 60_000,
      teardown: undefined,
      lease_released: false,
      lease_id: state.lease_id,
      fence_token: state.fence_token,
    };
    writeRunState(env.stateDir, crashed);
    provisioner.boxes.get(state.box!)!.state = "running";
    plane.activeLease = { lease_id: state.lease_id!, fence_token: state.fence_token!, node_id: state.node_id! };
    const reaped = await reapStaleGpuRuns({ stateDir: env.stateDir, provisioner, staleMs: 30_000, plane: plane as unknown as DagPlane });
    expect(reaped).toHaveLength(1);
    expect(reaped[0].teardown).toMatchObject({ verified: true, box_stopped: true, lease_released: true, reason: "crash_reaper" });
    expect(plane.released).toHaveLength(2);
    expect(plane.activeLease).toBeNull();
    expect(provisioner.boxes.get(state.box!)?.state).toBe("stopped");
    expect(loadRunState(env.stateDir, "reap1").status).toBe("torn_down");
    expect(run.run_id).toBe("reap1");
    const stored = JSON.parse(readFileSync(join(env.stateDir, "gpu-runs", "reap1", "receipts.jsonl"), "utf8").trim());
    expect(stored.receipt_sha256).toBe(run.receipt!.receipt_sha256);
  });

  it("keeps a failed teardown retryable so the reaper can stop a leaked box", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    const realStop = provisioner.stop.bind(provisioner);
    let failStop = true;
    provisioner.stop = async (boxName: string) => {
      if (failStop) throw new Error("instabox stop failed: 503");
      await realStop(boxName);
    };
    const run = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      checkpointEvery: 2,
      totalSteps: 2,
      workload: env.workload,
      runId: "leak1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(run.teardown.verified).toBe(false);
    expect(run.teardown.box_stopped).toBe(false);
    expect(loadRunState(env.stateDir, "leak1").status).toBe("teardown_failed");
    failStop = false;
    const stale = { ...loadRunState(env.stateDir, "leak1"), pid: 2 ** 22 + 12345, heartbeat_at_ms: Date.now() - 60_000 };
    writeRunState(env.stateDir, stale);
    const reaped = await reapStaleGpuRuns({ stateDir: env.stateDir, provisioner, staleMs: 30_000, plane: plane as unknown as DagPlane });
    expect(reaped.map((r) => r.run_id)).toContain("leak1");
    expect(loadRunState(env.stateDir, "leak1").status).toBe("torn_down");
    expect(provisioner.boxes.get(run.box)?.state).toBe("stopped");
  });

  it("fails the attempt when checkpoint collection fails instead of reporting success", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    const realExec = provisioner.exec.bind(provisioner);
    const override = async (boxName: string, command: string, timeoutMs?: number) => {
      if (command.includes("dd if=")) return { exitCode: 1, stdout: "", stderr: "transfer failed" };
      provisioner.execOverride = undefined;
      try {
        return await realExec(boxName, command, timeoutMs);
      } finally {
        provisioner.execOverride = override;
      }
    };
    provisioner.execOverride = override;
    const run = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      checkpointEvery: 2,
      totalSteps: 4,
      workload: env.workload,
      runId: "collect1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(run.status).toBe("failed");
    expect(run.receipt?.status).toBe("failed");
    expect(run.chain.ok).toBe(true);
    expect(run.teardown.verified).toBe(true);
  });

  it("tears down a prior attempt that was left running before resuming", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    process.env.FAKE_STOP_AFTER_STEP = "2";
    let first;
    try {
      first = await runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "a100:1",
        checkpointEvery: 2,
        totalSteps: 6,
        workload: env.workload,
        runId: "preempt1",
        provisioner,
        plane: plane as unknown as DagPlane,
      });
    } finally {
      delete process.env.FAKE_STOP_AFTER_STEP;
    }
    const prior = loadRunState(env.stateDir, "preempt1");
    provisioner.boxes.get(first.box)!.state = "running";
    plane.activeLease = { lease_id: prior.lease_id!, fence_token: prior.fence_token!, node_id: prior.node_id! };
    writeRunState(env.stateDir, { ...prior, status: "running", teardown: undefined, lease_released: false, pid: 2 ** 22 + 12345, heartbeat_at_ms: Date.now() });
    const second = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      totalSteps: 6,
      workload: env.workload,
      resumeRunId: "preempt1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(second.status).toBe("completed");
    expect(second.attempt).toBe(2);
    expect(second.chain.ok).toBe(true);
    expect(provisioner.boxes.get(first.box)?.state).toBe("stopped");
    expect(second.teardown.verified).toBe(true);
    expect(plane.released.map((r) => r.state)).toEqual(["queued", "queued", "queued"]);
    expect(plane.activeLease).toBeNull();
  });

  it("records a failed attempt receipt so the chain stays contiguous across resumes", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    process.env.FAKE_STOP_AFTER_STEP = "2";
    let first;
    try {
      first = await runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "a100:1",
        checkpointEvery: 2,
        totalSteps: 6,
        workload: env.workload,
        runId: "chain1",
        provisioner,
        plane: plane as unknown as DagPlane,
      });
    } finally {
      delete process.env.FAKE_STOP_AFTER_STEP;
    }
    expect(first.status).toBe("interrupted");
    plane.refuseClaim = "gpu_lease_busy: another lease is active on this box";
    await expect(
      runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "a100:1",
        totalSteps: 6,
        workload: env.workload,
        resumeRunId: "chain1",
        provisioner,
        plane: plane as unknown as DagPlane,
      }),
    ).rejects.toThrow(/gpu_lease_busy/);
    plane.refuseClaim = undefined;
    const third = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      totalSteps: 6,
      workload: env.workload,
      resumeRunId: "chain1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(third.status).toBe("completed");
    expect(third.attempt).toBe(3);
    expect(third.receipts.map((r) => [r.attempt, r.status])).toEqual([
      [1, "interrupted"],
      [2, "failed"],
      [3, "completed"],
    ]);
    expect(third.chain).toMatchObject({ ok: true, attempts: 3, continuity: { steps: true, loss: true, links: true } });
    expect(third.receipts[2].resumed_from?.checkpoint_sha256).toBe(third.receipts[0].checkpoints[0].sha256);
  });

  it("keeps the receipt chain contiguous after a hard crash that left no receipt", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    process.env.FAKE_STOP_AFTER_STEP = "2";
    let first;
    try {
      first = await runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "a100:1",
        checkpointEvery: 2,
        totalSteps: 6,
        workload: env.workload,
        runId: "crash2",
        provisioner,
        plane: plane as unknown as DagPlane,
      });
    } finally {
      delete process.env.FAKE_STOP_AFTER_STEP;
    }
    expect(first.status).toBe("interrupted");
    const prior = loadRunState(env.stateDir, "crash2");
    // Simulate a controller killed mid-attempt 2: state advanced, the attempt-2
    // node was registered, no receipt was written and the box is gone.
    const crashedNode = fleetNodeId("gpu-crash2", "attempt-2");
    plane.nodes.set(crashedNode, { id: crashedNode, state: "leased" });
    writeRunState(env.stateDir, {
      ...prior,
      attempt: 2,
      status: "running",
      teardown: undefined,
      lease_released: false,
      box: "gpu-crash2-a2",
      pid: 2 ** 22 + 12345,
      heartbeat_at_ms: Date.now() - 60_000,
    });
    const resumed = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      totalSteps: 6,
      workload: env.workload,
      resumeRunId: "crash2",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.box).toContain("a3");
    expect([...plane.nodes.keys()].filter((id) => id.includes("attempt-3"))).toHaveLength(1);
    expect(plane.nodes.has(crashedNode)).toBe(true);
    expect(resumed.receipts.map((r) => [r.attempt, r.status])).toEqual([
      [1, "interrupted"],
      [2, "completed"],
    ]);
    expect(resumed.receipt?.attempt).toBe(2);
    expect(resumed.chain).toMatchObject({ ok: true, attempts: 2, continuity: { steps: true, loss: true, links: true } });
  });

  it("fails the attempt when the checkpoint listing fails", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    const realExec = provisioner.exec.bind(provisioner);
    const override = async (boxName: string, command: string, timeoutMs?: number) => {
      if (command.includes("basename")) return { exitCode: 1, stdout: "", stderr: "box unreachable" };
      provisioner.execOverride = undefined;
      try {
        return await realExec(boxName, command, timeoutMs);
      } finally {
        provisioner.execOverride = override;
      }
    };
    provisioner.execOverride = override;
    const run = await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      checkpointEvery: 2,
      totalSteps: 4,
      workload: env.workload,
      runId: "list1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    expect(run.status).toBe("failed");
    expect(run.receipt?.status).toBe("failed");
    expect(run.chain.ok).toBe(true);
    expect(run.teardown.verified).toBe(true);
  });

  it("refuses a fresh launch that reuses an existing run id and a resume while the prior controller is alive", async () => {
    const env = setup();
    const provisioner = new FakeProvisioner();
    const plane = new FakePlane();
    await runGpuLaunch({
      stateDir: env.stateDir,
      remoteRoot: env.remoteRoot,
      gpu: "a100:1",
      checkpointEvery: 2,
      totalSteps: 2,
      workload: env.workload,
      runId: "dup1",
      provisioner,
      plane: plane as unknown as DagPlane,
    });
    await expect(
      runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "a100:1",
        checkpointEvery: 2,
        totalSteps: 2,
        workload: env.workload,
        runId: "dup1",
        provisioner,
        plane: plane as unknown as DagPlane,
      }),
    ).rejects.toThrow(/run_exists/);
    const state = loadRunState(env.stateDir, "dup1");
    writeRunState(env.stateDir, { ...state, status: "running", teardown: undefined, pid: process.pid, heartbeat_at_ms: Date.now() });
    await expect(
      runGpuLaunch({
        stateDir: env.stateDir,
        remoteRoot: env.remoteRoot,
        gpu: "a100:1",
        totalSteps: 2,
        workload: env.workload,
        resumeRunId: "dup1",
        provisioner,
        plane: plane as unknown as DagPlane,
      }),
    ).rejects.toThrow(/run_active/);
  });
});
