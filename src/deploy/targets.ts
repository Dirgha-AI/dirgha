/**
 * `dirgha deploy` target registry and plan builder.
 *
 * One CLI surface for the four deployment targets. The CLI never creates
 * cloud resources: it validates a request, prints a plan, and (for `aws`,
 * `gcp` and `azure`) renders two Terraform roots: `cluster/` (the target's
 * cluster module: `aws-eks`, `gcp-gke` or `azure-aks`) and `release/` (the
 * `deploy/terraform/dirgha-release` module, the Helm release of
 * `deploy/helm/dirgha`: control plane + fail-closed policy gate). Two stages
 * because the kubernetes and helm
 * providers need the cluster endpoint at plan time; stage two reads the
 * cluster the operator applied in stage one. Applying stays with the
 * operator's own `terraform apply`.
 */

import { relative, resolve, sep } from "node:path";

export type DeployTargetId = "aws" | "gcp" | "azure" | "cerebrium";

export type DeployTargetStatus = "module" | "spec";

export interface DeployTargetSpec {
  id: DeployTargetId;
  label: string;
  /** `module` ships Terraform modules here; `spec` has a written adapter design only. */
  status: DeployTargetStatus;
  platform: string;
  /** Repo-relative Terraform cluster module, or null when no module exists yet. */
  modulePath: string | null;
  /** Repo-relative design document. */
  docPath: string;
  defaultRegion: string;
  summary: string;
}

/** Repo-relative module that installs the shared Helm chart on any cluster. */
export const RELEASE_MODULE_PATH = "deploy/terraform/dirgha-release";

export const DEPLOY_TARGETS: Record<DeployTargetId, DeployTargetSpec> = {
  aws: {
    id: "aws",
    label: "Amazon EKS",
    status: "module",
    platform: "aws",
    modulePath: "deploy/terraform/aws-eks",
    docPath: "docs/deploy/multi-cloud.md",
    defaultRegion: "us-east-1",
    summary: "EKS cluster + gp3 data volume + the Dirgha Helm release (control plane + policy gate).",
  },
  gcp: {
    id: "gcp",
    label: "Google Kubernetes Engine",
    status: "module",
    platform: "gcp",
    modulePath: "deploy/terraform/gcp-gke",
    docPath: "docs/deploy/multi-cloud.md",
    defaultRegion: "us-central1",
    summary: "GKE cluster + Secret Manager master key + Persistent Disk /data + the same Dirgha Helm release.",
  },
  azure: {
    id: "azure",
    label: "Azure Kubernetes Service",
    status: "module",
    platform: "azure",
    modulePath: "deploy/terraform/azure-aks",
    docPath: "docs/deploy/multi-cloud.md",
    defaultRegion: "eastus",
    summary: "AKS cluster + Key Vault master key + Azure Managed Disk /data + the same Dirgha Helm release.",
  },
  cerebrium: {
    id: "cerebrium",
    label: "Cerebrium (serverless GPU)",
    status: "spec",
    platform: "cerebrium",
    modulePath: null,
    docPath: "docs/deploy/cerebrium-adapter.md",
    defaultRegion: "global",
    summary: "Serverless GPU worker adapter for the gate and GPU-bound jobs. Design only; no API calls.",
  },
};

export const DEPLOY_TARGET_IDS: readonly DeployTargetId[] = ["aws", "gcp", "azure", "cerebrium"];

export function isDeployTargetId(value: string): value is DeployTargetId {
  return (DEPLOY_TARGET_IDS as readonly string[]).includes(value);
}

export interface DeployRequest {
  target: DeployTargetId;
  clusterName: string;
  region: string;
  namespace: string;
  /** sha256:<64 hex>, or "" when the operator has not pinned one yet. */
  imageDigest: string;
  outDir: string;
  /** Git ref used when the Terraform modules are sourced from GitHub. */
  ref: string;
  /** Name of a pre-existing master-key Secret in the namespace, or null. */
  masterKeySecret: string | null;
  /** Name of the environment variable holding the master key, or null. */
  masterKeyEnv: string | null;
  /** True when the namespace already exists (the release does not create it). */
  existingNamespace: boolean;
  profile: "enterprise" | "default";
  /** GCP project id, or "" to use the provider's default project. */
  projectId: string;
  /** Azure subscription id, or "" to use the provider's default subscription. */
  subscriptionId: string;
}

export interface DeployRequestInput {
  target?: string;
  clusterName?: string;
  region?: string;
  namespace?: string;
  imageDigest?: string;
  outDir?: string;
  ref?: string;
  masterKeySecret?: string;
  masterKeyEnv?: string;
  existingNamespace?: boolean;
  profile?: string;
  projectId?: string;
  subscriptionId?: string;
  cwd: string;
}

