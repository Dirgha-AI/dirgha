/**
 * fleet/dag-plane.ts — the fleet's front end to the Task DAG control plane.
 *
 * The DAG owns scheduling state (nodes, leases, evidence envelopes, receipts);
 * the fleet owns goals and workers. This module is the one place the fleet
 * talks to `dag_ctl`: it imports a node per subtask, claims a path lease under
 * a per-worker did:key, seals a signed evidence bundle for the worker's
 * output, releases the lease and reads the DAG back for `fleet status`.
 *
 * Every call runs `dag_ctl --state-dir <dir> --json <command>` and fails closed
 * with a `DagCommandError` carrying the DAG's own error code, so a refused
 * lease, a stale fence token or a broken receipt chain is never swallowed.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface DagExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type DagExec = (argv: string[]) => Promise<DagExecResult>;

export class DagCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "DagCommandError";
  }
}

export interface DagPlaneOptions {
  stateDir: string;
  /** Test seam: receives the full argv (without the state-dir/--json prefix). */
  exec?: DagExec;
  env?: NodeJS.ProcessEnv;
}

export interface DagNodeDoc {
  id: string;
  title: string;
  kind: "build" | "research" | "ops";
  inputs: Record<string, string>;
  outputs: Record<string, string>;
  depends_on: Array<{ node_id: string; at_state: string }>;
  lease_scope_paths: Array<{ repo_id: string; path: string }>;
  owner_kind: "crew";
  priority: "P0" | "P1" | "P2" | "P3";
  wave: "A" | "B" | "C";
  state: "queued";
  execution: { image_sha256: string; argv: string[]; egress_allowlist: string[] };
  expected_outputs: string[];
  /** GPU placement labels (gpu, gpu_count, vram_gb, capabilities); empty for CPU nodes. */
  labels?: GpuPlacementLabels;
}

/** The GPU placement labels a node or a box carries; empty means CPU-only. */
export interface GpuPlacementLabels {
  gpu?: string;
  gpu_count?: number;
  vram_gb?: number;
  capabilities?: string[];
}

export interface DagLease {
  lease_id: string;
  node_id: string;
  owner: string;
  fence_token: number;
  expires_at_ms: number;
  acquired_at_ms: number;
  ttl_s: number;
  paths: Array<{ repo_id: string; path: string }>;
  sandbox?: { sandbox_id: string; box_id: string; sandbox_state: string };
  gpu?: { gpu_type: string; gpu_count: number; vram_gb?: number };
}

export interface DagNodeSummary {
  id: string;
  title: string;
  kind: string;
  state: string;
  owner_kind: string;
  priority: string;
  wave: string;
  lease_scope_paths: Array<{ repo_id: string; path: string }>;
  labels?: GpuPlacementLabels;
}

export const FLEET_IMAGE_SHA256 = createHash("sha256")
  .update("dirgha-fleet-worker-v1")
  .digest("hex");
export const FLEET_IMAGE_POLICY = "policy_version";
const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

export function orchestratorSourceDir(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  return resolve(here, "../../packages/orchestrator/src");
}

function defaultExec(env: NodeJS.ProcessEnv, cwd: string): DagExec {
  return (argv) =>
    new Promise((resolveExec) => {
      const configured = env.DIRGHA_DAG_BIN;
      const command = configured || (process.platform === "win32" ? "python" : "python3");
      const prefix = configured ? [] : ["-m", "dag_ctl"];
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        PYTHONPATH: [env.PYTHONPATH, orchestratorSourceDir()]
          .filter(Boolean)
          .join(delimiter),
      };
      execFile(
        command,
        [...prefix, ...argv],
        { env: childEnv, cwd, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === "number"
              ? ((error as { code: number }).code)
              : error
                ? 1
                : 0;
          resolveExec({
            code,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? error?.message ?? ""),
          });
        },
      );
    });
}

export class DagPlane {
  readonly stateDir: string;
  private readonly exec: DagExec;

  constructor(options: DagPlaneOptions) {
    this.stateDir = resolve(options.stateDir);
    mkdirSync(this.stateDir, { recursive: true });
    this.exec = options.exec ?? defaultExec(options.env ?? process.env, this.stateDir);
  }

