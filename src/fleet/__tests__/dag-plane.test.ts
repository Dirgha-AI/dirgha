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
