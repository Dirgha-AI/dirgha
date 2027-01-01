# Multi-cloud deploy: `dirgha deploy --target`

<!-- evidence: src/cli/subcommands/__tests__/deploy.test.ts -->

**Status:** `aws` (EKS), `gcp` (GKE) and `azure` (AKS) ship Terraform modules
+ the shared Helm release; `cerebrium` is a written adapter design. The CLI is
a planner: it renders and validates, it never creates cloud resources.

## 1. One command, four targets

```bash
dirgha deploy --target aws --render                  # Terraform root for EKS
dirgha deploy --target gcp --project-id my-project --render   # Terraform root for GKE
dirgha deploy --target azure --subscription-id <guid> --render # Terraform root for AKS
MASTER_KEY=$(openssl rand -hex 32) dirgha deploy --target aws \
  --image-digest sha256:<digest> --master-key-env MASTER_KEY --terraform-plan
dirgha deploy --target cerebrium                     # plan only (adapter spec)
dirgha deploy --list-targets --json
```

| Flag | Default | Meaning |
|---|---|---|
| `--target <t>` | required | `aws`, `gcp`, `azure`, `cerebrium` |
| `--cluster-name <n>` | `dirgha` | cluster and release prefix (lowercase, 3–33 chars) |
| `--region <r>` | per target | `us-east-1`, `us-central1`, `eastus`, `global` |
| `--namespace <ns>` | `dirgha` | Kubernetes namespace |
| `--project-id <id>` | none | GCP project id (`gcp` only; empty uses the provider's default project) |
| `--subscription-id <id>` | none | Azure subscription GUID (`azure` only; empty uses the provider's default subscription) |
| `--image-digest <d>` | none | `sha256:<64 hex>` pin; printed by `scripts/cloud-smoke.sh`; required for `--terraform-plan` |
| `--master-key-env <VAR>` | none | name of an env var holding `DIRGHA_MASTER_KEY`; written to `terraform.tfvars` with mode 0600 and never echoed |
| `--master-key-secret <s>` | none | name of a pre-existing master-key Secret in `--namespace`; skips Secret creation and renders `create_namespace = false` |
| `--existing-namespace` | off | the namespace already exists; render `create_namespace = false` |
| `--profile <p>` | `enterprise` | `enterprise` enables the fail-closed org policy lock; `default` leaves it off |
| `--out <dir>` | `dirgha-deploy/<target>` | where `--render` writes the Terraform root |
| `--ref <git-ref>` | `main` | git ref used when the module is fetched from GitHub |
| `--render` | off | write `main.tf`, `variables.tf`, `terraform.tfvars` for `aws`, `gcp` and `azure`; refuses to overwrite existing files |
| `--force` | off | allow `--render` to overwrite files in `--out` |
| `--terraform-plan` | off | render, then run `terraform init` + `terraform plan` in the `cluster/` stage (the `release/` stage reads the cluster, so it is planned after the operator applies stage 1) |
| `--list-targets` | off | print the target table |
| `--json` | off | one `{ok,data}` / `{ok,error}` envelope |

Exit codes: `0` planned or rendered; `2` usage error, unknown target, an
existing file in `--out` without `--force`, or an action the target does not
support (for example `--render --target cerebrium`); a non-zero `terraform` exit
is passed through unchanged.

With `--json` the CLI prints exactly one `{ok,data}` / `{ok,error}` line on
stdout. `--terraform-plan` forwards terraform's own output to stderr in that
mode so the envelope stays clean.

The render writes **two stages**, applied in order:

| Stage | Directory | Module | Why a separate stage |
|---|---|---|---|
| 1 | `cluster/` | `deploy/terraform/aws-eks`, `gcp-gke` or `azure-aks` | VPC + cluster + CSI driver (and the master key in Secret Manager on GCP / Key Vault on Azure) — no cluster exists yet |
| 2 | `release/` | `deploy/terraform/dirgha-release` | the Helm release; its `kubernetes`/`helm` providers read the applied cluster with data sources (`aws_eks_cluster` + `aws_eks_cluster_auth` on AWS, `google_container_cluster` + `google_client_config` on GCP, `azurerm_kubernetes_cluster` on Azure), which only resolve once stage 1 has been applied |

Two stages are required because the `kubernetes` and `helm` providers reject
provider configurations that are unknown at plan time; a single root whose
providers point at the cluster module's outputs cannot be planned. Each
module source is a relative path from its stage directory
(`../../deploy/terraform/aws-eks` from the default `dirgha-deploy/aws/cluster`)
when the CLI runs inside a checkout, and
`git::https://github.com/Dirgha-AI/dirgha.git//<module>?ref=<ref>` otherwise.
`--ref` accepts letters, digits, `.`, `_`, `/` and `-` only.

The release refuses to install without a master key and a pinned image digest
(plan-time preconditions). `--render` leaves `master_key = null` and warns
when either is missing; set them in `release/terraform.tfvars`, or pass
`--master-key-env` / `--master-key-secret` and `--image-digest` so the render
already carries them. A `--master-key-env` value is written with mode 0600
(also when `--force` rewrites an existing file) and is never echoed: to
`release/terraform.tfvars` on AWS, and to `cluster/terraform.tfvars` on GCP
and Azure where the cluster stage stores it in Secret Manager / Key Vault and
the release stage reads it back. `--master-key-secret` and `--existing-namespace` render
`create_namespace = false`, because the Secret must already live in an
existing namespace.

### What the CLI will not do

- It does not run `terraform apply`. Passing `--apply` is refused with exit 2:
  the rendered Terraform is the operator's to review and apply.
- It makes no network call by itself. `--terraform-plan` runs the operator's
  own `terraform`/`tofu` binary, which downloads providers and reads cloud
  credentials exactly as a manual run would.
- It has no Cerebrium API client. `--target cerebrium` prints the plan and
  points at the adapter design.

## 2. The shared body: one Helm chart

Every Kubernetes target installs `deploy/helm/dirgha` — one release carrying
the control plane and the Lokahi policy gate in the same pod:

- the control plane image (`ghcr.io/dirgha/control-plane`), pinned by digest;
  `.github/workflows/container-publish.yml` publishes it on a `v*` tag with
  tags derived from the release version vector, a keyless cosign signature, a
  CycloneDX SBOM attestation and SLSA build provenance (see
  [`deploy/README.md`](../../deploy/README.md#published-image-signature-and-sbom));
- the gate's fail-closed organization policy lock (`orgPolicyLock.enabled`,
  mounted read-only at `/etc/dirgha/policy.json`, `DIRGHA_ORG_POLICY`);
- the probes on `/api/health`, NetworkPolicy, non-root security context and
  the `/data` PersistentVolumeClaim.

Two modules carry that:

- **cluster module** (`deploy/terraform/aws-eks`, `gcp-gke` or `azure-aks`):
  the cluster, the CSI driver / storage integration and a `storage_provisioner`
  string (plus the master-key source on GCP and Azure);
- **release module** (`deploy/terraform/dirgha-release`): the namespace, the
  `/data` StorageClass, the master-key Secret and the Helm release. It
  declares no provider blocks — the root configures `kubernetes` and `helm`
  from the cluster module's outputs — so every cloud target reuses it with
  only a different provisioner and parameters.

```yaml
# the values a cloud module overrides; everything else is the chart default
replicaCount: 1
image:
  repository: ghcr.io/dirgha/control-plane
  digest: sha256:<digest>
persistence:
  enabled: true
  size: 20Gi
  storageClass: <cloud-specific>
secrets:
  masterKey:
    secretName: dirgha-master-key
    key: master-key
orgPolicyLock:
  enabled: true            # profile = enterprise
  policy: { locked: true, profile: enterprise, lokahi: { mode: enforce, failClosed: true } }
networkPolicy: { enabled: true }
```

## 3. AWS — `aws-eks` + `dirgha-release` (shipped)

```bash
dirgha deploy --target aws --cluster-name dirgha-prod --region eu-west-1 \
  --image-digest sha256:<digest> --master-key-env DIRGHA_MASTER_KEY --render
cd dirgha-deploy/aws/cluster && terraform init -input=false && terraform plan -input=false && terraform apply
cd ../release && terraform init -input=false && terraform plan -input=false && terraform apply
```

| Piece | Where | Resource |
|---|---|---|
| Network | `aws-eks` | `terraform-aws-modules/vpc/aws` 5.13.0 — 3 AZs, private node subnets, single NAT by default |
| Cluster | `aws-eks` | `terraform-aws-modules/eks/aws` ~> 20.24 — private API endpoint by default (public requires explicit CIDRs, never `0.0.0.0/0`), one managed node group (AL2023, `m6i.large` ×2) |
| Storage driver | `aws-eks` | `aws-ebs-csi-driver` add-on with its own IRSA role |
| StorageClass | `dirgha-release` | `<cluster>-gp3` (encrypted, `WaitForFirstConsumer`, `Retain`) |
| Secret | `dirgha-release` | `dirgha-master-key` created only when `master_key` is set; prefer `existing_master_key_secret` |
| Release | `dirgha-release` | `helm_release.dirgha` from `deploy/helm/dirgha`, `atomic`, `wait`, one replica, org policy lock for `profile = enterprise` |

The generated `cluster/` root sets `provider "aws" { region = var.region }`
and calls the cluster module. The generated `release/` root reads the applied
cluster with `data "aws_eks_cluster"` and `data "aws_eks_cluster_auth"`,
configures `provider "kubernetes"` and `provider "helm"` from those data
sources, and calls `dirgha-release` (which declares no providers of its own).
Release outputs: `dirgha` (cluster, region, release, namespace, storage,
chart, image, profile) and `control_plane` (the port-forward command).

Full inputs and notes: [`deploy/terraform/aws-eks/README.md`](../../deploy/terraform/aws-eks/README.md)
and [`deploy/terraform/dirgha-release/README.md`](../../deploy/terraform/dirgha-release/README.md).

## 4. GCP — `gcp-gke` + `dirgha-release` (shipped)

```bash
dirgha deploy --target gcp --cluster-name dirgha-prod --region us-central1 \
  --project-id my-project --image-digest sha256:<digest> \
  --master-key-env DIRGHA_MASTER_KEY --render
cd dirgha-deploy/gcp/cluster && terraform init -input=false && terraform plan -input=false && terraform apply
cd ../release && terraform init -input=false && terraform plan -input=false && terraform apply
```

| Piece | Where | Resource |
|---|---|---|
| Network | `gcp-gke` | VPC, node subnet, `pods`/`services` secondary ranges, Cloud Router + NAT (private nodes) |
| Cluster | `gcp-gke` | GKE Standard, private nodes and private endpoint by default (public requires explicit CIDRs, never `0.0.0.0/0`), release channel, workload identity, one autoscaling node pool (`e2-standard-2` ×1–4) |
| Storage driver | `gcp-gke` | GKE PD CSI driver (`gce_persistent_disk_csi_driver_config`) |
| Secret | `gcp-gke` + `dirgha-release` | `<cluster>-dirgha-master-key` in Secret Manager created when `master_key` is set; the node service account gets `roles/secretmanager.secretAccessor`; the release stage reads the secret and creates the Kubernetes Secret |
| StorageClass | `dirgha-release` | `<cluster>-pd` (Persistent Disk, `WaitForFirstConsumer`, `Retain`) |
| Release | `dirgha-release` | `helm_release.dirgha` from `deploy/helm/dirgha`, `atomic`, `wait`, one replica, org policy lock for `profile = enterprise` |

The generated `cluster/` root sets `provider "google"` and calls `gcp-gke`.
The generated `release/` root reads the applied cluster with
`data "google_container_cluster"` and `data "google_client_config"`, reads the
master key with `data "google_secret_manager_secret_version"` (unless
`existing_master_key_secret` names a pre-created Kubernetes Secret), and calls
`dirgha-release` once. Release outputs: `dirgha` (cluster, region, project,
release, namespace, storage, chart, image, profile) and `control_plane`.

Full inputs and notes: [`deploy/terraform/gcp-gke/README.md`](../../deploy/terraform/gcp-gke/README.md).

## 5. Azure — `azure-aks` + `dirgha-release` (shipped)

```bash
dirgha deploy --target azure --cluster-name dirgha-prod --region eastus \
  --subscription-id <subscription-guid> --image-digest sha256:<digest> \
  --master-key-env DIRGHA_MASTER_KEY --render
cd dirgha-deploy/azure/cluster && terraform init -input=false && terraform plan -input=false && terraform apply
cd ../release && terraform init -input=false && terraform plan -input=false && terraform apply
```

| Piece | Where | Resource |
|---|---|---|
| Network | `azure-aks` | Resource group `<cluster>-rg`, VNet `10.42.0.0/16` and AKS subnet `/20` (Azure CNI) |
| Cluster | `azure-aks` | AKS, system-assigned identity, private API server by default (public requires explicit CIDRs, never `0.0.0.0/0`), OIDC issuer + workload identity, Key Vault secrets provider, one autoscaling node pool (`Standard_D2s_v5` ×1–4) |
| Secret | `azure-aks` + `dirgha-release` | RBAC-authorized Key Vault (`<cluster-without-dashes, ≤20>-kv`, purge protection on) with `Key Vault Secrets Officer` for the applying principal and `Key Vault Secrets User` for the kubelet identity; secret `<cluster>-dirgha-master-key` created when `master_key` is set; the release stage reads it with `data "azurerm_key_vault_secret"` and creates the Kubernetes Secret |
| StorageClass | `dirgha-release` | `<cluster>-azure-disk` (Azure Managed Disk CSI `disk.csi.azure.com`, `StandardSSD_LRS`, `WaitForFirstConsumer`, `Retain`) |
| Release | `dirgha-release` | `helm_release.dirgha` from `deploy/helm/dirgha`, `atomic`, `wait`, one replica, org policy lock for `profile = enterprise` |

The generated `cluster/` root sets `provider "azurerm"` (with `subscription_id`
when `--subscription-id` is passed) and calls `azure-aks`. The generated
`release/` root reads the applied cluster with
`data "azurerm_kubernetes_cluster"` (client certificate from `kube_config`;
local accounts stay enabled for that), reads the master key with
`data "azurerm_key_vault"` + `data "azurerm_key_vault_secret"` (unless
`existing_master_key_secret` names a pre-created Kubernetes Secret), and calls
`dirgha-release` once. Release outputs: `dirgha` (cluster, region,
subscription, resource_group, release, namespace, storage, chart, image,
profile) and `control_plane`.

Full inputs and notes: [`deploy/terraform/azure-aks/README.md`](../../deploy/terraform/azure-aks/README.md).

## 6. Cerebrium — serverless GPU adapter

Design only: [`cerebrium-adapter.md`](cerebrium-adapter.md). It covers cold
start, isolation, H100 / A100 / RTX scaling and pay-per-second accounting.

## 7. Verification done for this change

`node scripts/acceptance-deploy.mjs --require-tools` (also the
`deploy-acceptance.yml` CI job) renders each module target with the built CLI,
checks the two-stage output, runs `terraform fmt -check` / `init -backend=false`
/ `validate` on every module and every rendered stage, and dry-runs
`helm lint` + `helm template` per cloud with the cloud's StorageClass. Last
local run: 19 checks passed for `aws`, `gcp` and `azure` (Terraform
1.9.8, Helm 3.16.3; providers initialised with `-backend=false`). No cloud
credentials were used; a real `terraform plan` needs cloud credentials and is
the operator's first step.

- `terraform fmt -check` and `terraform validate` on `deploy/terraform/aws-eks`,
  `gcp-gke`, `azure-aks`, `dirgha-release`, and both rendered stages
  (`cluster/` and `release/`) for `aws`, `gcp` and `azure` (Terraform 1.9.8,
  providers initialised with `-backend=false`). No cloud credentials were used;
  a real `terraform plan` needs cloud credentials and is the operator's first step.
- `helm template` on `deploy/helm/dirgha` with the values `dirgha-release`
  renders per cloud: the deployment resolves to `repository@sha256:<digest>`,
  the org policy lock ConfigMap renders, and the cloud StorageClass and
  master-key references appear.
- `dirgha deploy` unit tests (35 cases): target validation (including
  `--project-id` for `gcp` only and `--subscription-id` for `azure` only),
  plan shape for all four targets, the two-stage `--render` output for `aws`,
  `gcp` and `azure`, local and GitHub module sources, overwrite refusal and
  `--force`, master key via env (0600, also on a `--force` rewrite, HCL-escaped,
  never echoed) and via Secret name (`create_namespace = false`), refusal of
  `--apply`, refusal of `--render` on a spec-only target, `--terraform-plan`
  running in `cluster/` with one JSON envelope, and `--list-targets --json`.