export type DeployRequestResult =
  | { ok: true; request: DeployRequest }
  | { ok: false; code: number; error: string };

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const CLUSTER_NAME_RE = /^[a-z][a-z0-9-]{1,31}[a-z0-9]$/;
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function resolveDeployRequest(input: DeployRequestInput): DeployRequestResult {
  const target = (input.target ?? "").trim().toLowerCase();
  if (!target) {
    return {
      ok: false,
      code: 2,
      error: `missing --target (one of ${DEPLOY_TARGET_IDS.join(", ")})`,
    };
  }
  if (!isDeployTargetId(target)) {
    return {
      ok: false,
      code: 2,
      error: `unknown --target "${input.target}" (one of ${DEPLOY_TARGET_IDS.join(", ")})`,
    };
  }
  const spec = DEPLOY_TARGETS[target];
  const clusterName = (input.clusterName ?? "dirgha").trim();
  if (!CLUSTER_NAME_RE.test(clusterName)) {
    return {
      ok: false,
      code: 2,
      error: `invalid --cluster-name "${clusterName}": lowercase letters, digits and dashes, 3-33 characters, starting with a letter`,
    };
  }
  const namespace = (input.namespace ?? "dirgha").trim();
  if (!NAMESPACE_RE.test(namespace)) {
    return {
      ok: false,
      code: 2,
      error: `invalid --namespace "${namespace}": a Kubernetes DNS label`,
    };
  }
  const imageDigest = (input.imageDigest ?? "").trim();
  if (imageDigest && !DIGEST_RE.test(imageDigest)) {
    return {
      ok: false,
      code: 2,
      error: `invalid --image-digest "${imageDigest}": expected sha256:<64 lowercase hex>`,
    };
  }
  const region = (input.region ?? spec.defaultRegion).trim();
  if (!/^[a-z0-9-]+$/.test(region)) {
    return { ok: false, code: 2, error: `invalid --region "${region}"` };
  }
  const outDir = (input.outDir ?? `dirgha-deploy/${target}`).trim();
  if (!outDir) {
    return { ok: false, code: 2, error: "--out must not be empty" };
  }
  const ref = (input.ref ?? "main").trim() || "main";
  if (!GIT_REF_RE.test(ref) || ref.includes("..")) {
    return {
      ok: false,
      code: 2,
      error: `invalid --ref "${ref}": a git ref of letters, digits, '.', '_', '/' and '-'`,
    };
  }
  const masterKeySecret = (input.masterKeySecret ?? "").trim() || null;
  if (masterKeySecret && !NAMESPACE_RE.test(masterKeySecret)) {
    return {
      ok: false,
      code: 2,
      error: `invalid --master-key-secret "${masterKeySecret}": a Kubernetes Secret name (DNS subdomain label)`,
    };
  }
  const masterKeyEnv = (input.masterKeyEnv ?? "").trim() || null;
  if (masterKeyEnv && !ENV_NAME_RE.test(masterKeyEnv)) {
    return {
      ok: false,
      code: 2,
      error: `invalid --master-key-env "${masterKeyEnv}": an environment variable name`,
    };
  }
  if (masterKeySecret && masterKeyEnv) {
    return {
      ok: false,
      code: 2,
      error: "pass only one of --master-key-secret and --master-key-env",
    };
  }
  const profile = (input.profile ?? "enterprise").trim().toLowerCase();
  if (profile !== "enterprise" && profile !== "default") {
    return { ok: false, code: 2, error: `invalid --profile "${input.profile}": enterprise or default` };
  }
  const projectId = (input.projectId ?? "").trim();
  if (projectId && target !== "gcp") {
    return { ok: false, code: 2, error: "--project-id only applies to --target gcp" };
  }
  if (projectId && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
    return {
      ok: false,
      code: 2,
      error: `invalid --project-id "${projectId}": a GCP project id (lowercase letters, digits and dashes, 6-30 characters)`,
    };
  }
  const subscriptionId = (input.subscriptionId ?? "").trim();
  if (subscriptionId && target !== "azure") {
    return { ok: false, code: 2, error: "--subscription-id only applies to --target azure" };
  }
  if (
    subscriptionId &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(subscriptionId)
  ) {
    return {
      ok: false,
      code: 2,
      error: `invalid --subscription-id "${subscriptionId}": expected a subscription GUID (8-4-4-4-12 hex)`,
    };
  }
  return {
    ok: true,
    request: {
      target,
      clusterName,
      region,
      namespace,
      imageDigest,
      outDir,
      ref,
      masterKeySecret,
      masterKeyEnv,
      existingNamespace: input.existingNamespace === true || masterKeySecret !== null,
      profile,
      projectId,
      subscriptionId,
    },
  };
}

export interface DeployPlanStep {
  step: string;
  command: string;
}

export interface DeployPlan {
  action: "deploy.plan";
  dryRun: true;
  target: DeployTargetId;
  status: DeployTargetStatus;
  platform: string;
  label: string;
  cluster: { name: string; region: string; namespace: string };
  release: {
    name: string;
    chart: string;
    chartVersion: string;
    imageDigest: string | null;
    imagePinned: boolean;
    profile: "enterprise" | "default";
    masterKey: "env" | "secret" | "unset";
  };
  terraform: { modules: string[]; stages: string[]; outDir: string } | null;
  resources: string[];
  steps: DeployPlanStep[];
  warnings: string[];
  docs: string;
}

export interface BuildDeployPlanOptions {
  /** Repo-relative module source override, or null for the GitHub source. */
  moduleSource?: string | null;
  chartVersion?: string;
}

/** Chart version the CLI was built against (`deploy/helm/dirgha/Chart.yaml`). */
export const CHART_VERSION = "0.1.1";