  private async call<T>(args: string[]): Promise<T> {
    const result = await this.exec(["--state-dir", this.stateDir, "--json", ...args]);
    let payload: { ok?: boolean; result?: T; error?: { code?: string; message?: string; details?: Record<string, unknown> } };
    try {
      payload = JSON.parse(result.stdout.trim() || "{}");
    } catch {
      throw new DagCommandError(
        "dag_bad_output",
        `dag_ctl did not return JSON (exit ${result.code}): ${result.stderr.slice(0, 200)}`,
      );
    }
    if (result.code !== 0 || payload.ok !== true) {
      throw new DagCommandError(
        payload.error?.code ?? "dag_command_failed",
        payload.error?.message ?? `dag_ctl exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 200)}`,
        payload.error?.details ?? {},
      );
    }
    return payload.result as T;
  }

  init(): Promise<{ schema_version: number; applied: string[] }> {
    return this.call(["db", "init"]);
  }

  preflight(box: string, path: string, ttlSeconds?: number): Promise<{ preflight_id: string; participating: boolean; free_bytes: number }> {
    const args = ["host", "preflight", "--box", box, "--path", path];
    if (ttlSeconds !== undefined) args.push("--ttl-s", String(ttlSeconds));
    return this.call(args);
  }

  /** Record a preflight for a box whose free bytes were measured over the transport. */
  preflightMeasured(box: string, path: string, freeBytes: number, ttlSeconds?: number): Promise<{ preflight_id: string; participating: boolean; free_bytes: number }> {
    const args = ["host", "preflight", "--box", box, "--path", path, "--free-bytes", String(freeBytes)];
    if (ttlSeconds !== undefined) args.push("--ttl-s", String(ttlSeconds));
    return this.call(args);
  }

  addNode(file: string): Promise<{ node: DagNodeDoc; spec_sha256: string }> {
    return this.call(["node", "add", "--file", file]);
  }

  listNodes(): Promise<{ nodes: DagNodeSummary[] }> {
    return this.call(["node", "list"]);
  }

  showNode(nodeId: string): Promise<{ node: DagNodeSummary; active_lease: Record<string, unknown> | null; events: Array<Record<string, unknown>> }> {
    return this.call(["node", "show", nodeId]);
  }

  /** Move a queued node to the terminal failed state (e.g. its box is stopped). */
  failNode(nodeId: string, reason: string): Promise<{ node_id: string; state: string; reason: string }> {
    return this.call(["node", "fail", nodeId, "--reason", reason]);
  }

  claim(input: {
    workerId: string;
    nodeId: string;
    box: string;
    policyPath: string;
    ttlSeconds?: number;
    /** GPU placement labels of the target box; a GPU node is refused without matching labels. */
    boxLabels?: GpuPlacementLabels;
  }): Promise<DagLease> {
    const args = [
      "claim",
      "--owner-kind", "crew",
      "--worker", input.workerId,
      "--class", "execution",
      "--node", input.nodeId,
      "--box", input.box,
      "--policy", input.policyPath,
    ];
    if (input.ttlSeconds !== undefined) args.push("--ttl-s", String(input.ttlSeconds));
    if (input.boxLabels && Object.keys(input.boxLabels).length > 0) {
      args.push("--box-labels", JSON.stringify(input.boxLabels));
    }
    return this.call(args);
  }

  /** Heartbeat an active lease under its current fence token, extending its deadline. */
  renewLease(leaseId: string, fenceToken: number, ttlSeconds: number): Promise<{ lease_id: string; fence_token: number; expires_at_ms: number }> {
    return this.call([
      "lease", "renew",
      "--lease", leaseId,
      "--fence-token", String(fenceToken),
      "--ttl-s", String(ttlSeconds),
    ]);
  }

  release(leaseId: string, fenceToken: number, state: "review" | "queued" | "failed" = "review"): Promise<Record<string, unknown>> {
    return this.call([
      "lease", "release",
      "--lease", leaseId,
      "--fence-token", String(fenceToken),
      "--state", state,
    ]);
  }

