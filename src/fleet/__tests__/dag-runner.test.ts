import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DagPlane, localBoxId, type DagExec } from "../dag-plane.js";
import {
  claimWorkerLease,
  prepareFleetDag,
  runFleet,
  settleWorkerLease,
} from "../runner.js";
import type { FleetAgent } from "../types.js";

interface Call {
  args: string[];
}

function fakeDag(overrides: { claimError?: boolean; releaseError?: boolean; renewError?: boolean } = {}): { exec: DagExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: DagExec = async (argv) => {
    calls.push({ args: argv });
    const command = argv.slice(3).join(" ");
    if (command.startsWith("db init")) return ok({ schema_version: 5, applied: [] });
    if (command.startsWith("host preflight")) return ok({ preflight_id: "pf-1", participating: true, free_bytes: 16 * 1024 ** 3 });
    if (command.startsWith("node add")) return ok({ node: { id: "x" }, spec_sha256: "sha256:" + "1".repeat(64) });
    if (command.startsWith("claim")) {
      if (overrides.claimError) return fail("preflight_required", "claim requires a preflighted --box");
      return ok({ lease_id: "lease-1", node_id: "n1", owner: "crew:w", fence_token: 7, expires_at_ms: 1000, acquired_at_ms: 1, ttl_s: 300, paths: [] });
    }
    if (command.startsWith("lease release")) {
      if (overrides.releaseError) return fail("stale_fence", "lease lease-1 is not active under fence token 7");
      return ok({ lease_id: "lease-1", node_state: "review", released_at_ms: 2 });
    }
    if (command.startsWith("lease renew")) {
      if (overrides.renewError) return fail("lease_expired", "lease lease-1 expired");
      return ok({ lease_id: "lease-1", fence_token: 7, expires_at_ms: 2 });
    }
    if (command.startsWith("evidence seal")) return ok({ evidence_id: "evidence-abc", content_sha256: "sha256:" + "2".repeat(64), kind: "other" });
    if (command.startsWith("receipt verify")) return ok({ root_dag_id: "root", receipts: 3, head_sha256: null, verified: true });
    return fail("unknown_command", `unexpected command ${command}`);
  };
  return { exec, calls };
}

function ok(result: unknown): { code: number; stdout: string; stderr: string } {
  return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
}

function fail(code: string, message: string): { code: number; stdout: string; stderr: string } {
  return { code: 1, stdout: JSON.stringify({ ok: false, error: { code, message, details: {} } }), stderr: "" };
}

function agentFor(id: string, task: string): FleetAgent {
  return {
    id,
    subtask: { id, title: id, task, type: "code" },
    status: "completed",
    worktreePath: "",
    branchName: "",
    startedAt: 0,
    output: "done",
    bytesWritten: 0,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
  };
}

