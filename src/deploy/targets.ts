/**
 * `dirgha deploy` target registry and plan builder.
 *
 * One CLI surface for the four deployment targets. The CLI never creates
 * cloud resources: it validates a request, prints a plan, and (for `aws`)
 * renders a Terraform root that wraps `deploy/terraform/aws-eks`. Applying
 * stays with the operator's own `terraform apply`.
 */

import { relative, resolve, sep } from "node:path";

export type DeployTargetId = "aws" | "gcp" | "azure" | "cerebrium";

export type DeployTargetStatus = "module" | "roadmap" | "spec";

export interface DeployTargetSpec {
  id: DeployTargetId;
  label: string;
  /** `module` ships a Terraform module here; `roadmap` is a named placeholder; `spec` has a written adapter design only. */
  status: DeployTargetStatus;
  platform: string;
  /** Repo-relative Terraform module, or null when no module exists yet. */
  modulePath: string | null;
  /** Repo-relative design document. */
  docPath: string;
  defaultRegion: string;
  summary: string;
}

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
    status: "roadmap",
    platform: "gcp",
    modulePath: null,
    docPath: "docs/deploy/multi-cloud.md",
    defaultRegion: "us-central1",
    summary: "GKE + Filestore/Persistent Disk + the same Helm release. Module not written yet.",
  },
  azure: {
    id: "azure",
    label: "Azure Kubernetes Service",
    status: "roadmap",
    platform: "azure",
    modulePath: null,
    docPath: "docs/deploy/multi-cloud.md",
    defaultRegion: "eastus",
    summary: "AKS + Azure Files/Managed Disk + the same Helm release. Module not written yet.",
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
  /** Git ref used when the Terraform module is sourced from GitHub. */
  ref: string;
}

export interface DeployRequestInput {
  target?: string;
  clusterName?: string;
  region?: string;
  namespace?: string;
  imageDigest?: string;
  outDir?: string;
  ref?: string;
  cwd: string;
}

export type DeployRequestResult =
  | { ok: true; request: DeployRequest }
  | { ok: false; code: number; error: string };

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const CLUSTER_NAME_RE = /^[a-z][a-z0-9-]{1,31}[a-z0-9]$/;
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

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
  };
  terraform: { module: string | null; outDir: string } | null;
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
export const CHART_VERSION = "0.1.0";

export function buildDeployPlan(
  request: DeployRequest,
  options: BuildDeployPlanOptions = {},
): DeployPlan {
  const spec = DEPLOY_TARGETS[request.target];
  const warnings: string[] = [];
  if (!request.imageDigest) {
    warnings.push(
      "no --image-digest: the release would run the chart's default tag (2.1.4), not a pinned digest; check it with `scripts/cloud-smoke.sh` and re-render before apply",
    );
  }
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
    },
    terraform:
      spec.modulePath === null
        ? null
        : {
            module: options.moduleSource ?? spec.modulePath,
            outDir: request.outDir,
          },
    resources: [],
    steps: [],
    warnings,
    docs: spec.docPath,
  };

  if (spec.id === "aws") {
    base.resources = [
      "vpc: <cluster>-vpc (3 AZs, private node subnets, single NAT when one_nat_gateway)",
      "eks: <cluster> (managed node group, IMDSv2 required, public endpoint off by default)",
      "addon: aws-ebs-csi-driver with its own IRSA role",
      "storageclass: dirgha-gp3 (EBS gp3, encrypted, WaitForFirstConsumer)",
      "namespace: <namespace>",
      "helm_release: dirgha (control plane + policy gate, deploy/helm/dirgha)",
    ];
    const source = base.terraform?.module ?? spec.modulePath ?? "";
    base.steps = [
      {
        step: "render the Terraform root",
        command: `dirgha deploy --target aws --cluster-name ${request.clusterName} --region ${request.region} --namespace ${request.namespace} --render --out ${request.outDir}`,
      },
      {
        step: "review and apply (operator-owned; the CLI never applies)",
        command: `cd ${request.outDir} && terraform init -input=false && terraform plan -input=false && terraform apply`,
      },
      {
        step: "port-forward the control plane and confirm the health route",
        command: `kubectl -n ${request.namespace} port-forward svc/dirgha 4100:4100 && curl -fsS http://127.0.0.1:4100/api/health`,
      },
    ];
    base.warnings.push(
      `module source: ${source} — terraform apply creates billable AWS resources and the CLI does not run it`,
    );
    base.warnings.push(
      "master key: set master_key or existing_master_key_secret in terraform.tfvars before apply — the module refuses to install the release without one",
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
  } else {
    base.resources = ["(module not written yet)"];
    base.steps = [
      {
        step: "use the same Helm release on any Kubernetes cluster",
        command: `helm install dirgha deploy/helm/dirgha --namespace ${request.namespace} --create-namespace`,
      },
      { step: "read the shared deployment contract", command: `open ${spec.docPath}` },
    ];
    base.warnings.push(
      `--target ${spec.id} is a roadmap target: the ${spec.label} Terraform module is not in the repository yet`,
    );
  }
  return base;
}

export interface RenderedFile {
  name: string;
  content: string;
}

/**
 * Terraform source for the aws module. A repo checkout uses a local relative
 * path from the render directory (`--out`) to the module; otherwise the
 * module comes from GitHub at `ref`.
 */
export function resolveAwsModuleSource(
  cwd: string,
  ref: string,
  outDir: string,
  localModuleExists: (path: string) => boolean,
): string {
  const modulePath = DEPLOY_TARGETS.aws.modulePath ?? "";
  if (localModuleExists(modulePath)) {
    const rel = relative(resolve(outDir), resolve(cwd, modulePath)).split(sep).join("/");
    return rel.startsWith(".") ? rel : `./${rel}`;
  }
  return `git::https://github.com/Dirgha-AI/dirgha.git//${modulePath}?ref=${ref}`;
}

function hclString(value: string): string {
  return JSON.stringify(value);
}

/** Files for the generated Terraform root, relative to the `--out` directory. */
export function renderAwsTerraformRoot(request: DeployRequest, moduleSource: string): RenderedFile[] {
  const moduleBlock = `  source = ${hclString(moduleSource)}`;
  const mainTf = `# Generated by dirgha deploy --target aws --render.
# Review before apply. dirgha does not run terraform.
terraform {
  required_version = ">= 1.6.0"
}

module "dirgha" {
${moduleBlock}

  cluster_name               = var.cluster_name
  region                     = var.region
  namespace                  = var.namespace
  image_digest               = var.image_digest
  master_key                 = var.master_key
  existing_master_key_secret = var.existing_master_key_secret
}

output "dirgha_plan" {
  value = module.dirgha.plan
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

variable "image_digest" {
  type    = string
  default = ""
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
  const tfvars = `cluster_name = ${hclString(request.clusterName)}
region       = ${hclString(request.region)}
namespace    = ${hclString(request.namespace)}
image_digest = ${hclString(request.imageDigest)}

# The module refuses to install the release without a master key. Set one:
#   master_key = "<64 hex chars from: openssl rand -hex 32>"   # written to Terraform state
# or point at a Secret that already exists in var.namespace:
#   existing_master_key_secret = "dirgha-master-key"
master_key                 = null
existing_master_key_secret = ""
`;
  return [
    { name: "main.tf", content: mainTf },
    { name: "variables.tf", content: variablesTf },
    { name: "terraform.tfvars", content: tfvars },
  ];
}