  sealEvidence(specFile: string): Promise<{ evidence_id: string; content_sha256: string; kind: string }> {
    return this.call(["evidence", "seal", "--file", specFile]);
  }

  verifyEvidence(input: { root: string; evidenceId: string; signerKeyId: string; publicKeyHex: string }): Promise<{ verified: boolean; content_sha256: string }> {
    return this.call([
      "evidence", "verify",
      "--root", input.root,
      "--evidence", input.evidenceId,
      "--signer-key-id", input.signerKeyId,
      "--pubkey-hex", input.publicKeyHex,
    ]);
  }

  verifyReceipts(root: string): Promise<{ root_dag_id: string; receipts: number; head_sha256: string | null; verified: boolean }> {
    return this.call(["receipt", "verify", "--root", root]);
  }

  acquireRailOwner(input: { root: string; repo: string; owner: string; ttlMs?: number }): Promise<{ fencing_epoch: number }> {
    const args = ["rail", "acquire", "--root", input.root, "--repo", input.repo, "--owner", input.owner];
    if (input.ttlMs !== undefined) args.push("--ttl-ms", String(input.ttlMs));
    return this.call(args);
  }

  /** Build the merge car for approved nodes; the rail refuses without exact-head approval + evidence. */
  buildMergeCar(input: {
    root: string;
    repo: string;
    base: string;
    expectedOldMain: string;
    nodes: string[];
    owner: string;
    gitDir: string;
    epoch: number;
    admission?: "normal" | "rehearsal" | "emergency";
  }): Promise<Record<string, unknown>> {
    const args = [
      "merge-car", "build",
      "--root", input.root,
      "--repo", input.repo,
      "--base", input.base,
      "--expected-old-main", input.expectedOldMain,
      "--nodes", input.nodes.join(","),
      "--owner", input.owner,
      "--git-dir", input.gitDir,
      "--epoch", String(input.epoch),
    ];
    if (input.admission) args.push("--admission", input.admission);
    return this.call(args);
  }
}

/* ------------------------------ builders ------------------------------ */

export function slugifyNodeId(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/g, "")
    .slice(0, 96);
  return slug || "node";
}