describe("fleet launch through the Task DAG", () => {
  it("schedules one node per subtask, claims a lease, seals evidence and releases it", async () => {
    const { exec, calls } = fakeDag();
    const stateDir = mkdtempSync(join(tmpdir(), "fleet-dag-state-"));
    const runtime = await prepareFleetDag({
      dag: { stateDir, rootId: "fleet-root", exec },
      runId: "run1",
      goalSlug: "ship-it",
      subtasks: [
        { id: "a", title: "A", task: "do a", type: "code" },
        { id: "b", title: "B", task: "do b", type: "research" },
      ],
      repoRoot: "/work/repo",
    });
    expect([...runtime.nodes.keys()].sort()).toEqual(["a", "b"]);
    expect(runtime.box).toBe(localBoxId());
    expect(runtime.rootId).toBe("fleet-root");
    expect(calls.filter((c) => c.args.includes("add"))).toHaveLength(2);
    expect(calls.some((c) => c.args.includes("preflight"))).toBe(true);

    const agent = agentFor("a", "do a");
    await claimWorkerLease(runtime, agent, "ship-it");
    expect(agent.dag).toMatchObject({ nodeId: runtime.nodes.get("a"), leaseId: "lease-1", fenceToken: 7 });
    expect(agent.dag?.did).toMatch(/^did:key:[0-9a-f]{64}$/);

    await settleWorkerLease(runtime, agent);
    expect(agent.dag?.evidenceId).toBe("evidence-abc");
    expect(agent.dag?.leaseReleased).toBe(true);
    expect(runtime.evidenceIds).toEqual(["evidence-abc"]);
    const release = calls.find((c) => c.args.includes("release"));
    expect(release?.args).toContain("--fence-token");
    expect(release?.args).toContain("review");
  });

  it("releases a lost worker's lease to the terminal failed state, not back to the queue", async () => {
    const { exec, calls } = fakeDag();
    const stateDir = mkdtempSync(join(tmpdir(), "fleet-dag-state-"));
    const runtime = await prepareFleetDag({
      dag: { stateDir, rootId: "fleet-root", exec },
      runId: "run1",
      goalSlug: "ship-it",
      subtasks: [{ id: "a", title: "A", task: "do a", type: "code" }],
      repoRoot: "/work/repo",
    });
    const agent = agentFor("a", "do a");
    await claimWorkerLease(runtime, agent, "ship-it");
    agent.status = "lost";
    agent.error = "HOST-UNREACHABLE";
    await settleWorkerLease(runtime, agent);
    expect(agent.dag?.leaseReleased).toBe(true);
    const release = calls.find((c) => c.args.includes("release"));
    expect(release?.args[release.args.length - 1]).toBe("failed");
    expect(runtime.heartbeats?.size).toBe(0);
  });

  it("marks a completed worker failed when the lease release is refused", async () => {
    const { exec } = fakeDag({ releaseError: true });
    const stateDir = mkdtempSync(join(tmpdir(), "fleet-dag-state-"));
    const runtime = await prepareFleetDag({
      dag: { stateDir, rootId: "fleet-root", exec },
      runId: "run1",
      goalSlug: "ship-it",
      subtasks: [{ id: "a", title: "A", task: "do a", type: "code" }],
      repoRoot: "/work/repo",
    });
    const agent = agentFor("a", "do a");
    await claimWorkerLease(runtime, agent, "ship-it");
    await settleWorkerLease(runtime, agent);
    expect(agent.status).toBe("failed");
    expect(agent.error).toContain("stale_fence");
    expect(agent.dag?.leaseReleased).toBeUndefined();
  });

  it("aborts the running worker when the lease heartbeat renewal fails", async () => {
    const { exec } = fakeDag({ renewError: true });
    const stateDir = mkdtempSync(join(tmpdir(), "fleet-dag-state-"));
    const runtime = await prepareFleetDag({
      dag: { stateDir, rootId: "fleet-root", exec, ttlSeconds: 1 },
      runId: "run1",
      goalSlug: "ship-it",
      subtasks: [{ id: "a", title: "A", task: "do a", type: "code" }],
      repoRoot: "/work/repo",
    });
    const agent = agentFor("a", "do a");
    agent.status = "running";
    let aborted = false;
    runtime.aborters?.set("a", () => { aborted = true; });
    await claimWorkerLease(runtime, agent, "ship-it");
    await new Promise((resolve) => setTimeout(resolve, 1150));
    expect(aborted).toBe(true);
    expect(agent.status).toBe("failed");
    expect(agent.error).toContain("lease renewal failed");
    expect(runtime.heartbeatErrors?.get("a")).toContain("lease_expired");
    await settleWorkerLease(runtime, agent);
  });

  it("refuses hosts without a DAG state dir at the runner boundary", async () => {
    await expect(runFleet({ goal: "x", hosts: ["box-a"] })).rejects.toThrow(/hosts require a DAG state dir/);
  });

  it("fails closed when the lease cannot be claimed", async () => {
    const { exec } = fakeDag({ claimError: true });
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec });
    const runtime = {
      plane,
      rootId: "fleet-root",
      box: "b",
      policyPath: "/p.json",
      ttlSeconds: 300,
      nodes: new Map([["a", "node-a"]]),
      evidenceIds: [] as string[],
    };
    const agent = agentFor("a", "do a");
    await expect(claimWorkerLease(runtime, agent, "ship-it")).rejects.toMatchObject({ code: "preflight_required" });
    expect(agent.dag).toBeUndefined();
  });
});
