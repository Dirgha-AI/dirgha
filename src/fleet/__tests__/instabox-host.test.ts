import { describe, expect, it } from "vitest";
import { HostDeniedError, HostUnreachableError } from "../host-client.js";
import { HostMeasurementError, InstaboxHostClient, leaseBoundCommand, type InstaboxExec } from "../instabox-host.js";
import { DagPlane, type DagExec } from "../dag-plane.js";
import { dispatchHostTask, prepareFleetDag } from "../runner.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FleetAgent } from "../types.js";

function ok(result: unknown): { code: number; stdout: string; stderr: string } {
  return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
}

function fail(code: string, message: string): { code: number; stdout: string; stderr: string } {
  return { code: 1, stdout: JSON.stringify({ ok: false, error: { code, message, details: {} } }), stderr: "" };
}

function fakeDag(claimError = false, renewError = false): DagExec {
  return async (argv) => {
    const command = argv.slice(3).join(" ");
    if (command.startsWith("claim")) {
      if (claimError) return fail("preflight_required", "claim requires a preflighted --box");
      return ok({ lease_id: "lease-9", node_id: "node-a", owner: "crew:w", fence_token: 42, expires_at_ms: 1, acquired_at_ms: 1, ttl_s: 300, paths: [] });
    }
    if (command.startsWith("lease renew")) {
      if (renewError) return fail("lease_expired", "lease lease-9 expired");
      return ok({ lease_id: "lease-9", fence_token: 42, expires_at_ms: 2 });
    }
    if (command.startsWith("lease release")) return ok({ lease_id: "lease-9", node_state: "review", released_at_ms: 1 });
    if (command.startsWith("evidence seal")) return ok({ evidence_id: "evidence-host", content_sha256: "sha256:" + "2".repeat(64), kind: "other" });
    return fail("unknown_command", command);
  };
}

function agentFor(id: string, host: string, task: string): FleetAgent {
  return {
    id,
    subtask: { id, title: id, task, type: "code", host },
    status: "pending",
    worktreePath: "",
    branchName: "",
    startedAt: 0,
    output: "",
    bytesWritten: 0,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
  };
}

