import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deploySubcommand } from "../deploy.js";
import {
  buildDeployPlan,
  renderAwsTerraformRoot,
  renderAzureTerraformRoot,
  renderGcpTerraformRoot,
  resolveAwsModuleSource,
  resolveDeployRequest,
  resolveModuleSource,
  type DeployRequest,
} from "../../../deploy/targets.js";
import { capture } from "./capture-stdio.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

async function workdir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-deploy-cli-"));
}

async function awsRequest(overrides: Record<string, unknown> = {}): Promise<DeployRequest> {
  const r = resolveDeployRequest({ target: "aws", cwd: "/tmp", ...overrides } as Parameters<typeof resolveDeployRequest>[0]);
  if (!r.ok) throw new Error(r.error);
  return r.request;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deploy request validation", () => {
  it("fills defaults for a valid target", () => {
    const r = resolveDeployRequest({ target: "aws", cwd: "/tmp" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.request).toMatchObject({
      target: "aws",
      clusterName: "dirgha",
      region: "us-east-1",
      namespace: "dirgha",
      imageDigest: "",
      outDir: "dirgha-deploy/aws",
      masterKeySecret: null,
      masterKeyEnv: null,
      existingNamespace: false,
      profile: "enterprise",
      projectId: "",
      subscriptionId: "",
    });
  });

  it("rejects a missing or unknown target", () => {
    expect(resolveDeployRequest({ cwd: "/tmp" })).toMatchObject({ ok: false, code: 2 });
    const unknown = resolveDeployRequest({ target: "heroku", cwd: "/tmp" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("unknown --target");
  });

  it("rejects a malformed digest, cluster name and namespace", () => {
    expect(resolveDeployRequest({ target: "aws", imageDigest: "sha256:abc", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", imageDigest: `sha256:${"A".repeat(64)}`, cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", clusterName: "-bad", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", clusterName: "ab", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", namespace: "Bad_NS", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", imageDigest: DIGEST, cwd: "/tmp" }).ok).toBe(true);
  });

  it("rejects a git ref outside the safe character set", () => {
    for (const ref of ["main&x=1", "a?b", "../evil", "main;rm"]) {
      expect(resolveDeployRequest({ target: "aws", ref, cwd: "/tmp" }).ok).toBe(false);
    }
    expect(resolveDeployRequest({ target: "aws", ref: "", cwd: "/tmp" }).ok).toBe(true);
    expect(resolveDeployRequest({ target: "aws", ref: "v2.1.4", cwd: "/tmp" }).ok).toBe(true);
    expect(resolveDeployRequest({ target: "aws", ref: "release/2.1", cwd: "/tmp" }).ok).toBe(true);
  });

  it("validates the master-key source flags", () => {
    expect(resolveDeployRequest({ target: "aws", masterKeySecret: "Bad_Secret", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", masterKeyEnv: "1BAD", cwd: "/tmp" }).ok).toBe(false);
    expect(
      resolveDeployRequest({ target: "aws", masterKeyEnv: "KEY", masterKeySecret: "dirgha-key", cwd: "/tmp" }).ok,
    ).toBe(false);
    const ok = resolveDeployRequest({ target: "aws", masterKeyEnv: "DIRGHA_TEST_KEY", cwd: "/tmp" });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.request.masterKeyEnv).toBe("DIRGHA_TEST_KEY");

    const secret = resolveDeployRequest({ target: "aws", masterKeySecret: "dirgha-master-key", cwd: "/tmp" });
    expect(secret.ok).toBe(true);
    if (secret.ok) expect(secret.request.existingNamespace).toBe(true);
  });

  it("validates --project-id for the gcp target only", () => {
    const gcp = resolveDeployRequest({ target: "gcp", projectId: "dirgha-prod-123", cwd: "/tmp" });
    expect(gcp.ok).toBe(true);
    if (gcp.ok) expect(gcp.request.projectId).toBe("dirgha-prod-123");
    expect(resolveDeployRequest({ target: "gcp", projectId: "Bad_Project", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "gcp", projectId: "abc", cwd: "/tmp" }).ok).toBe(false);
    const wrongTarget = resolveDeployRequest({ target: "aws", projectId: "dirgha-prod-123", cwd: "/tmp" });
    expect(wrongTarget.ok).toBe(false);
    if (!wrongTarget.ok) expect(wrongTarget.error).toContain("only applies to --target gcp");
  });

  it("validates --subscription-id for the azure target only", () => {
    const guid = "11111111-2222-3333-4444-555555555555";
    const azure = resolveDeployRequest({ target: "azure", subscriptionId: guid, cwd: "/tmp" });
    expect(azure.ok).toBe(true);
    if (azure.ok) expect(azure.request.subscriptionId).toBe(guid);
    expect(resolveDeployRequest({ target: "azure", subscriptionId: "not-a-guid", cwd: "/tmp" }).ok).toBe(false);
    expect(
      resolveDeployRequest({ target: "azure", subscriptionId: "11111111-2222-3333-4444-55555555555", cwd: "/tmp" }).ok,
    ).toBe(false);
    const wrongTarget = resolveDeployRequest({ target: "aws", subscriptionId: guid, cwd: "/tmp" });
    expect(wrongTarget.ok).toBe(false);
    if (!wrongTarget.ok) expect(wrongTarget.error).toContain("only applies to --target azure");
  });
});

describe("deploy plan", () => {
  it("plans the aws EKS target around the shared release module", () => {
    const r = resolveDeployRequest({ target: "aws", imageDigest: DIGEST, clusterName: "dirgha-prod", cwd: "/tmp" });
    if (!r.ok) throw new Error(r.error);
    const plan = buildDeployPlan(r.request);
    expect(plan.dryRun).toBe(true);
    expect(plan.status).toBe("module");
    expect(plan.terraform?.modules).toEqual([
      "deploy/terraform/aws-eks",
      "deploy/terraform/dirgha-release",
    ]);
    expect(plan.terraform?.stages).toEqual(["cluster", "release"]);
    expect(plan.release.chart).toBe("deploy/helm/dirgha");
    expect(plan.release.imagePinned).toBe(true);
    expect(plan.release.profile).toBe("enterprise");
    expect(plan.release.masterKey).toBe("unset");
    const resources = plan.resources.join("\n");
    expect(resources).toContain("helm_release: dirgha");
    expect(resources).toContain("dirgha-prod-gp3");
    expect(resources).toContain("single_nat_gateway");
    expect(plan.warnings.join("\n")).toContain("terraform apply creates billable AWS resources");
  });

  it("warns when the image digest or master key is missing", () => {
    const r = resolveDeployRequest({ target: "aws", cwd: "/tmp" });
    if (!r.ok) throw new Error(r.error);
    const plan = buildDeployPlan(r.request);
    expect(plan.release.imagePinned).toBe(false);
    expect(plan.warnings.join("\n")).toContain("no --image-digest");
    expect(plan.warnings.join("\n")).toContain("no master key");
  });

  it("records which master-key source the render uses", () => {
    const r = resolveDeployRequest({ target: "aws", masterKeySecret: "dirgha-master-key", cwd: "/tmp" });
    if (!r.ok) throw new Error(r.error);
    expect(buildDeployPlan(r.request).release.masterKey).toBe("secret");
  });

  it("plans the gcp GKE target around the shared release module", () => {
    const r = resolveDeployRequest({ target: "gcp", projectId: "dirgha-prod-123", imageDigest: DIGEST, cwd: "/tmp" });
    if (!r.ok) throw new Error(r.error);
    const plan = buildDeployPlan(r.request);
    expect(plan.status).toBe("module");
    expect(plan.terraform?.modules).toEqual([
      "deploy/terraform/gcp-gke",
      "deploy/terraform/dirgha-release",
    ]);
    expect(plan.terraform?.stages).toEqual(["cluster", "release"]);
    const resources = plan.resources.join("\n");
    expect(resources).toContain("helm_release: dirgha");
    expect(resources).toContain("storageclass: dirgha-pd");
    expect(resources).toContain("Secret Manager");
    expect(resources).toContain("gce_persistent_disk_csi_driver");
    expect(plan.warnings.join("\n")).toContain("terraform apply creates billable Google Cloud resources");
    expect(plan.steps[0]!.command).toContain("--project-id dirgha-prod-123");
    expect(plan.steps[0]!.command).toContain(`--image-digest ${DIGEST}`);
  });

  it("plans the azure AKS target around the shared release module", () => {
    const guid = "11111111-2222-3333-4444-555555555555";
    const r = resolveDeployRequest({
      target: "azure",
      clusterName: "dirgha-prod",
      subscriptionId: guid,
      imageDigest: DIGEST,
      cwd: "/tmp",
    });
    if (!r.ok) throw new Error(r.error);
    const plan = buildDeployPlan(r.request);
    expect(plan.status).toBe("module");
    expect(plan.terraform?.modules).toEqual([
      "deploy/terraform/azure-aks",
      "deploy/terraform/dirgha-release",
    ]);
    expect(plan.terraform?.stages).toEqual(["cluster", "release"]);
    const resources = plan.resources.join("\n");
    expect(resources).toContain("helm_release: dirgha");
    expect(resources).toContain("storageclass: dirgha-prod-azure-disk");
    expect(resources).toContain("key vault: dirghaprod-kv");
    expect(resources).toContain("private API server");
    expect(plan.warnings.join("\n")).toContain("terraform apply creates billable Azure resources");
    expect(plan.steps[0]!.command).toContain(`--subscription-id ${guid}`);
    expect(plan.steps[0]!.command).toContain(`--image-digest ${DIGEST}`);
  });

  it("marks cerebrium as spec-only", () => {
    const c = resolveDeployRequest({ target: "cerebrium", cwd: "/tmp" });
    if (!c.ok) throw new Error(c.error);
    const cplan = buildDeployPlan(c.request);
    expect(cplan.status).toBe("spec");
    expect(cplan.docs).toBe("docs/deploy/cerebrium-adapter.md");
  });
});

describe("terraform root rendering", () => {
  it("resolves local modules relative to the render directory and falls back to pinned git sources", () => {
    expect(resolveAwsModuleSource("/repo", "main", "/repo/dirgha-deploy/aws", () => true)).toBe(
      "../../deploy/terraform/aws-eks",
    );
    expect(resolveAwsModuleSource("/repo", "main", "/repo", () => true)).toBe("./deploy/terraform/aws-eks");
    expect(resolveAwsModuleSource("/elsewhere", "v2.1.4", "/elsewhere/out", () => false)).toBe(
      "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=v2.1.4",
    );
    expect(
      resolveModuleSource("/elsewhere", "deploy/terraform/dirgha-release", "main", "/elsewhere/out", () => false),
    ).toBe("git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/dirgha-release?ref=main");
  });

  it("renders a two-stage root: cluster/ then release/", async () => {
    const request = await awsRequest({
      clusterName: "dirgha-prod",
      region: "eu-west-1",
      imageDigest: DIGEST,
      masterKeySecret: "dirgha-master-key",
    });
    const files = renderAwsTerraformRoot(request, {
      clusterSource: "../../deploy/terraform/aws-eks",
      releaseSource: "../../deploy/terraform/dirgha-release",
    });
    const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
    expect(Object.keys(byName).sort()).toEqual([
      "README.md",
      "cluster/main.tf",
      "cluster/terraform.tfvars",
      "cluster/variables.tf",
      "release/main.tf",
      "release/terraform.tfvars",
      "release/variables.tf",
    ]);
    const cluster = byName["cluster/main.tf"];
    expect(cluster).toContain('source = "../../deploy/terraform/aws-eks"');
    expect(cluster).toContain('provider "aws"');
    expect(cluster).not.toContain("helm");
    const release = byName["release/main.tf"];
    expect(release).toContain('source = "../../deploy/terraform/dirgha-release"');
    expect(release).toContain('data "aws_eks_cluster" "dirgha"');
    expect(release).toContain('data "aws_eks_cluster_auth" "dirgha"');
    expect(release).toContain('provider "kubernetes"');
    expect(release).toContain('provider "helm"');
    expect(release).toContain("data.aws_eks_cluster.dirgha.endpoint");
    expect(release).toContain('storage_class_name         = "${var.cluster_name}-gp3"');
    expect(release).not.toContain("module.cluster");
    expect(byName["release/variables.tf"]).toContain('variable "master_key"');
    expect(byName["release/terraform.tfvars"]).toContain('cluster_name     = "dirgha-prod"');
    expect(byName["release/terraform.tfvars"]).toContain('region           = "eu-west-1"');
    expect(byName["release/terraform.tfvars"]).toContain(DIGEST);
    expect(byName["release/terraform.tfvars"]).toContain('existing_master_key_secret = "dirgha-master-key"');
    expect(byName["release/terraform.tfvars"]).toContain("create_namespace = false");
    expect(byName["cluster/terraform.tfvars"]).toContain('cluster_name = "dirgha-prod"');
    expect(byName["README.md"]).toContain("cd cluster");
    expect(byName["README.md"]).toContain("cd ../release");
  });

  it("creates the namespace unless it already exists", async () => {
    const fresh = await awsRequest();
    const freshFiles = renderAwsTerraformRoot(fresh, {
      clusterSource: "./c",
      releaseSource: "./r",
    });
    expect(freshFiles.find((f) => f.name === "release/terraform.tfvars")?.content).toContain(
      "create_namespace = true",
    );
    const existing = await awsRequest({ existingNamespace: true });
    const existingFiles = renderAwsTerraformRoot(existing, {
      clusterSource: "./c",
      releaseSource: "./r",
    });
    expect(existingFiles.find((f) => f.name === "release/terraform.tfvars")?.content).toContain(
      "create_namespace = false",
    );
  });

  it("renders a GCP two-stage root: GKE cluster, then release reading Secret Manager", async () => {
    const r = resolveDeployRequest({
      target: "gcp",
      clusterName: "dirgha-prod",
      region: "europe-west1",
      projectId: "dirgha-prod-123",
      imageDigest: DIGEST,
      masterKeyEnv: "DIRGHA_TEST_KEY",
      cwd: "/tmp",
    });
    if (!r.ok) throw new Error(r.error);
    const files = renderGcpTerraformRoot(r.request, {
      clusterSource: "../../deploy/terraform/gcp-gke",
      releaseSource: "../../deploy/terraform/dirgha-release",
      masterKey: "0123456789abcdef0123456789abcdef",
    });
    const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
    expect(Object.keys(byName).sort()).toEqual([
      "README.md",
      "cluster/main.tf",
      "cluster/terraform.tfvars",
      "cluster/variables.tf",
      "release/main.tf",
      "release/terraform.tfvars",
      "release/variables.tf",
    ]);
    const cluster = byName["cluster/main.tf"];
    expect(cluster).toContain('source = "../../deploy/terraform/gcp-gke"');
    expect(cluster).toContain('provider "google"');
    expect(cluster).not.toContain("helm");
    expect(byName["cluster/terraform.tfvars"]).toContain('project_id               = "dirgha-prod-123"');
    expect(byName["cluster/terraform.tfvars"]).toContain("create_master_key_secret = true");
    expect(byName["cluster/terraform.tfvars"]).toContain('master_key = "0123456789abcdef0123456789abcdef"');
    expect(files.find((f) => f.name === "cluster/terraform.tfvars")?.mode).toBe(0o600);
    expect(byName["cluster/variables.tf"]).toContain('variable "master_key"');
    const release = byName["release/main.tf"];
    expect(release).toContain('source = "../../deploy/terraform/dirgha-release"');
    expect(release).toContain('data "google_container_cluster" "dirgha"');
    expect(release).toContain('data "google_client_config" "current"');
    expect(release).toContain('data "google_secret_manager_secret_version" "master_key"');
    expect(release).toContain("pd.csi.storage.gke.io");
    expect(release).toContain('storage_class_name  = "\${var.cluster_name}-pd"');
    expect(release).toContain('provider "kubernetes"');
    expect(release).toContain('provider "helm"');
    expect(release).not.toContain("module.cluster");
    expect(byName["release/terraform.tfvars"]).toContain('project_id             = "dirgha-prod-123"');
    expect(byName["release/terraform.tfvars"]).toContain(DIGEST);
    expect(byName["release/terraform.tfvars"]).not.toContain("0123456789abcdef0123456789abcdef");
    expect(byName["README.md"]).toContain("cd cluster");
    expect(byName["README.md"]).toContain("cd ../release");
  });

  it("renders a pre-existing GCP master-key Secret without creating a Secret Manager secret", async () => {
    const r = resolveDeployRequest({
      target: "gcp",
      imageDigest: DIGEST,
      masterKeySecret: "dirgha-master-key",
      cwd: "/tmp",
    });
    if (!r.ok) throw new Error(r.error);
    const files = renderGcpTerraformRoot(r.request, {
      clusterSource: "./gcp-gke",
      releaseSource: "./dirgha-release",
    });
    const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
    expect(byName["cluster/terraform.tfvars"]).toContain("create_master_key_secret = false");
    expect(byName["cluster/terraform.tfvars"]).toContain("master_key = null");
    expect(byName["release/terraform.tfvars"]).toContain('existing_master_key_secret = "dirgha-master-key"');
    expect(byName["release/terraform.tfvars"]).toContain("create_namespace       = false");
  });

  it("renders an Azure two-stage root: AKS cluster with Key Vault, then release reading the vault", async () => {
    const r = resolveDeployRequest({
      target: "azure",
      clusterName: "dirgha-prod",
      region: "westeurope",
      subscriptionId: "11111111-2222-3333-4444-555555555555",
      imageDigest: DIGEST,
      masterKeyEnv: "DIRGHA_TEST_KEY",
      cwd: "/tmp",
    });
    if (!r.ok) throw new Error(r.error);
    const files = renderAzureTerraformRoot(r.request, {
      clusterSource: "../../deploy/terraform/azure-aks",
      releaseSource: "../../deploy/terraform/dirgha-release",
      masterKey: "0123456789abcdef0123456789abcdef",
    });
    const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
    expect(Object.keys(byName).sort()).toEqual([
      "README.md",
      "cluster/main.tf",
      "cluster/terraform.tfvars",
      "cluster/variables.tf",
      "release/main.tf",
      "release/terraform.tfvars",
      "release/variables.tf",
    ]);
    const cluster = byName["cluster/main.tf"];
    expect(cluster).toContain('source = "../../deploy/terraform/azure-aks"');
    expect(cluster).toContain('provider "azurerm"');
    expect(cluster).toContain("location                 = var.region");
    expect(cluster).not.toContain("helm");
    expect(byName["cluster/terraform.tfvars"]).toContain(
      'subscription_id          = "11111111-2222-3333-4444-555555555555"',
    );
    expect(byName["cluster/terraform.tfvars"]).toContain("create_master_key_secret = true");
    expect(byName["cluster/terraform.tfvars"]).toContain('master_key = "0123456789abcdef0123456789abcdef"');
    expect(files.find((f) => f.name === "cluster/terraform.tfvars")?.mode).toBe(0o600);
    expect(byName["cluster/variables.tf"]).toContain('variable "master_key"');
    const release = byName["release/main.tf"];
    expect(release).toContain('source = "../../deploy/terraform/dirgha-release"');
    expect(release).toContain('data "azurerm_kubernetes_cluster" "dirgha"');
    expect(release).toContain('data "azurerm_key_vault" "dirgha"');
    expect(release).toContain('data "azurerm_key_vault_secret" "master_key"');
    expect(release).toContain("disk.csi.azure.com");
    expect(release).toContain('storage_class_name  = "${var.cluster_name}-azure-disk"');
    expect(release).toContain('provider "kubernetes"');
    expect(release).toContain('provider "helm"');
    expect(release).not.toContain("module.cluster");
    expect(byName["release/terraform.tfvars"]).toContain(
      'subscription_id        = "11111111-2222-3333-4444-555555555555"',
    );
    expect(byName["release/terraform.tfvars"]).toContain(DIGEST);
    expect(byName["release/terraform.tfvars"]).not.toContain("0123456789abcdef0123456789abcdef");
    expect(byName["README.md"]).toContain("cd cluster");
    expect(byName["README.md"]).toContain("cd ../release");
  });

  it("renders a pre-existing Azure master-key Secret without creating a Key Vault secret", async () => {
    const r = resolveDeployRequest({
      target: "azure",
      imageDigest: DIGEST,
      masterKeySecret: "dirgha-master-key",
      cwd: "/tmp",
    });
    if (!r.ok) throw new Error(r.error);
    const files = renderAzureTerraformRoot(r.request, {
      clusterSource: "./azure-aks",
      releaseSource: "./dirgha-release",
    });
    const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
    expect(byName["cluster/terraform.tfvars"]).toContain("create_master_key_secret = false");
    expect(byName["cluster/terraform.tfvars"]).toContain("master_key = null");
    expect(byName["release/terraform.tfvars"]).toContain('existing_master_key_secret = "dirgha-master-key"');
    expect(byName["release/terraform.tfvars"]).toContain("create_namespace       = false");
  });

  it("writes a master key from the environment into tfvars with mode 0600 and escapes HCL templates", async () => {
    const request = await awsRequest({ masterKeyEnv: "DIRGHA_TEST_KEY", imageDigest: DIGEST });
    const files = renderAwsTerraformRoot(request, {
      clusterSource: "./deploy/terraform/aws-eks",
      releaseSource: "./deploy/terraform/dirgha-release",
      masterKey: "pass${x}%{y}",
    });
    const tfvars = files.find((f) => f.name === "release/terraform.tfvars");
    expect(tfvars?.content).toContain('master_key                 = "pass$${x}%%{y}"');
    expect(tfvars?.mode).toBe(0o600);
    expect(files.find((f) => f.name === "release/main.tf")?.content).not.toContain("pass$${x}");
  });
});

describe("dirgha deploy subcommand", () => {
  it("lists the four targets as JSON", async () => {
    const dir = await workdir();
    const { code, out } = await capture(() =>
      deploySubcommand.run(["--list-targets", "--json"], { cwd: dir }),
    );
    expect(code).toBe(0);
    const env = JSON.parse(out) as { ok: boolean; data: { targets: Array<{ id: string; status: string }> } };
    expect(env.ok).toBe(true);
    expect(env.data.targets.map((t) => t.id)).toEqual(["aws", "gcp", "azure", "cerebrium"]);
    expect(env.data.targets.find((t) => t.id === "azure")?.status).toBe("module");
  });

  it("renders the aws root into --out and reports the files", async () => {
    const dir = await workdir();
    const outDir = join(dir, "out");
    const { code, out } = await capture(() =>
      deploySubcommand.run(
        [
          "--target", "aws", "--render", "--out", outDir,
          "--cluster-name", "dirgha-prod", "--image-digest", DIGEST,
          "--master-key-secret", "dirgha-master-key", "--json",
        ],
        { cwd: dir },
      ),
    );
    expect(code).toBe(0);
    const env = JSON.parse(out) as {
      ok: boolean;
      data: { rendered: string[]; outDir: string; terraform: { modules: string[] } };
    };
    expect(env.ok).toBe(true);
    expect(env.data.rendered.sort()).toEqual([
      "README.md",
      "cluster/main.tf",
      "cluster/terraform.tfvars",
      "cluster/variables.tf",
      "release/main.tf",
      "release/terraform.tfvars",
      "release/variables.tf",
    ]);
    const cluster = await readFile(join(outDir, "cluster", "main.tf"), "utf8");
    expect(cluster).toContain('module "cluster"');
    expect(cluster).toContain("git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=main");
    const release = await readFile(join(outDir, "release", "main.tf"), "utf8");
    expect(release).toContain('module "release"');
    expect(release).toContain("git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/dirgha-release?ref=main");
    const tfvars = await readFile(join(outDir, "release", "terraform.tfvars"), "utf8");
    expect(tfvars).toContain('cluster_name     = "dirgha-prod"');
    expect(tfvars).toContain('existing_master_key_secret = "dirgha-master-key"');
    expect(tfvars).toContain("create_namespace = false");
  });

  it("uses local module paths that resolve from the render directory", async () => {
    const dir = await workdir();
    await mkdir(join(dir, "deploy", "terraform", "aws-eks"), { recursive: true });
    await mkdir(join(dir, "deploy", "terraform", "dirgha-release"), { recursive: true });
    const outDir = join(dir, "out");
    const { code } = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--render", "--out", outDir], { cwd: dir }),
    );
    expect(code).toBe(0);
    const cluster = await readFile(join(outDir, "cluster", "main.tf"), "utf8");
    const release = await readFile(join(outDir, "release", "main.tf"), "utf8");
    expect(cluster).toContain('source = "../../deploy/terraform/aws-eks"');
    expect(release).toContain('source = "../../deploy/terraform/dirgha-release"');
    expect(existsSync(resolve(outDir, "cluster", "../../deploy/terraform/aws-eks"))).toBe(true);
    expect(existsSync(resolve(outDir, "release", "../../deploy/terraform/dirgha-release"))).toBe(true);
  });

  it("renders the gcp root into --out with the gcp-gke module and a private master key", async () => {
    const dir = await workdir();
    await mkdir(join(dir, "deploy", "terraform", "gcp-gke"), { recursive: true });
    await mkdir(join(dir, "deploy", "terraform", "dirgha-release"), { recursive: true });
    const outDir = join(dir, "out");
    process.env.DIRGHA_TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef";
    try {
      const { code, out } = await capture(() =>
        deploySubcommand.run(
          [
            "--target", "gcp", "--render", "--out", outDir,
            "--project-id", "dirgha-prod-123", "--image-digest", DIGEST,
            "--master-key-env", "DIRGHA_TEST_MASTER_KEY", "--json",
          ],
          { cwd: dir },
        ),
      );
      expect(code).toBe(0);
      expect(out).not.toContain("0123456789abcdef0123456789abcdef");
      const env = JSON.parse(out) as { ok: boolean; data: { rendered: string[]; terraform: { modules: string[] } } };
      expect(env.ok).toBe(true);
      expect(env.data.terraform.modules).toEqual(["deploy/terraform/gcp-gke", "deploy/terraform/dirgha-release"]);
      const cluster = await readFile(join(outDir, "cluster", "main.tf"), "utf8");
      expect(cluster).toContain('source = "../../deploy/terraform/gcp-gke"');
      const release = await readFile(join(outDir, "release", "main.tf"), "utf8");
      expect(release).toContain('source = "../../deploy/terraform/dirgha-release"');
      expect(release).toContain("data.google_secret_manager_secret_version.master_key[0].secret_data");
      const tfvars = await readFile(join(outDir, "release", "terraform.tfvars"), "utf8");
      expect(tfvars).toContain('project_id             = "dirgha-prod-123"');
      if (process.platform !== "win32") {
        const info = await stat(join(outDir, "cluster", "terraform.tfvars"));
        expect(info.mode & 0o777).toBe(0o600);
      }
    } finally {
      delete process.env.DIRGHA_TEST_MASTER_KEY;
    }
  });

  it("renders the azure root into --out with the azure-aks module and a private master key", async () => {
    const dir = await workdir();
    await mkdir(join(dir, "deploy", "terraform", "azure-aks"), { recursive: true });
    await mkdir(join(dir, "deploy", "terraform", "dirgha-release"), { recursive: true });
    const outDir = join(dir, "out");
    process.env.DIRGHA_TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef";
    try {
      const { code, out } = await capture(() =>
        deploySubcommand.run(
          [
            "--target", "azure", "--render", "--out", outDir,
            "--subscription-id", "11111111-2222-3333-4444-555555555555",
            "--image-digest", DIGEST, "--master-key-env", "DIRGHA_TEST_MASTER_KEY", "--json",
          ],
          { cwd: dir },
        ),
      );
      expect(code).toBe(0);
      expect(out).not.toContain("0123456789abcdef0123456789abcdef");
      const env = JSON.parse(out) as { ok: boolean; data: { rendered: string[]; terraform: { modules: string[] } } };
      expect(env.ok).toBe(true);
      expect(env.data.terraform.modules).toEqual(["deploy/terraform/azure-aks", "deploy/terraform/dirgha-release"]);
      const cluster = await readFile(join(outDir, "cluster", "main.tf"), "utf8");
      expect(cluster).toContain('source = "../../deploy/terraform/azure-aks"');
      const release = await readFile(join(outDir, "release", "main.tf"), "utf8");
      expect(release).toContain('source = "../../deploy/terraform/dirgha-release"');
      expect(release).toContain("data.azurerm_key_vault_secret.master_key[0].value");
      const tfvars = await readFile(join(outDir, "release", "terraform.tfvars"), "utf8");
      expect(tfvars).toContain('subscription_id        = "11111111-2222-3333-4444-555555555555"');
      if (process.platform !== "win32") {
        const info = await stat(join(outDir, "cluster", "terraform.tfvars"));
        expect(info.mode & 0o777).toBe(0o600);
      }
    } finally {
      delete process.env.DIRGHA_TEST_MASTER_KEY;
    }
  });

  it("refuses to overwrite an existing render directory unless --force is passed", async () => {
    const dir = await workdir();
    const outDir = join(dir, "out");
    const first = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--render", "--out", outDir, "--json"], { cwd: dir }),
    );
    expect(first.code).toBe(0);
    await writeFile(join(outDir, "release", "terraform.tfvars"), "# operator edit\n", "utf-8");

    const second = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--render", "--out", outDir, "--json"], { cwd: dir }),
    );
    expect(second.code).toBe(2);
    expect(JSON.parse(second.out).error.code).toBe("CONFLICT");
    expect(await readFile(join(outDir, "release", "terraform.tfvars"), "utf8")).toBe("# operator edit\n");

    const forced = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--render", "--out", outDir, "--force", "--json"], {
        cwd: dir,
      }),
    );
    expect(forced.code).toBe(0);
    expect(await readFile(join(outDir, "release", "terraform.tfvars"), "utf8")).toContain('cluster_name     = "dirgha"');
  });

  it("writes the master key from --master-key-env privately and never echoes it", async () => {
    const dir = await workdir();
    const outDir = join(dir, "out");
    process.env.DIRGHA_TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef";
    try {
      const { code, out } = await capture(() =>
        deploySubcommand.run(
          [
            "--target", "aws", "--render", "--out", outDir,
            "--image-digest", DIGEST, "--master-key-env", "DIRGHA_TEST_MASTER_KEY", "--json",
          ],
          { cwd: dir },
        ),
      );
      expect(code).toBe(0);
      expect(out).not.toContain("0123456789abcdef0123456789abcdef");
      const tfvars = await readFile(join(outDir, "release", "terraform.tfvars"), "utf8");
      expect(tfvars).toContain('master_key                 = "0123456789abcdef0123456789abcdef"');
      if (process.platform !== "win32") {
        const info = await stat(join(outDir, "release", "terraform.tfvars"));
        expect(info.mode & 0o777).toBe(0o600);
      }
    } finally {
      delete process.env.DIRGHA_TEST_MASTER_KEY;
    }
  });

  it.skipIf(process.platform === "win32")(
    "tightens tfvars to 0600 when --force rerenders a directory with a master key",
    async () => {
      const dir = await workdir();
      const outDir = join(dir, "out");
      const plain = await capture(() =>
        deploySubcommand.run(["--target", "aws", "--render", "--out", outDir, "--json"], { cwd: dir }),
      );
      expect(plain.code).toBe(0);
      const tfvarsPath = join(outDir, "release", "terraform.tfvars");
      expect((await stat(tfvarsPath)).mode & 0o777).not.toBe(0o600);
      process.env.DIRGHA_TEST_MASTER_KEY = "fedcba9876543210fedcba9876543210";
      try {
        const forced = await capture(() =>
          deploySubcommand.run(
            ["--target", "aws", "--render", "--force", "--out", outDir, "--master-key-env", "DIRGHA_TEST_MASTER_KEY", "--json"],
            { cwd: dir },
          ),
        );
        expect(forced.code).toBe(0);
        expect((await stat(tfvarsPath)).mode & 0o777).toBe(0o600);
      } finally {
        delete process.env.DIRGHA_TEST_MASTER_KEY;
      }
    },
  );

  it("exits 2 when --master-key-env names an unset variable", async () => {
    const dir = await workdir();
    const { code, out } = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--master-key-env", "DIRGHA_TEST_UNSET", "--json"], {
        cwd: dir,
      }),
    );
    expect(code).toBe(2);
    expect(JSON.parse(out).error.message).toContain("DIRGHA_TEST_UNSET");
  });

  it("refuses --apply", async () => {
    const dir = await workdir();
    const { code, out } = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--apply", "--json"], { cwd: dir }),
    );
    expect(code).toBe(2);
    const env = JSON.parse(out) as { ok: boolean; error: { code: string } };
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("FORBIDDEN");
  });

  it("exits 2 on a missing target and on --render for a spec-only target", async () => {
    const dir = await workdir();
    const missing = await capture(() => deploySubcommand.run(["--json"], { cwd: dir }));
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.out).error.code).toBe("INVALID_ARGUMENT");

    const cerebrium = await capture(() =>
      deploySubcommand.run(["--target", "cerebrium", "--render", "--json"], { cwd: dir }),
    );
    expect(cerebrium.code).toBe(2);
    expect(JSON.parse(cerebrium.out).error.message).toContain("no Terraform module");
  });

  it.skipIf(process.platform === "win32")(
    "keeps stdout to one JSON envelope and plans the cluster stage with --terraform-plan",
    async () => {
      const dir = await workdir();
      const binDir = join(dir, "bin");
      await mkdir(binDir, { recursive: true });
      const fake = join(binDir, "terraform");
      await writeFile(fake, '#!/bin/sh\necho "fake terraform $* in $(pwd)"\nexit 0\n', "utf-8");
      await chmod(fake, 0o755);
      const savedPath = process.env.PATH ?? "";
      process.env.PATH = `${binDir}:${savedPath}`;
      try {
        const outDir = join(dir, "out");
        const { code, out, err } = await capture(() =>
          deploySubcommand.run(
            [
              "--target", "aws", "--terraform-plan", "--out", outDir,
              "--image-digest", DIGEST, "--master-key-secret", "dirgha-master-key", "--json",
            ],
            { cwd: dir },
          ),
        );
        expect(code).toBe(0);
        const lines = out.trim().split("\n");
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]).ok).toBe(true);
        expect(err).toContain("fake terraform init");
        expect(err).toContain(`in ${realpathSync(join(outDir, "cluster"))}`);
      } finally {
        process.env.PATH = savedPath;
      }
    },
  );

  it("plans cerebrium without writing files", async () => {
    const dir = await workdir();
    const { code, out } = await capture(() =>
      deploySubcommand.run(["--target", "cerebrium", "--json"], { cwd: dir }),
    );
    expect(code).toBe(0);
    const env = JSON.parse(out) as { ok: boolean; data: { status: string; rendered: string[] } };
    expect(env.ok).toBe(true);
    expect(env.data.status).toBe("spec");
    expect(env.data.rendered).toEqual([]);
    expect(existsSync(join(dir, "dirgha-deploy"))).toBe(false);
  });

  it("prints a human plan and help", async () => {
    const dir = await workdir();
    const help = await capture(() => deploySubcommand.run(["--help"], { cwd: dir }));
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha deploy");
    const plan = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--cluster-name", "dirgha-prod"], { cwd: dir }),
    );
    expect(plan.code).toBe(0);
    expect(plan.out).toContain("Deploy plan (dry run");
    expect(plan.out).toContain("deploy/terraform/aws-eks + deploy/terraform/dirgha-release");
  });
});
