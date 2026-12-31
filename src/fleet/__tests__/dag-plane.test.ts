import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DagCommandError,
  DagPlane,
  buildFleetNodeDoc,
  buildSandboxPolicy,
  ensureWorkerIdentity,
  fleetNodeId,
  fleetRootId,
  stableRepoId,
  type DagExec,
} from "../dag-plane.js";

function ok(result: unknown): { code: number; stdout: string; stderr: string } {
  return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
}

function fail(code: string, message: string): { code: number; stdout: string; stderr: string } {
  return { code: 1, stdout: JSON.stringify({ ok: false, error: { code, message, details: {} } }), stderr: "" };
}

describe("fleet dag plane", () => {
  it("builds a schema-shaped node doc with a stable repo uuid and non-zero image", () => {
    const repoId = stableRepoId("/work/dirgha");
    expect(repoId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableRepoId("/work/dirgha")).toBe(repoId);
    const doc = buildFleetNodeDoc({ nodeId: fleetNodeId("add-auth", "parser-1"), title: "parser", repoId, scopePath: "fleet/add-auth/parser-1/", box: "box-a" });
    expect(doc.id).toMatch(/^[a-z0-9][a-z0-9._-]{0,127}$/);
    expect(doc.state).toBe("queued");
    expect(doc.execution.image_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.execution.image_sha256).not.toBe("0".repeat(64));
    expect(doc.lease_scope_paths).toEqual([{ repo_id: repoId, path: "fleet/add-auth/parser-1/" }]);
    expect(doc.expected_outputs).toEqual(["worker-evidence"]);
    const policy = buildSandboxPolicy() as { image_sha256: string; network: { egress: string } };
    expect(policy.image_sha256).toBe(doc.execution.image_sha256);
    expect(policy.network.egress).toBe("deny");
    expect(fleetRootId("add auth", "run1")).toBe("fleet-add-auth-run1");
  });

  it("carries GPU placement labels on the node doc and passes box labels on claim", async () => {
    const repoId = stableRepoId("/work/dirgha");
    const gpuDoc = buildFleetNodeDoc({ nodeId: "fleet-gpu-node", title: "train", repoId, scopePath: "fleet/gpu/", box: "gpu-box", labels: { gpu: "a100", gpu_count: 1, vram_gb: 40, capabilities: ["cuda"] } });
    expect(gpuDoc.labels).toEqual({ gpu: "a100", gpu_count: 1, vram_gb: 40, capabilities: ["cuda"] });
    expect("labels" in buildFleetNodeDoc({ nodeId: "fleet-cpu-node", title: "cpu", repoId, scopePath: "fleet/cpu/", box: "cpu-box" })).toBe(false);
    const seen: string[][] = [];
    const exec: DagExec = async (argv) => {
      seen.push(argv);
      const command = argv.slice(3).join(" ");
      if (command.startsWith("claim")) return fail("gpu_label_mismatch", "node needs a100 but box offers l4");
      return fail("unknown_command", command);
    };
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec });
    await expect(plane.claim({ workerId: "w1", nodeId: "n1", box: "b1", policyPath: "/p.json", boxLabels: { gpu: "l4", vram_gb: 24 } })).rejects.toMatchObject({ code: "gpu_label_mismatch" });
    const claimArgv = seen[0];
    expect(claimArgv[claimArgv.indexOf("--box-labels") + 1]).toBe(JSON.stringify({ gpu: "l4", vram_gb: 24 }));
  });

  it("creates a 0600 per-worker Ed25519 key and a stable did:key", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-keys-"));
    const first = ensureWorkerIdentity("worker-01", dir);
    expect(first.did).toBe(`did:key:${first.publicKeyHex}`);
    expect(first.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(first.privateKeyPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(first.privateKeyPath, "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
    const again = ensureWorkerIdentity("worker-01", dir);
    expect(again.did).toBe(first.did);
    expect(() => ensureWorkerIdentity("Bad/Worker", dir)).toThrow(DagCommandError);
  });

  it("acquires the rail owner and builds the merge car, surfacing the gate refusal", async () => {
    const seen: string[][] = [];
    const exec: DagExec = async (argv) => {
      seen.push(argv);
      const command = argv.slice(3).join(" ");
      if (command.startsWith("rail acquire")) return ok({ fencing_epoch: 1 });
      if (command.startsWith("merge-car build")) return fail("approval_missing", "node n1 v1 has no eligible exact-head approval");
      return fail("unknown_command", command);
    };
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec });
    expect(await plane.acquireRailOwner({ root: "r", repo: "o/r", owner: "fleet:merge" })).toMatchObject({ fencing_epoch: 1 });
    await expect(
      plane.buildMergeCar({ root: "r", repo: "o/r", base: "a".repeat(40), expectedOldMain: "a".repeat(40), nodes: ["n1"], owner: "fleet:merge", gitDir: "/g", epoch: 1 }),
    ).rejects.toMatchObject({ code: "approval_missing" });
    const build = seen.find((a) => a.includes("merge-car"))!;
    expect(build).toContain("--nodes");
    expect(build).toContain("--epoch");
    expect(build).toContain("1");
  });

  it("parses the success payload and surfaces the DAG error code on refusal", async () => {
    const exec: DagExec = async (argv) => {
      const command = argv.slice(3).join(" ");
      if (command.startsWith("db init")) return ok({ schema_version: 5, applied: [] });
      if (command.startsWith("claim")) return fail("preflight_required", "claim requires a preflighted --box");
      if (command.startsWith("lease renew")) return ok({ lease_id: "lease-1", fence_token: 7, expires_at_ms: 2000 });
      if (command.startsWith("receipt verify")) return ok({ root_dag_id: "root", receipts: 3, head_sha256: null, verified: true });
      return fail("unknown_command", `unexpected command ${command}`);
    };
    const plane = new DagPlane({ stateDir: "/tmp/dag", exec });
    expect(await plane.init()).toEqual({ schema_version: 5, applied: [] });
    expect(await plane.verifyReceipts("root")).toMatchObject({ receipts: 3, verified: true });
    expect(await plane.renewLease("lease-1", 7, 300)).toMatchObject({ expires_at_ms: 2000 });
    await expect(
      plane.claim({ workerId: "w1", nodeId: "n1", box: "b", policyPath: "/p.json" }),
    ).rejects.toMatchObject({ code: "preflight_required" });
  });
});