describe("instabox host transport", () => {
  it("refuses a host the policy does not name and dispatches the named box through exec", async () => {
    const calls: string[][] = [];
    const exec: InstaboxExec = async (argv) => {
      calls.push(argv);
      if (argv[1] === "gone-box") return { code: 1, stdout: "", stderr: "instabox: sandbox gone-box is stopped; run `instabox start gone-box`" };
      return { code: 0, stdout: "ran\n", stderr: "" };
    };
    const client = new InstaboxHostClient({ hosts: ["box-a", "gone-box"], exec });
    await expect(client.grant("other-box")).rejects.toBeInstanceOf(HostDeniedError);
    const grant = await client.grant("box-a");
    expect(grant.ruleId).toBe("INSTABOX-EXEC-01");
    const result = await client.dispatch(grant, "echo hi");
    expect(result).toMatchObject({ stdout: "ran\n", exitCode: 0 });
    expect(calls[0]).toEqual(["exec", "box-a", "--", "bash", "-lc", "echo hi"]);
    await expect(client.dispatch(await client.grant("gone-box"), "echo hi")).rejects.toBeInstanceOf(HostUnreachableError);
  });

  it("does not treat an ordinary remote command failure as an unreachable host", async () => {
    const exec: InstaboxExec = async () => ({ code: 127, stdout: "", stderr: "bash: line 1: foo: command not found" });
    const client = new InstaboxHostClient({ hosts: ["box-a"], exec });
    const result = await client.dispatch(await client.grant("box-a"), "foo");
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain("command not found");
  });

  it("passes the dispatch timeout to the transport", async () => {
    const seen: Array<number | undefined> = [];
    const exec: InstaboxExec = async (_argv, timeoutMs) => {
      seen.push(timeoutMs);
      return { code: 0, stdout: "", stderr: "" };
    };
    const client = new InstaboxHostClient({ hosts: ["box-a"], exec });
    await client.dispatch(await client.grant("box-a"), "sleep 10", 4321);
    expect(seen).toEqual([4321]);
  });

  it("single-quotes the measured path so a hostile path cannot run a subshell", async () => {
    let command = "";
    const exec: InstaboxExec = async (argv) => {
      command = argv[argv.length - 1];
      return { code: 0, stdout: "17179869184\n", stderr: "" };
    };
    const client = new InstaboxHostClient({ hosts: ["box-a"], exec });
    await client.measureFreeBytes("box-a", "/data/$(touch /tmp/pwned)");
    expect(command).toContain("'/data/$(touch /tmp/pwned)'");
    expect(command).not.toContain('"/data/$(touch /tmp/pwned)"');
  });

  it("releases a lost host worker's lease to the terminal failed state", async () => {
    const client = new InstaboxHostClient({
      hosts: ["box-a"],
      exec: async () => ({ code: 1, stdout: "", stderr: "instabox: sandbox box-a is stopped" }),
    });
    const released: string[][] = [];
    const exec: DagExec = async (argv) => {
      const command = argv.slice(3).join(" ");
      if (command.startsWith("claim")) return ok({ lease_id: "lease-9", node_id: "node-a", owner: "crew:w", fence_token: 42, expires_at_ms: 1, acquired_at_ms: 1, ttl_s: 300, paths: [] });
      if (command.startsWith("lease release")) { released.push(argv); return ok({ lease_id: "lease-9", node_state: "failed", released_at_ms: 1 }); }
      if (command.startsWith("evidence seal")) return ok({ evidence_id: "evidence-host", content_sha256: "sha256:" + "2".repeat(64), kind: "other" });
      return fail("unknown_command", command);
    };
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec });
    const runtime = { plane, rootId: "root", box: "local", policyPath: "/p.json", ttlSeconds: 300, nodes: new Map([["a", "node-a"]]), evidenceIds: [] as string[] };
    const agent = agentFor("a", "box-a", "echo work");
    await dispatchHostTask(agent, client, 5000, { runtime, goalSlug: "ship-it" });
    expect(agent.status).toBe("lost");
    expect(agent.dag?.leaseReleased).toBe(true);
    expect(released).toHaveLength(1);
    expect(released[0][released[0].length - 1]).toBe("failed");
  });

  it("refuses a forged grant whose host is not on the allowlist", async () => {
    const client = new InstaboxHostClient({ hosts: ["box-a"], exec: async () => ({ code: 0, stdout: "ok", stderr: "" }) });
    await expect(
      client.dispatch({ hostId: "box-evil", ruleId: "x", manifestPath: "" }, "echo hi"),
    ).rejects.toBeInstanceOf(HostDeniedError);
  });

  it("measures the remote disk free bytes for the preflight", async () => {
    const exec: InstaboxExec = async () => ({ code: 0, stdout: "17179869184\n", stderr: "" });
    const client = new InstaboxHostClient({ hosts: ["box-a"], exec });
    expect(await client.measureFreeBytes("box-a")).toBe(17179869184);
  });

  it("fails the measurement when df itself fails instead of returning zero bytes", async () => {
    const exec: InstaboxExec = async () => ({ code: 1, stdout: "", stderr: "df: /data: No such file or directory" });
    const client = new InstaboxHostClient({ hosts: ["box-a"], exec });
    await expect(client.measureFreeBytes("box-a")).rejects.toBeInstanceOf(HostMeasurementError);
  });

  it("keeps launching when one host box is stopped: that worker goes lost without a claim", async () => {
    const exec: DagExec = async (argv) => {
      const command = argv.slice(3).join(" ");
      if (command.startsWith("db init")) return ok({ schema_version: 6, applied: [] });
      if (command.startsWith("host preflight")) return ok({ preflight_id: "pf-1", participating: true, free_bytes: 16 * 1024 ** 3 });
      if (command.startsWith("node add")) return ok({ node: { id: "x" }, spec_sha256: "sha256:" + "1".repeat(64) });
      if (command.startsWith("node fail")) return ok({ node_id: "x", state: "failed", reason: "host_unreachable" });
      if (command.startsWith("claim")) return fail("unexpected_claim", "a lost box must not be claimed");
      return fail("unknown_command", command);
    };
    const client = new InstaboxHostClient({
      hosts: ["box-a", "box-stopped"],
      exec: async (argv) => {
        if (argv[1] === "box-stopped") return { code: 1, stdout: "", stderr: "instabox: sandbox box-stopped is stopped" };
        return { code: 0, stdout: "17179869184\n", stderr: "" };
      },
    });
    const stateDir = mkdtempSync(join(tmpdir(), "fleet-dag-state-"));
    const runtime = await prepareFleetDag({
      dag: { stateDir, rootId: "fleet-root", exec },
      runId: "run1",
      goalSlug: "ship-it",
      subtasks: [
        { id: "a", title: "A", task: "do a", type: "code", host: "box-a" },
        { id: "b", title: "B", task: "do b", type: "code", host: "box-stopped" },
      ],
      repoRoot: "/work/repo",
      hostClient: client,
    });
    expect([...(runtime.unreachableBoxes ?? [])]).toEqual(["box-stopped"]);
    const stopped = agentFor("b", "box-stopped", "do b");
    await dispatchHostTask(stopped, client, 5000, { runtime, goalSlug: "ship-it" });
    expect(stopped.status).toBe("lost");
    expect(stopped.dag).toBeUndefined();
  });

  it("refuses a remote host whose transport cannot measure the disk floor", async () => {
    const exec: DagExec = async (argv) => {
      const command = argv.slice(3).join(" ");
      if (command.startsWith("db init")) return ok({ schema_version: 6, applied: [] });
      if (command.startsWith("host preflight")) return ok({ preflight_id: "pf-1", participating: true, free_bytes: 16 * 1024 ** 3 });
      return fail("unknown_command", command);
    };
    const stateDir = mkdtempSync(join(tmpdir(), "fleet-dag-state-"));
    const unmeasurable = { grant: async (hostId: string) => ({ hostId, ruleId: "r", manifestPath: "" }), dispatch: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
    await expect(
      prepareFleetDag({
        dag: { stateDir, rootId: "fleet-root", exec },
        runId: "run1",
        goalSlug: "ship-it",
        subtasks: [{ id: "a", title: "A", task: "do a", type: "code", host: "box-a" }],
        repoRoot: "/work/repo",
        hostClient: unmeasurable,
      }),
    ).rejects.toThrow(/no transport that can measure its free disk/);
  });

  it("binds a remote command to a lease, fence token and did:key", () => {
    const command = leaseBoundCommand("echo work", { leaseId: "lease-9", fenceToken: 42, did: "did:key:abc" });
    expect(command).toContain("DIRGHA_LEASE_ID='lease-9'");
    expect(command).toContain("DIRGHA_FENCE_TOKEN='42'");
    expect(command).toContain("DIRGHA_WORKER_DID='did:key:abc'");
    expect(command).toContain("FLEET-LEASE-MISSING");
    expect(command.endsWith(" && echo work")).toBe(true);
  });

  it("claims a lease before the remote dispatch, seals evidence and releases it", async () => {
    const dispatched: string[] = [];
    const client = new InstaboxHostClient({
      hosts: ["box-a"],
      exec: async (argv) => {
        dispatched.push(argv[argv.length - 1]);
        return { code: 0, stdout: "box done\n", stderr: "" };
      },
    });
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec: fakeDag() });
    const runtime = { plane, rootId: "root", box: "local", policyPath: "/p.json", ttlSeconds: 300, nodes: new Map([["a", "node-a"]]), evidenceIds: [] as string[] };
    const agent = agentFor("a", "box-a", "echo work");
    await dispatchHostTask(agent, client, 5000, { runtime, goalSlug: "ship-it" });
    expect(agent.status).toBe("completed");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toContain("DIRGHA_LEASE_ID='lease-9'");
    expect(agent.dag).toMatchObject({ leaseId: "lease-9", fenceToken: 42, evidenceId: "evidence-host", leaseReleased: true });
  });

  it("aborts the remote command when its lease heartbeat renewal fails", async () => {
    let sawAbort = false;
    const client = new InstaboxHostClient({
      hosts: ["box-a"],
      exec: (_argv, _timeoutMs, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => {
            sawAbort = true;
            resolve({ code: 1, stdout: "", stderr: "aborted" });
          });
        }),
    });
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec: fakeDag(false, true) });
    const runtime = {
      plane,
      rootId: "root",
      box: "local",
      policyPath: "/p.json",
      ttlSeconds: 1,
      nodes: new Map([["a", "node-a"]]),
      evidenceIds: [] as string[],
      heartbeats: new Map(),
      heartbeatErrors: new Map(),
      aborters: new Map(),
    };
    const agent = agentFor("a", "box-a", "sleep 60");
    await dispatchHostTask(agent, client, 60_000, { runtime, goalSlug: "ship-it" });
    expect(sawAbort).toBe(true);
    expect(agent.status).toBe("failed");
    expect(agent.error).toContain("lease renewal failed");
    expect(runtime.aborters?.size).toBe(0);
  });

  it("never dispatches when the lease is refused", async () => {
    let dispatched = 0;
    const client = new InstaboxHostClient({
      hosts: ["box-a"],
      exec: async () => {
        dispatched++;
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec: fakeDag(true) });
    const runtime = { plane, rootId: "root", box: "local", policyPath: "/p.json", ttlSeconds: 300, nodes: new Map([["a", "node-a"]]), evidenceIds: [] as string[] };
    const agent = agentFor("a", "box-a", "echo work");
    await dispatchHostTask(agent, client, 5000, { runtime, goalSlug: "ship-it" });
    expect(dispatched).toBe(0);
    expect(agent.status).toBe("failed");
    expect(agent.error).toContain("preflight_required");
  });
});