export function buildDeployPlan(
  request: DeployRequest,
  options: BuildDeployPlanOptions = {},
): DeployPlan {
  const spec = DEPLOY_TARGETS[request.target];
  const warnings: string[] = [];
  if (!request.imageDigest) {
    warnings.push(
      "no --image-digest: the release refuses to install without a pinned digest; run scripts/cloud-smoke.sh, then set image_digest before apply",
    );
  }
  const masterKey = request.masterKeyEnv ? "env" : request.masterKeySecret ? "secret" : "unset";
  if (spec.modulePath !== null && masterKey === "unset") {
    warnings.push(
      "no master key: pass --master-key-env <VAR> or --master-key-secret <name> (or set master_key in the rendered tfvars) — the release refuses to install without one",
    );
  }
  if (spec.modulePath !== null && request.masterKeySecret && !request.existingNamespace) {
    warnings.push(
      `--master-key-secret ${request.masterKeySecret} must already exist in namespace ${request.namespace}`,
    );
  }
  const modules =
    spec.modulePath === null
      ? []
      : [options.moduleSource ?? spec.modulePath, RELEASE_MODULE_PATH];
  const base: DeployPlan = {
    action: "deploy.plan",
    dryRun: true,
    target: spec.id,
    status: spec.status,
    platform: spec.platform,
    label: spec.label,
    cluster: {
      name: request.clusterName,
      region: request.region,
      namespace: request.namespace,
    },
    release: {
      name: "dirgha",
      chart: "deploy/helm/dirgha",
      chartVersion: options.chartVersion ?? CHART_VERSION,
      imageDigest: request.imageDigest || null,
      imagePinned: Boolean(request.imageDigest),
      profile: request.profile,
      masterKey,
    },
    terraform:
      spec.modulePath === null
        ? null
        : { modules, stages: ["cluster", "release"], outDir: request.outDir },
    resources: [],
    steps: [],
    warnings,
    docs: spec.docPath,
  };

  if (spec.id === "aws") {
    base.resources = [
      `vpc: ${request.clusterName}-vpc (3 AZs, private node subnets, one NAT with single_nat_gateway)`,
      `eks: ${request.clusterName} (managed node group, public endpoint off by default)`,
      "addon: aws-ebs-csi-driver with its own IRSA role",
      `storageclass: ${request.clusterName}-gp3 (EBS gp3, encrypted, WaitForFirstConsumer)`,
      `namespace: ${request.namespace}`,
      "helm_release: dirgha (control plane + policy gate, deploy/helm/dirgha)",
    ];
    const awsDigestFlag = request.imageDigest ? ` --image-digest ${request.imageDigest}` : "";
    base.steps = [
      {
        step: "render the two Terraform stages",
        command: `dirgha deploy --target aws --cluster-name ${request.clusterName} --region ${request.region} --namespace ${request.namespace}${awsDigestFlag} --render --out ${request.outDir}`,
      },
      {
        step: "stage 1 — create the cluster (operator-owned; the CLI never applies)",
        command: `cd ${request.outDir}/cluster && terraform init -input=false && terraform plan -input=false && terraform apply`,
      },
      {
        step: "stage 2 — install the release once the cluster is up",
        command: `cd ${request.outDir}/release && terraform init -input=false && terraform plan -input=false && terraform apply`,
      },
      {
        step: "port-forward the control plane and confirm the health route",
        command: `kubectl -n ${request.namespace} port-forward svc/dirgha 4100:4100 && curl -fsS http://127.0.0.1:4100/api/health`,
      },
    ];
    base.warnings.push(
      `modules: ${modules.join(", ")} — terraform apply creates billable AWS resources and the CLI does not run it`,
    );
  } else if (spec.id === "gcp") {
    base.resources = [
      `vpc: ${request.clusterName}-vpc (node subnet, pods/services secondary ranges, Cloud Router + NAT)`,
      `gke: ${request.clusterName} (private nodes, workload identity, public endpoint off by default)`,
      "addon: gce_persistent_disk_csi_driver (pd.csi.storage.gke.io)",
      `secret: ${request.clusterName}-dirgha-master-key in Secret Manager (created when master_key is set)`,
      `storageclass: ${request.clusterName}-pd (Persistent Disk, WaitForFirstConsumer)`,
      `namespace: ${request.namespace}`,
      "helm_release: dirgha (control plane + policy gate, deploy/helm/dirgha)",
    ];
    const projectFlag = request.projectId ? ` --project-id ${request.projectId}` : "";
    const gcpDigestFlag = request.imageDigest ? ` --image-digest ${request.imageDigest}` : "";
    base.steps = [
      {
        step: "render the two Terraform stages",
        command: `dirgha deploy --target gcp --cluster-name ${request.clusterName} --region ${request.region} --namespace ${request.namespace}${projectFlag}${gcpDigestFlag} --render --out ${request.outDir}`,
      },
      {
        step: "stage 1 — create the cluster (operator-owned; the CLI never applies)",
        command: `cd ${request.outDir}/cluster && terraform init -input=false && terraform plan -input=false && terraform apply`,
      },
      {
        step: "stage 2 — install the release once the cluster is up",
        command: `cd ${request.outDir}/release && terraform init -input=false && terraform plan -input=false && terraform apply`,
      },
      {
        step: "port-forward the control plane and confirm the health route",
        command: `kubectl -n ${request.namespace} port-forward svc/dirgha 4100:4100 && curl -fsS http://127.0.0.1:4100/api/health`,
      },
    ];
    base.warnings.push(
      `modules: ${modules.join(", ")} — terraform apply creates billable Google Cloud resources and the CLI does not run it`,
    );
  } else if (spec.id === "azure") {
    base.resources = [
      `resource group: ${request.clusterName}-rg (created unless create_resource_group = false)`,
      `network: ${request.clusterName}-vnet with the AKS subnet (Azure CNI)`,
      `aks: ${request.clusterName} (private API server by default, OIDC issuer + workload identity, Key Vault secrets provider)`,
      `key vault: ${request.clusterName.replace(/-/g, "").slice(0, 20)}-kv holding ${request.clusterName}-dirgha-master-key`,
      `storageclass: ${request.clusterName}-azure-disk (Azure Managed Disk, WaitForFirstConsumer)`,
      `namespace: ${request.namespace}`,
      "helm_release: dirgha (control plane + policy gate, deploy/helm/dirgha)",
    ];
    const subscriptionFlag = request.subscriptionId ? ` --subscription-id ${request.subscriptionId}` : "";
    const azureDigestFlag = request.imageDigest ? ` --image-digest ${request.imageDigest}` : "";
    base.steps = [
      {
        step: "render the two Terraform stages",
        command: `dirgha deploy --target azure --cluster-name ${request.clusterName} --region ${request.region} --namespace ${request.namespace}${subscriptionFlag}${azureDigestFlag} --render --out ${request.outDir}`,
      },
      {
        step: "stage 1 — create the cluster (operator-owned; the CLI never applies)",
        command: `cd ${request.outDir}/cluster && terraform init -input=false && terraform plan -input=false && terraform apply`,
      },
      {
        step: "stage 2 — install the release once the cluster is up",
        command: `cd ${request.outDir}/release && terraform init -input=false && terraform plan -input=false && terraform apply`,
      },
      {
        step: "port-forward the control plane and confirm the health route",
        command: `kubectl -n ${request.namespace} port-forward svc/dirgha 4100:4100 && curl -fsS http://127.0.0.1:4100/api/health`,
      },
    ];
    base.warnings.push(
      `modules: ${modules.join(", ")} — terraform apply creates billable Azure resources and the CLI does not run it`,
    );
  } else if (spec.id === "cerebrium") {
    base.resources = [
      "cerebrium app: dirgha-gate (MCP-style gate endpoint, one app per tenant)",
      "cerebrium app: dirgha-worker-<gpu-class> (H100 / A100 / RTX class, scale to zero)",
      "receipts: per-invocation billed_ms + gpu class written to the Dirgha ledger",
    ];
    base.steps = [
      { step: "read the adapter design", command: `open ${spec.docPath}` },
      { step: "no action from the CLI yet", command: "dirgha deploy --target cerebrium is spec-only" },
    ];
    base.warnings.push(
      "spec-only: no Cerebrium API call is made and none is implemented; see docs/deploy/cerebrium-adapter.md",
    );
  }
  return base;
}

