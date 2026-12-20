import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyApprovedDraft,
  auditInfraDirectory,
  auditInfraFiles,
  createApprovalDecision,
  type InfraSource,
} from "../index.js";

const pexec = promisify(execFile);

const sources: InfraSource[] = [
  {
    path: "k8s/deployment.yaml",
    content: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  labels:
    app: api
spec:
  template:
    spec:
      containers:
        - name: api
          image: registry.example.invalid/api:latest
          env:
            - name: ALLOWED_CIDR
              value: "0.0.0.0/0"
`,
  },
  {
    path: "infra/main.tf",
    content: `resource "aws_security_group" "web" {
  ingress {
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_s3_bucket" "data" {
  acl = "public-read"
}

resource "aws_db_instance" "db" {
  instance_type        = "m5.4xlarge"
  storage_encrypted    = false
  publicly_accessible  = true
}
`,
  },
];

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Kubernetes/Terraform audit", () => {
  it("flags K8s misconfigurations and Terraform right-sizing/security findings", () => {
    const result = auditInfraFiles(sources);
    const rules = result.findings.map((finding) => finding.rule);
    expect(rules).toContain("k8s_missing_resource_limits");
    expect(rules).toContain("k8s_latest_image_tag");
    expect(rules).toContain("k8s_open_cidr");
    expect(rules).toContain("k8s_missing_replicas");
    expect(rules).toContain("k8s_missing_pdb");
    expect(rules).toContain("tf_open_ingress");
    expect(rules).toContain("tf_public_storage");
    expect(rules).toContain("tf_unencrypted_storage");
    expect(rules).toContain("tf_instance_right_sizing");
    expect(result.riskFlags).toContain("k8s_missing_resource_limits");
    expect(result.riskFlags).toContain("tf_instance_right_sizing");
    expect(result.findings.find((finding) => finding.rule === "k8s_missing_pdb")?.resource).toBe(
      "Deployment/api",
    );
    expect(result.findings.find((finding) => finding.rule === "tf_instance_right_sizing")?.suggestedFix).toContain(
      "m5.2xlarge",
    );
  });

  it("emits a deterministic approval-gated draft patch with right-sizing fixes", () => {
    const first = auditInfraFiles(sources);
    const second = auditInfraFiles([...sources].reverse());
    expect(first).toEqual(second);
    const draft = first.draft;
    expect(draft.status).toBe("pending_approval");
    expect(draft.approvalRequired).toBe(true);
    expect(draft.applied).toBe(false);
    expect(draft.pushed).toBe(false);
    expect(draft.patch).toContain("--- a/k8s/deployment.yaml");
    expect(draft.patch).toContain("+  replicas: 2");
    expect(draft.patch).toContain("+          resources:");
    expect(draft.patch).toContain("+              cpu: 500m");
    expect(draft.patch).toContain("image: registry.example.invalid/api:pinned");
    expect(draft.patch).toContain("10.0.0.0/8");
    expect(draft.patch).toContain("kind: PodDisruptionBudget");
    expect(draft.patch).toContain("--- a/infra/main.tf");
    expect(draft.patch).toContain('acl = "private"');
    expect(draft.patch).toContain("publicly_accessible  = false");
    expect(draft.patch).toContain("storage_encrypted    = true");
    expect(draft.patch).toContain('instance_type        = "m5.2xlarge"');
  });

  it("applies the K8s draft only after explicit approval and never pushes", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-infra-apply-"));
    tempDirs.push(root);
    const repo = join(root, "repo");
    await mkdir(join(repo, "k8s"), { recursive: true });
    await writeFile(join(repo, "k8s/deployment.yaml"), sources[0]!.content, "utf8");
    await pexec("git", ["init", "--quiet"], { cwd: repo });
    await pexec("git", ["add", "k8s/deployment.yaml"], { cwd: repo });
    await pexec(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "base"],
      { cwd: repo },
    );
    const audit = auditInfraFiles([sources[0]!]);
    const blocked = await applyApprovedDraft(audit.draft, undefined, { targetRoot: repo });
    expect(blocked.applied).toBe(false);
    expect(blocked.error).toBe("approval_required");
    expect(await readFile(join(repo, "k8s/deployment.yaml"), "utf8")).toBe(sources[0]!.content);

    const decision = createApprovalDecisionForTest(audit.draft);
    const applied = await applyApprovedDraft(audit.draft, decision, { targetRoot: repo });
    expect(applied.applied).toBe(true);
    expect(applied.pushed).toBe(false);
    const updated = await readFile(join(repo, "k8s/deployment.yaml"), "utf8");
    expect(updated).toContain("replicas: 2");
    expect(updated).toContain("limits:");
    expect(updated).toContain("registry.example.invalid/api:pinned");
    expect(updated).toContain("PodDisruptionBudget");
    const remotes = await pexec("git", ["remote"], { cwd: repo });
    expect(remotes.stdout.trim()).toBe("");
  });

  it("does not flag a PDB that already covers the workload and audits directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-infra-dir-"));
    tempDirs.push(root);
    await mkdir(join(root, "k8s"), { recursive: true });
    await writeFile(
      join(root, "k8s/workload.yaml"),
      `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  labels:
    app: api
spec:
  replicas: 2
  template:
    spec:
      containers:
        - name: api
          image: registry.example.invalid/api:1.2.3
          resources:
            limits:
              cpu: 500m
              memory: 512Mi
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: api-pdb
spec:
  minAvailable: 1
  selector:
    matchLabels:
      app: api
`,
      "utf8",
    );
    const result = await auditInfraDirectory(root);
    expect(result.findings.some((finding) => finding.rule === "k8s_missing_pdb")).toBe(false);
    expect(result.findings.some((finding) => finding.rule === "k8s_missing_resource_limits")).toBe(false);
    expect(result.findings.some((finding) => finding.rule === "k8s_latest_image_tag")).toBe(false);
  });
});

function createApprovalDecisionForTest(draft: Parameters<typeof createApprovalDecision>[0]) {
  return createApprovalDecision(draft, {
    decision: "approved",
    approvedBy: "reviewer",
    decidedAt: "2026-12-19T00:00:00.000Z",
  });
}