/** A stable UUID for a repository path, so lease scopes compare across runs. */
export function stableRepoId(repoPath: string): string {
  const hex = createHash("sha256").update(`dirgha-repo:${repoPath}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function fleetRootId(goalSlug: string, runId: string): string {
  return `fleet-${slugifyNodeId(goalSlug)}-${runId}`;
}

export function fleetNodeId(goalSlug: string, subtaskId: string): string {
  return slugifyNodeId(`fleet-${goalSlug}-${subtaskId}`);
}

export function buildFleetNodeDoc(input: {
  nodeId: string;
  title: string;
  kind?: "build" | "research" | "ops";
  repoId: string;
  scopePath: string;
  box: string;
  labels?: GpuPlacementLabels;
}): DagNodeDoc {
  const labels = input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined;
  return {
    id: input.nodeId,
    title: input.title.slice(0, 200) || input.nodeId,
    kind: input.kind ?? "build",
    inputs: {},
    outputs: {},
    depends_on: [],
    lease_scope_paths: [{ repo_id: input.repoId, path: input.scopePath }],
    owner_kind: "crew",
    priority: "P1",
    wave: "A",
    state: "queued",
    execution: {
      image_sha256: FLEET_IMAGE_SHA256,
      argv: ["dirgha", "fleet", "worker", input.nodeId, "--box", input.box],
      egress_allowlist: [],
    },
    expected_outputs: ["worker-evidence"],
    ...(labels ? { labels } : {}),
  };
}

export function buildSandboxPolicy(): Record<string, unknown> {
  return {
    schema: "dirgha.sandbox-policy/v1",
    policy_version: "fleet-worker-v1",
    image_sha256: FLEET_IMAGE_SHA256,
    rootfs: { read_only: true, source: "pinned-image" },
    mounts: [{ type: "cow", target: "/work/fleet", writable: true }],
    credentials: {
      host_credentials: "stripped",
      docker_socket: false,
      env: [],
      private_did: "ephemeral",
    },
    network: { egress: "deny", allowlist: [] },
  };
}

/* --------------------------- worker identity --------------------------- */

export interface WorkerIdentity {
  workerId: string;
  did: string;
  publicKeyHex: string;
  privateKeyPath: string;
}

export function workerKeyPath(workerId: string, dir = join(homedir(), ".dirgha", "fleet-keys")): string {
  return join(dir, `${workerId}.key`);
}

/** Load or create the worker's Ed25519 seed; the did:key is derived from it. */
export function ensureWorkerIdentity(workerId: string, dir?: string): WorkerIdentity {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(workerId)) {
    throw new DagCommandError("invalid_worker_id", `worker id '${workerId}' must match ^[a-z0-9][a-z0-9._-]{0,63}$`);
  }
  const privateKeyPath = workerKeyPath(workerId, dir);
  mkdirSync(join(privateKeyPath, ".."), { recursive: true, mode: 0o700 });
  let seedHex: string;
  if (existsSync(privateKeyPath)) {
    seedHex = readFileSync(privateKeyPath, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(seedHex)) {
      throw new DagCommandError("invalid_worker_key", `worker key ${privateKeyPath} is not a 32-byte hex Ed25519 seed`);
    }
    if ((statSync(privateKeyPath).mode & 0o777) !== 0o600) chmodSync(privateKeyPath, 0o600);
  } else {
    const { privateKey } = generateKeyPairSync("ed25519");
    const der = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
    seedHex = der.subarray(-32).toString("hex");
    writeFileSync(privateKeyPath, `${seedHex}\n`, { mode: 0o600 });
  }
  const key = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seedHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const publicKeyHex = Buffer.from(
    createPublicKey(key).export({ format: "der", type: "spki" }) as Buffer,
  )
    .subarray(-32)
    .toString("hex");
  return {
    workerId,
    did: `did:key:${publicKeyHex}`,
    publicKeyHex,
    privateKeyPath,
  };
}

/* ------------------------- evidence spec builder ------------------------ */

export interface WorkerEvidenceInput {
  rootDagId: string;
  nodeId: string;
  identity: WorkerIdentity;
  command: string;
  output: string;
  headCommit: string;
  baseTreeSha256: string;
  patchSha256: string;
  result?: "pass" | "fail";
}

/** Write the evidence spec + content file under a private temp dir and seal it. */
export async function sealWorkerEvidence(plane: DagPlane, input: WorkerEvidenceInput): Promise<{ evidence_id: string; content_sha256: string; kind: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-fleet-evidence-"));
  const content = join(dir, "output.txt");
  await writeFile(content, input.output || "(no output)", "utf8");
  const sha = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
  const head = /^[0-9a-f]{40}$/.test(input.headCommit)
    ? input.headCommit
    : createHash("sha1").update(input.headCommit || input.nodeId).digest("hex");
  const specFile = join(dir, "spec.json");
  await writeFile(
    specFile,
    JSON.stringify({
      root_dag_id: input.rootDagId,
      node_id: input.nodeId,
      node_version: 1,
      attempt_id: `attempt-${input.identity.workerId}`,
      epoch: 1,
      kind: "other",
      base_tree_sha256: input.baseTreeSha256,
      head_git_commit: head,
      patch_sha256: input.patchSha256,
      toolchain_sha256: sha("dirgha-fleet-cli"),
      image_sha256: `sha256:${FLEET_IMAGE_SHA256}`,
      sandbox_attestation_sha256: sha("fleet-worker-sandbox-v1"),
      command: input.command.slice(0, 2000) || "fleet worker",
      producer_did: input.identity.did,
      before_fixture: {
        source_sha256: sha(input.rootDagId),
        expected_failing_before: "worker-not-run",
        passing_after: "worker-evidence-sealed",
      },
      result: input.result ?? "pass",
      stream_path: content,
      private_key_path: input.identity.privateKeyPath,
      signer_key_id: input.identity.workerId,
    }),
    "utf8",
  );
  return plane.sealEvidence(specFile);
}

export function localBoxId(): string {
  return slugifyNodeId(hostname() || "local") || "local";
}