export interface RenderedFile {
  name: string;
  content: string;
  /** File mode; 0600 for files that carry the master key. */
  mode?: number;
}

/**
 * Terraform source for a module: a relative path from the render directory
 * (`--out`) when the CLI runs inside a repo checkout, otherwise the GitHub
 * source at `ref`.
 */
export function resolveModuleSource(
  cwd: string,
  modulePath: string,
  ref: string,
  outDir: string,
  localModuleExists: (path: string) => boolean,
): string {
  if (localModuleExists(modulePath)) {
    const rel = relative(resolve(outDir), resolve(cwd, modulePath)).split(sep).join("/");
    return rel.startsWith(".") ? rel : `./${rel}`;
  }
  return `git::https://github.com/Dirgha-AI/dirgha.git//${modulePath}?ref=${ref}`;
}

/** Convenience wrapper for the AWS cluster module path. */
export function resolveAwsModuleSource(
  cwd: string,
  ref: string,
  outDir: string,
  localModuleExists: (path: string) => boolean,
): string {
  return resolveModuleSource(
    cwd,
    DEPLOY_TARGETS.aws.modulePath ?? "",
    ref,
    outDir,
    localModuleExists,
  );
}

function hclString(value: string): string {
  return JSON.stringify(value).replace(/\$\{/g, "$$$${").replace(/%\{/g, "%%{");
}

export interface RenderRootOptions {
  clusterSource: string;
  releaseSource: string;
  /** Master key value read from --master-key-env, or null. Never logged. */
  masterKey?: string | null;
}

function awsClusterStageFiles(request: DeployRequest, options: RenderRootOptions): RenderedFile[] {
  const mainTf = `# Generated by dirgha deploy --target aws --render — stage 1 of 2.
# Creates the EKS cluster. Review before apply; dirgha does not run terraform.
#   cd cluster && terraform init -input=false && terraform plan -input=false && terraform apply
# Then apply the release stage in ../release.

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
}

provider "aws" {
  region = var.region
}

module "cluster" {
  source = ${hclString(options.clusterSource)}

  cluster_name = var.cluster_name
  region       = var.region
}

output "cluster_name" {
  value = module.cluster.cluster_name
}

output "cluster_endpoint" {
  value = module.cluster.cluster_endpoint
}

output "storage_provisioner" {
  value = module.cluster.storage_provisioner
}
`;
  const variablesTf = `variable "cluster_name" {
  type = string
}

variable "region" {
  type = string
}
`;
  const tfvars = `cluster_name = ${hclString(request.clusterName)}
region       = ${hclString(request.region)}
`;
  return [
    { name: "cluster/main.tf", content: mainTf },
    { name: "cluster/variables.tf", content: variablesTf },
    { name: "cluster/terraform.tfvars", content: tfvars },
  ];
}

function awsReleaseStageFiles(request: DeployRequest, options: RenderRootOptions): RenderedFile[] {
  const createNamespace = request.existingNamespace ? "false" : "true";
  const mainTf = `# Generated by dirgha deploy --target aws --render — stage 2 of 2.
# Installs deploy/helm/dirgha (control plane + policy gate) on the cluster
# stage 1 created. The kubernetes and helm providers read the cluster with
# data sources, so the cluster must exist before this stage is planned:
#   cd release && terraform init -input=false && terraform plan -input=false && terraform apply

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.31"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.15"
    }
  }
}

provider "aws" {
  region = var.region
}

data "aws_eks_cluster" "dirgha" {
  name = var.cluster_name
}

data "aws_eks_cluster_auth" "dirgha" {
  name = var.cluster_name
}

provider "kubernetes" {
  host                   = data.aws_eks_cluster.dirgha.endpoint
  cluster_ca_certificate = base64decode(data.aws_eks_cluster.dirgha.certificate_authority[0].data)
  token                  = data.aws_eks_cluster_auth.dirgha.token
}

provider "helm" {
  kubernetes {
    host                   = data.aws_eks_cluster.dirgha.endpoint
    cluster_ca_certificate = base64decode(data.aws_eks_cluster.dirgha.certificate_authority[0].data)
    token                  = data.aws_eks_cluster_auth.dirgha.token
  }
}

module "release" {
  source = ${hclString(options.releaseSource)}

  namespace                  = var.namespace
  create_namespace           = var.create_namespace
  storage_class_name         = "\${var.cluster_name}-gp3"
  storage_provisioner        = "ebs.csi.aws.com"
  image_digest               = var.image_digest
  profile                    = var.profile
  data_volume_size           = var.data_volume_size
  master_key                 = var.master_key
  existing_master_key_secret = var.existing_master_key_secret
}

output "dirgha" {
  value = {
    cluster   = var.cluster_name
    region    = var.region
    release   = module.release.release_name
    namespace = module.release.namespace
    storage   = module.release.storage_class
    chart     = module.release.chart_path
    image     = module.release.image_digest
    profile   = module.release.profile
  }
}

output "control_plane" {
  value = module.release.control_plane
}
`;
  const variablesTf = `variable "cluster_name" {
  type = string
}

variable "region" {
  type = string
}

variable "namespace" {
  type = string
}

variable "create_namespace" {
  type    = bool
  default = true
}

variable "image_digest" {
  type    = string
  default = ""
}

variable "profile" {
  type    = string
  default = "enterprise"
}

variable "data_volume_size" {
  type    = string
  default = "20Gi"
}

variable "master_key" {
  type      = string
  sensitive = true
  default   = null
}

variable "existing_master_key_secret" {
  type    = string
  default = ""
}
`;
  const tfvarsLines = [
    `cluster_name     = ${hclString(request.clusterName)}`,
    `region           = ${hclString(request.region)}`,
    `namespace        = ${hclString(request.namespace)}`,
    `create_namespace = ${createNamespace}`,
    `image_digest     = ${hclString(request.imageDigest)}`,
    `profile          = ${hclString(request.profile)}`,
    `data_volume_size = "20Gi"`,
    "",
    "# The release refuses to install without a master key and a pinned digest.",
    "# Set image_digest (scripts/cloud-smoke.sh prints it) before apply.",
  ];
  let mode: number | undefined;
  if (options.masterKey) {
    tfvarsLines.push(
      "# master_key was written from the environment; keep this file private (git-ignored).",
      `master_key                 = ${hclString(options.masterKey)}`,
      `existing_master_key_secret = ""`,
    );
    mode = 0o600;
  } else if (request.masterKeySecret) {
    tfvarsLines.push(
      `master_key                 = null`,
      `existing_master_key_secret = ${hclString(request.masterKeySecret)}`,
    );
  } else {
    tfvarsLines.push(
      `master_key                 = null`,
      `existing_master_key_secret = ""`,
      "# master_key = \"<64 hex chars from: openssl rand -hex 32>\"   # lands in Terraform state",
      "# or: existing_master_key_secret = \"dirgha-master-key\"     # must already exist in var.namespace",
    );
  }
  const tfvars = `${tfvarsLines.join("\n")}\n`;
  const files: RenderedFile[] = [
    { name: "release/main.tf", content: mainTf },
    { name: "release/variables.tf", content: variablesTf },
    { name: "release/terraform.tfvars", content: tfvars },
  ];
  return mode === undefined
    ? files
    : files.map((f) => (f.name === "release/terraform.tfvars" ? { ...f, mode } : f));
}

/**
 * Files for the generated two-stage Terraform root, relative to the `--out`
 * directory: `cluster/` (stage 1) and `release/` (stage 2), plus a README.
 */
export function renderAwsTerraformRoot(
  request: DeployRequest,
  options: RenderRootOptions,
): RenderedFile[] {
  const readme = `# Dirgha on EKS — rendered by \`dirgha deploy --target aws --render\`

Two stages, applied in order. \`dirgha\` never runs terraform for you.

1. **Cluster** — VPC, EKS, EBS CSI driver:
   \`\`\`
   cd cluster
   terraform init -input=false
   terraform plan -input=false
   terraform apply
   \`\`\`
2. **Release** — \`deploy/helm/dirgha\` (control plane + policy gate) in namespace \`${request.namespace}\`:
   \`\`\`
   cd ../release
   terraform init -input=false
   terraform plan -input=false
   terraform apply
   \`\`\`

The release refuses to install without a pinned \`image_digest\` and a master
key (\`master_key\` or \`existing_master_key_secret\` in
\`release/terraform.tfvars\`).
`;
  return [
    ...awsClusterStageFiles(request, options),
    ...awsReleaseStageFiles(request, options),
    { name: "README.md", content: readme },
  ];
}

function gcpClusterStageFiles(request: DeployRequest, options: RenderRootOptions): RenderedFile[] {
  const mainTf = `# Generated by dirgha deploy --target gcp --render — stage 1 of 2.
# Creates the VPC, GKE cluster and Secret Manager master key. Review before
# apply; dirgha does not run terraform.
#   cd cluster && terraform init -input=false && terraform plan -input=false && terraform apply
# Then apply the release stage in ../release.

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project = var.project_id != "" ? var.project_id : null
  region  = var.region
}

module "cluster" {
  source = ${hclString(options.clusterSource)}

  cluster_name             = var.cluster_name
  region                   = var.region
  project_id               = var.project_id
  master_key               = var.master_key
  create_master_key_secret = var.create_master_key_secret
}

output "cluster_name" {
  value = module.cluster.cluster_name
}

output "cluster_endpoint" {
  value = module.cluster.cluster_endpoint
}

output "master_key_secret_name" {
  value = module.cluster.master_key_secret_name
}

output "storage_provisioner" {
  value = module.cluster.storage_provisioner
}
`;
  const variablesTf = `variable "cluster_name" {
  type = string
}

variable "region" {
  type = string
}

variable "project_id" {
  type    = string
  default = ""
}

variable "create_master_key_secret" {
  type    = bool
  default = true
}

variable "master_key" {
  type      = string
  sensitive = true
  default   = null
}
`;
  const tfvarsLines = [
    `cluster_name             = ${hclString(request.clusterName)}`,
    `region                   = ${hclString(request.region)}`,
    `project_id               = ${hclString(request.projectId)}`,
    `create_master_key_secret = ${request.masterKeySecret ? "false" : "true"}`,
  ];
  let mode: number | undefined;
  if (options.masterKey) {
    tfvarsLines.push(
      "",
      "# master_key was written from the environment; keep this file private (git-ignored).",
      `master_key = ${hclString(options.masterKey)}`,
    );
    mode = 0o600;
  } else if (request.masterKeySecret) {
    tfvarsLines.push(
      "master_key = null",
      "",
      `# The master key Secret already exists in namespace ${request.namespace};`,
      "# this stage creates no Secret Manager secret.",
    );
  } else {
    tfvarsLines.push(
      "master_key = null",
      "",
      "# The release refuses to install without a master key. Either set master_key",
      "# here (64 hex chars from: openssl rand -hex 32; stored in Secret Manager), or",
      "# create the Secret Manager secret out of band and set create_master_key_secret = false.",
    );
  }
  const files: RenderedFile[] = [
    { name: "cluster/main.tf", content: mainTf },
    { name: "cluster/variables.tf", content: variablesTf },
    { name: "cluster/terraform.tfvars", content: `${tfvarsLines.join("\n")}\n` },
  ];
  return mode === undefined
    ? files
    : files.map((f) => (f.name === "cluster/terraform.tfvars" ? { ...f, mode } : f));
}

function gcpReleaseStageFiles(request: DeployRequest, options: RenderRootOptions): RenderedFile[] {
  const createNamespace = request.existingNamespace ? "false" : "true";
  const mainTf = `# Generated by dirgha deploy --target gcp --render — stage 2 of 2.
# Installs deploy/helm/dirgha (control plane + policy gate) on the GKE cluster
# stage 1 created, reading the master key from Secret Manager. The kubernetes
# and helm providers read the cluster with data sources, so the cluster must
# exist before this stage is planned:
#   cd release && terraform init -input=false && terraform plan -input=false && terraform apply

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.31"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.15"
    }
  }
}

provider "google" {
  project = var.project_id != "" ? var.project_id : null
  region  = var.region
}

data "google_project" "current" {}

data "google_container_cluster" "dirgha" {
  project  = local.project_id
  name     = var.cluster_name
  location = var.region
}

data "google_client_config" "current" {}

locals {
  project_id             = var.project_id != "" ? var.project_id : data.google_project.current.project_id
  master_key_secret_name = var.master_key_secret_name != "" ? var.master_key_secret_name : "\${var.cluster_name}-dirgha-master-key"
  read_cloud_secret      = var.master_key == null && var.existing_master_key_secret == ""
}

data "google_secret_manager_secret_version" "master_key" {
  count   = local.read_cloud_secret ? 1 : 0
  project = local.project_id
  secret  = local.master_key_secret_name
}

provider "kubernetes" {
  host                   = "https://\${data.google_container_cluster.dirgha.endpoint}"
  cluster_ca_certificate = base64decode(data.google_container_cluster.dirgha.master_auth[0].cluster_ca_certificate)
  token                  = data.google_client_config.current.access_token
}

provider "helm" {
  kubernetes {
    host                   = "https://\${data.google_container_cluster.dirgha.endpoint}"
    cluster_ca_certificate = base64decode(data.google_container_cluster.dirgha.master_auth[0].cluster_ca_certificate)
    token                  = data.google_client_config.current.access_token
  }
}

module "release" {
  source = ${hclString(options.releaseSource)}

  namespace           = var.namespace
  create_namespace    = var.create_namespace
  storage_class_name  = "\${var.cluster_name}-pd"
  storage_provisioner = "pd.csi.storage.gke.io"
  storage_parameters = {
    type   = "pd-balanced"
    fsType = "ext4"
  }
  image_digest               = var.image_digest
  profile                    = var.profile
  data_volume_size           = var.data_volume_size
  master_key                 = var.master_key != null ? var.master_key : (local.read_cloud_secret ? data.google_secret_manager_secret_version.master_key[0].secret_data : null)
  existing_master_key_secret = var.existing_master_key_secret
}

output "dirgha" {
  value = {
    cluster   = var.cluster_name
    region    = var.region
    project   = local.project_id
    release   = module.release.release_name
    namespace = module.release.namespace
    storage   = module.release.storage_class
    chart     = module.release.chart_path
    image     = module.release.image_digest
    profile   = module.release.profile
  }
}

output "control_plane" {
  value = module.release.control_plane
}
`;
  const variablesTf = `variable "cluster_name" {
  type = string
}

variable "region" {
  type = string
}

variable "project_id" {
  type    = string
  default = ""
}

variable "namespace" {
  type = string
}

variable "create_namespace" {
  type    = bool
  default = true
}

variable "image_digest" {
  type    = string
  default = ""
}

variable "profile" {
  type    = string
  default = "enterprise"
}

variable "data_volume_size" {
  type    = string
  default = "20Gi"
}

variable "master_key" {
  type      = string
  sensitive = true
  default   = null
}

variable "existing_master_key_secret" {
  type    = string
  default = ""
}

variable "master_key_secret_name" {
  type    = string
  default = ""
}
`;
  const tfvarsLines = [
    `cluster_name           = ${hclString(request.clusterName)}`,
    `region                 = ${hclString(request.region)}`,
    `project_id             = ${hclString(request.projectId)}`,
    `namespace              = ${hclString(request.namespace)}`,
    `create_namespace       = ${createNamespace}`,
    `image_digest           = ${hclString(request.imageDigest)}`,
    `profile                = ${hclString(request.profile)}`,
    'data_volume_size       = "20Gi"',
    'master_key_secret_name = ""',
    "",
    "# The release refuses to install without a master key and a pinned digest.",
    "# Set image_digest (scripts/cloud-smoke.sh prints it) before apply.",
  ];
  if (request.masterKeySecret) {
    tfvarsLines.push(
      "master_key                 = null",
      `existing_master_key_secret = ${hclString(request.masterKeySecret)}`,
    );
  } else {
    tfvarsLines.push(
      "master_key                 = null",
      'existing_master_key_secret = ""',
      "# master_key is read from Secret Manager: <cluster_name>-dirgha-master-key,",
      "# created by the cluster stage from cluster/terraform.tfvars (or out of band).",
    );
  }
  return [
    { name: "release/main.tf", content: mainTf },
    { name: "release/variables.tf", content: variablesTf },
    { name: "release/terraform.tfvars", content: `${tfvarsLines.join("\n")}\n` },
  ];
}

/**
 * Files for the generated GCP Terraform root, relative to the `--out`
 * directory: `cluster/` (stage 1) and `release/` (stage 2), plus a README.
 */
export function renderGcpTerraformRoot(
  request: DeployRequest,
  options: RenderRootOptions,
): RenderedFile[] {
  const readme = `# Dirgha on GKE — rendered by \`dirgha deploy --target gcp --render\`

Two stages, applied in order. \`dirgha\` never runs terraform for you.

1. **Cluster** — VPC, GKE, PD CSI driver, Secret Manager master key:
   \`\`\`
   cd cluster
   terraform init -input=false
   terraform plan -input=false
   terraform apply
   \`\`\`
2. **Release** — \`deploy/helm/dirgha\` (control plane + policy gate) in namespace \`${request.namespace}\`:
   \`\`\`
   cd ../release
   terraform init -input=false
   terraform plan -input=false
   terraform apply
   \`\`\`

The cluster stage stores the master key in Secret Manager; the release stage
reads it back and refuses to install without a pinned \`image_digest\`.
`;
  return [
    ...gcpClusterStageFiles(request, options),
    ...gcpReleaseStageFiles(request, options),
    { name: "README.md", content: readme },
  ];
}

function azureClusterStageFiles(request: DeployRequest, options: RenderRootOptions): RenderedFile[] {
  const mainTf = `# Generated by dirgha deploy --target azure --render — stage 1 of 2.
# Creates the resource group, VNet, AKS cluster and Key Vault master key.
# Review before apply; dirgha does not run terraform.
#   cd cluster && terraform init -input=false && terraform plan -input=false && terraform apply
# Then apply the release stage in ../release.

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

provider "azurerm" {
  features {}

  subscription_id = var.subscription_id != "" ? var.subscription_id : null
}

module "cluster" {
  source = ${hclString(options.clusterSource)}

  cluster_name             = var.cluster_name
  location                 = var.region
  master_key               = var.master_key
  create_master_key_secret = var.create_master_key_secret
}

output "cluster_name" {
  value = module.cluster.cluster_name
}

output "cluster_endpoint" {
  value = module.cluster.cluster_endpoint
}

output "resource_group_name" {
  value = module.cluster.resource_group_name
}

output "key_vault_name" {
  value = module.cluster.key_vault_name
}

output "master_key_secret_name" {
  value = module.cluster.master_key_secret_name
}

output "storage_provisioner" {
  value = module.cluster.storage_provisioner
}
`;
  const variablesTf = `variable "cluster_name" {
  type = string
}

variable "region" {
  type = string
}

variable "subscription_id" {
  type    = string
  default = ""
}

variable "create_master_key_secret" {
  type    = bool
  default = true
}

variable "master_key" {
  type      = string
  sensitive = true
  default   = null
}
`;
  const tfvarsLines = [
    `cluster_name             = ${hclString(request.clusterName)}`,
    `region                   = ${hclString(request.region)}`,
    `subscription_id          = ${hclString(request.subscriptionId)}`,
    `create_master_key_secret = ${request.masterKeySecret ? "false" : "true"}`,
  ];
  let mode: number | undefined;
  if (options.masterKey) {
    tfvarsLines.push(
      "",
      "# master_key was written from the environment; keep this file private (git-ignored).",
      `master_key = ${hclString(options.masterKey)}`,
    );
    mode = 0o600;
  } else if (request.masterKeySecret) {
    tfvarsLines.push(
      "master_key = null",
      "",
      `# The master key Secret already exists in namespace ${request.namespace};`,
      "# this stage creates no Key Vault secret.",
    );
  } else {
    tfvarsLines.push(
      "master_key = null",
      "",
      "# The release refuses to install without a master key. Either set master_key",
      "# here (64 hex chars from: openssl rand -hex 32; stored in Key Vault), or create",
      "# the Key Vault secret out of band and set create_master_key_secret = false.",
    );
  }
  const files: RenderedFile[] = [
    { name: "cluster/main.tf", content: mainTf },
    { name: "cluster/variables.tf", content: variablesTf },
    { name: "cluster/terraform.tfvars", content: `${tfvarsLines.join("\n")}\n` },
  ];
  return mode === undefined
    ? files
    : files.map((f) => (f.name === "cluster/terraform.tfvars" ? { ...f, mode } : f));
}

function azureReleaseStageFiles(request: DeployRequest, options: RenderRootOptions): RenderedFile[] {
  const createNamespace = request.existingNamespace ? "false" : "true";
  const mainTf = `# Generated by dirgha deploy --target azure --render — stage 2 of 2.
# Installs deploy/helm/dirgha (control plane + policy gate) on the AKS cluster
# stage 1 created, reading the master key from Key Vault. The kubernetes and
# helm providers read the cluster with data sources, so the cluster must exist
# before this stage is planned:
#   cd release && terraform init -input=false && terraform plan -input=false && terraform apply

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.31"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.15"
    }
  }
}

provider "azurerm" {
  features {}

  subscription_id = var.subscription_id != "" ? var.subscription_id : null
}

data "azurerm_client_config" "current" {}

data "azurerm_kubernetes_cluster" "dirgha" {
  name                = var.cluster_name
  resource_group_name = local.resource_group_name
}

data "azurerm_key_vault" "dirgha" {
  name                = local.key_vault_name
  resource_group_name = local.resource_group_name
}

locals {
  subscription_id        = var.subscription_id != "" ? var.subscription_id : data.azurerm_client_config.current.subscription_id
  resource_group_name    = var.resource_group_name != "" ? var.resource_group_name : "\${var.cluster_name}-rg"
  key_vault_name         = var.key_vault_name != "" ? var.key_vault_name : "\${substr(replace(var.cluster_name, "-", ""), 0, 20)}-kv"
  master_key_secret_name = var.master_key_secret_name != "" ? var.master_key_secret_name : "\${var.cluster_name}-dirgha-master-key"
  read_cloud_secret      = var.master_key == null && var.existing_master_key_secret == ""
}

data "azurerm_key_vault_secret" "master_key" {
  count        = local.read_cloud_secret ? 1 : 0
  name         = local.master_key_secret_name
  key_vault_id = data.azurerm_key_vault.dirgha.id
}

provider "kubernetes" {
  host                   = data.azurerm_kubernetes_cluster.dirgha.kube_config[0].host
  client_certificate     = base64decode(data.azurerm_kubernetes_cluster.dirgha.kube_config[0].client_certificate)
  client_key             = base64decode(data.azurerm_kubernetes_cluster.dirgha.kube_config[0].client_key)
  cluster_ca_certificate = base64decode(data.azurerm_kubernetes_cluster.dirgha.kube_config[0].cluster_ca_certificate)
}

provider "helm" {
  kubernetes {
    host                   = data.azurerm_kubernetes_cluster.dirgha.kube_config[0].host
    client_certificate     = base64decode(data.azurerm_kubernetes_cluster.dirgha.kube_config[0].client_certificate)
    client_key             = base64decode(data.azurerm_kubernetes_cluster.dirgha.kube_config[0].client_key)
    cluster_ca_certificate = base64decode(data.azurerm_kubernetes_cluster.dirgha.kube_config[0].cluster_ca_certificate)
  }
}

module "release" {
  source = ${hclString(options.releaseSource)}

  namespace           = var.namespace
  create_namespace    = var.create_namespace
  storage_class_name  = "\${var.cluster_name}-azure-disk"
  storage_provisioner = "disk.csi.azure.com"
  storage_parameters = {
    skuName = "StandardSSD_LRS"
    fsType  = "ext4"
  }
  image_digest               = var.image_digest
  profile                    = var.profile
  data_volume_size           = var.data_volume_size
  master_key                 = var.master_key != null ? var.master_key : (local.read_cloud_secret ? data.azurerm_key_vault_secret.master_key[0].value : null)
  existing_master_key_secret = var.existing_master_key_secret
}

output "dirgha" {
  value = {
    cluster        = var.cluster_name
    region         = var.region
    subscription   = local.subscription_id
    resource_group = local.resource_group_name
    release        = module.release.release_name
    namespace      = module.release.namespace
    storage        = module.release.storage_class
    chart          = module.release.chart_path
    image          = module.release.image_digest
    profile        = module.release.profile
  }
}

output "control_plane" {
  value = module.release.control_plane
}
`;
  const variablesTf = `variable "cluster_name" {
  type = string
}

variable "region" {
  type = string
}

variable "subscription_id" {
  type    = string
  default = ""
}

variable "resource_group_name" {
  type    = string
  default = ""
}

variable "key_vault_name" {
  type    = string
  default = ""
}

variable "namespace" {
  type = string
}

variable "create_namespace" {
  type    = bool
  default = true
}

variable "image_digest" {
  type    = string
  default = ""
}

variable "profile" {
  type    = string
  default = "enterprise"
}

variable "data_volume_size" {
  type    = string
  default = "20Gi"
}

variable "master_key" {
  type      = string
  sensitive = true
  default   = null
}

variable "existing_master_key_secret" {
  type    = string
  default = ""
}

variable "master_key_secret_name" {
  type    = string
  default = ""
}
`;
  const tfvarsLines = [
    `cluster_name           = ${hclString(request.clusterName)}`,
    `region                 = ${hclString(request.region)}`,
    `subscription_id        = ${hclString(request.subscriptionId)}`,
    'resource_group_name    = ""',
    'key_vault_name         = ""',
    `namespace              = ${hclString(request.namespace)}`,
    `create_namespace       = ${createNamespace}`,
    `image_digest           = ${hclString(request.imageDigest)}`,
    `profile                = ${hclString(request.profile)}`,
    'data_volume_size       = "20Gi"',
    'master_key_secret_name = ""',
    "",
    "# The release refuses to install without a master key and a pinned digest.",
    "# Set image_digest (scripts/cloud-smoke.sh prints it) before apply.",
  ];
  if (request.masterKeySecret) {
    tfvarsLines.push(
      "master_key                 = null",
      `existing_master_key_secret = ${hclString(request.masterKeySecret)}`,
    );
  } else {
    tfvarsLines.push(
      "master_key                 = null",
      'existing_master_key_secret = ""',
      "# master_key is read from Key Vault: <cluster_name>-dirgha-master-key,",
      "# created by the cluster stage from cluster/terraform.tfvars (or out of band).",
    );
  }
  return [
    { name: "release/main.tf", content: mainTf },
    { name: "release/variables.tf", content: variablesTf },
    { name: "release/terraform.tfvars", content: `${tfvarsLines.join("\n")}\n` },
  ];
}

/**
 * Files for the generated Azure Terraform root, relative to the `--out`
 * directory: `cluster/` (stage 1) and `release/` (stage 2), plus a README.
 */
export function renderAzureTerraformRoot(
  request: DeployRequest,
  options: RenderRootOptions,
): RenderedFile[] {
  const readme = `# Dirgha on AKS — rendered by \`dirgha deploy --target azure --render\`

Two stages, applied in order. \`dirgha\` never runs terraform for you.

1. **Cluster** — resource group, VNet, AKS, Key Vault master key:
   \`\`\`
   cd cluster
   terraform init -input=false
   terraform plan -input=false
   terraform apply
   \`\`\`
2. **Release** — \`deploy/helm/dirgha\` (control plane + policy gate) in namespace \`${request.namespace}\`:
   \`\`\`
   cd ../release
   terraform init -input=false
   terraform plan -input=false
   terraform apply
   \`\`\`

The cluster stage stores the master key in Key Vault; the release stage reads
it back and refuses to install without a pinned \`image_digest\`.
`;
  return [
    ...azureClusterStageFiles(request, options),
    ...azureReleaseStageFiles(request, options),
    { name: "README.md", content: readme },
  ];
}

/** Render the two-stage Terraform root for a target that ships a module. */
export function renderTerraformRoot(
  request: DeployRequest,
  options: RenderRootOptions,
): RenderedFile[] {
  if (request.target === "aws") return renderAwsTerraformRoot(request, options);
  if (request.target === "gcp") return renderGcpTerraformRoot(request, options);
  if (request.target === "azure") return renderAzureTerraformRoot(request, options);
  throw new Error(`--target ${request.target} has no Terraform module to render`);
}
