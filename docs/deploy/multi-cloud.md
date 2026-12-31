# Multi-cloud deploy: `dirgha deploy --target`

**Status:** first module shipped (`aws`); `gcp` and `azure` are roadmap
targets served by the same Helm chart; `cerebrium` is a written adapter
design. The CLI is a planner: it renders and validates, it never creates
cloud resources.

## 1. One command, four targets

```bash
dirgha deploy --target aws --render                 # Terraform root for EKS
dirgha deploy --target aws --render --terraform-plan  # ...and run terraform plan
dirgha deploy --target gcp                          # plan only (module is roadmap)
dirgha deploy --target azure                        # plan only (module is roadmap)
dirgha deploy --target cerebrium                    # plan only (adapter spec)
dirgha deploy --list-targets --json
```

| Flag | Default | Meaning |
|---|---|---|
| `--target <t>` | required | `aws`, `gcp`, `azure`, `cerebrium` |
| `--cluster-name <n>` | `dirgha` | cluster and release prefix (lowercase, 3–33 chars) |
| `--region <r>` | per target | `us-east-1`, `us-central1`, `eastus`, `global` |
| `--namespace <ns>` | `dirgha` | Kubernetes namespace |
| `--image-digest <d>` | none | `sha256:<64 hex>` pin; printed by `scripts/cloud-smoke.sh` |
| `--out <dir>` | `dirgha-deploy/<target>` | where `--render` writes the Terraform root |
| `--ref <git-ref>` | `main` | git ref used when the module is fetched from GitHub |
| `--render` | off | write `main.tf`, `variables.tf`, `terraform.tfvars` (`aws` only); refuses to overwrite existing files |
| `--force` | off | allow `--render` to overwrite files in `--out` |
| `--terraform-plan` | off | render, then run `terraform init` + `terraform plan` in the out dir |
| `--list-targets` | off | print the target table |
| `--json` | off | one `{ok,data}` / `{ok,error}` envelope |

Exit codes: `0` planned or rendered; `2` usage error, unknown target, an
existing file in `--out` without `--force`, or an action the target does not
support (for example `--render --target gcp`); a non-zero `terraform` exit is
passed through unchanged.

With `--json` the CLI prints exactly one `{ok,data}` / `{ok,error}` line on
stdout. `--terraform-plan` forwards terraform's own output to stderr in that
mode so the envelope stays clean.

The rendered `main.tf` sources the module from a relative path
(`../deploy/terraform/aws-eks` from the default `dirgha-deploy/aws`) when the
CLI runs inside a checkout, and from
`git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=<ref>`
otherwise. `--ref` accepts letters, digits, `.`, `_`, `/` and `-` only.

The module refuses to install the release without a master key: set
`master_key` or `existing_master_key_secret` in `terraform.tfvars` before
apply. `--render` leaves `master_key = null` and warns.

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
- the gate's fail-closed organization policy lock (`orgPolicyLock.enabled`,
  mounted read-only at `/etc/dirgha/policy.json`, `DIRGHA_ORG_POLICY`);
- the probes on `/api/health`, NetworkPolicy, non-root security context and
  the `/data` PersistentVolumeClaim.

A target module therefore supplies only four things:

1. a Kubernetes cluster;
2. a StorageClass for the `/data` claim;
3. the master-key Secret (name passed to the chart, or created when the
   operator supplies the value);
4. the chart path plus the few overrides in the table below.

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

## 3. AWS — `deploy/terraform/aws-eks` (shipped)

```bash
dirgha deploy --target aws --cluster-name dirgha-prod --region eu-west-1 \
  --image-digest sha256:<digest> --render
cd dirgha-deploy/aws
terraform init -input=false && terraform plan -input=false && terraform apply
```

| Piece | Resource |
|---|---|
| Network | `terraform-aws-modules/vpc/aws` 5.13.0 — 3 AZs, private node subnets, single NAT by default |
| Cluster | `terraform-aws-modules/eks/aws` ~> 20.24 — private API endpoint by default (public requires explicit CIDRs), one managed node group (AL2023, `m6i.large` ×2) |
| Storage | `aws-ebs-csi-driver` add-on with its own IRSA role, `<cluster>-gp3` StorageClass (encrypted, `WaitForFirstConsumer`, `Retain`) |
| Secret | `dirgha-master-key` created only when `master_key` is set; prefer `existing_master_key_secret` |
| Release | `helm_release.dirgha` from `${path.module}/../../helm/dirgha`, `atomic`, `wait`, one replica |

Outputs: `plan` (a map naming cluster, release, chart, digest, StorageClass
and the port-forward command), `cluster_name`, `cluster_endpoint`,
`namespace`, `release_name`, `update_kubeconfig`.

Full inputs and notes: [`deploy/terraform/aws-eks/README.md`](../../deploy/terraform/aws-eks/README.md).

## 4. GCP and Azure — roadmap

Both reuse `deploy/helm/dirgha` unchanged. The work is the module, not the chart.

| Need | GCP (`gcp-gke`) | Azure (`azure-aks`) |
|---|---|---|
| Cluster | GKE Standard, Workload Identity on a private node pool | AKS, workload identity, private API server |
| Data StorageClass | Persistent Disk CSI (`pd.csi.storage.gke.io`) or Filestore CSI for `ReadWriteMany` | Azure Disk CSI (`disk.csi.azure.com`), Azure Files CSI for `ReadWriteMany` |
| Secret for the master key | Secret Manager + CSI driver, or pre-created Kubernetes Secret | Key Vault + CSI driver, or pre-created Kubernetes Secret |
| Identity for CSI | node service account with the CSI role | kubelet managed identity with `Managed Disk Contributor` |

The `dirgha deploy` plan for these targets already prints the default region,
the shared Helm command and the roadmap warning; `--render` refuses with exit
2 until the module exists.

## 5. Cerebrium — serverless GPU adapter

Design only: [`cerebrium-adapter.md`](cerebrium-adapter.md). It covers cold
start, isolation, H100 / A100 / RTX scaling and pay-per-second accounting.

## 6. Verification done for this change

- `terraform fmt -check` and `terraform validate` on `deploy/terraform/aws-eks`
  with Terraform 1.9.8 (`aws` 5.100.0, `kubernetes`, `helm` providers
  initialised with `-backend=false`). No cloud credentials were used.
- `helm template` on `deploy/helm/dirgha` with the values the module renders:
  the deployment resolves to `repository@sha256:<digest>`, the org policy lock
  ConfigMap renders, and the StorageClass and master-key references appear.
- `dirgha deploy` unit tests: target validation, plan shape for all four
  targets, `--render` output for `aws`, refusal of `--apply`, refusal of
  `--render` on a roadmap target, and `--list-targets --json`.
