# `dirgha-release` — the Dirgha Helm release on any Kubernetes cluster

Installs [`deploy/helm/dirgha`](../../helm/dirgha/README.md) — the control
plane with the fail-closed Lokahi policy gate — plus the pieces it needs:
the namespace, the `/data` StorageClass, and the master-key Secret.

The module declares **no provider blocks**: it inherits `kubernetes` and
`helm` from the root. That lets the generated `release/` root configure those
providers from `data "aws_eks_cluster"` and `data "aws_eks_cluster_auth"` —
data sources that resolve only after the cluster exists, which is why the
rendered Terraform is two stages (`cluster/`, then `release/`).

Every cloud target reuses this module; only the StorageClass provisioner and
parameters differ.

## What it creates

| Resource | Notes |
|---|---|
| `kubernetes_namespace_v1.dirgha` | only when `create_namespace = true` |
| `kubernetes_storage_class_v1.data` | `storage_class_name` (default `dirgha-gp3`), `storage_provisioner` (default `ebs.csi.aws.com`), `WaitForFirstConsumer`, `Retain`, expandable |
| `kubernetes_secret_v1.master_key` | only when `master_key` is set and no `existing_master_key_secret` is named; key `master-key` |
| `terraform_data.guards` | plan-time preconditions: a master key is supplied and `image_digest` is pinned |
| `helm_release.dirgha` | `deploy/helm/dirgha`, one replica, `atomic`, `wait`, values from the variables below |

The chart values it renders: `replicaCount: 1`, the image
`repository@sha256:<digest>`, `persistence.storageClass = storage_class_name`,
`secrets.masterKey.secretName`, `orgPolicyLock` enabled for
`profile = "enterprise"` (locked, `lokahi.mode = enforce`, `failClosed`), and
`networkPolicy.enabled = true`.

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `namespace` | `dirgha` | target namespace |
| `create_namespace` | `true` | set false when the namespace already exists |
| `release_name` | `dirgha` | Helm release name |
| `chart_path` | repo chart | empty uses `../../helm/dirgha` from this module |
| `image_repository` | `ghcr.io/dirgha/control-plane` | |
| `image_tag` | `2.2.10` | used only without a digest |
| `image_digest` | none | **required**: `sha256:<64 hex>` |
| `profile` | `enterprise` | `enterprise` enables the org policy lock; `default` leaves it off |
| `service_type` | `ClusterIP` | |
| `data_volume_size` | `20Gi` | `/data` claim size |
| `storage_class_name` | `dirgha-gp3` | created by the module |
| `storage_provisioner` | `ebs.csi.aws.com` | `pd.csi.storage.gke.io` on GKE, `disk.csi.azure.com` on AKS |
| `storage_parameters` | gp3, encrypted, ext4 | provisioner parameters |
| `master_key` | `null` | sensitive; lands in Terraform state |
| `master_key_secret_name` | `dirgha-master-key` | Secret the chart reads |
| `existing_master_key_secret` | `""` | a Secret that already exists in `var.namespace`; skips Secret creation |
| `helm_timeout_seconds` | `600` | |

## Secrets

The module refuses to install without a master key, because the chart fails
closed without `DIRGHA_MASTER_KEY`. Pick one:

- `master_key = "<64 hex chars>"` — the module creates the Secret in the
  namespace. Sensitive, but it lands in Terraform state.
- `existing_master_key_secret = "<name>"` — a Secret that must already exist
  in `var.namespace`. Create the namespace and Secret first (for example with
  External Secrets, or `kubectl create namespace dirgha && kubectl -n dirgha
  create secret generic dirgha-master-key --from-literal=master-key=$(openssl
  rand -hex 32)`) and set `create_namespace = false` so the module does not
  try to create the namespace again.

## Outputs

`namespace`, `release_name`, `chart_path`, `storage_class`, `image_digest`,
`profile`, `control_plane` (the `kubectl port-forward` command and health
route).
