# `gcp-gke` — GKE cluster for Dirgha on Google Cloud

The Google Cloud cluster module behind `dirgha deploy --target gcp`. It creates
the network, a private GKE Standard cluster with workload identity and the PD
CSI driver, and the master key in Secret Manager. It does **not** install
anything in the cluster: the release lives in
[`../dirgha-release`](../dirgha-release/README.md), which the generated root
wires to this module's outputs.

The module declares no provider: resources use the caller's `google` provider
credentials and project (set `project_id` or `GOOGLE_PROJECT`). The generated
`cluster/` root sets `provider "google" { region = var.region }`.

## What it creates

| Resource | Notes |
|---|---|
| `google_compute_network` / `google_compute_subnetwork` (`create_network = true`) | VPC, node subnet, and `pods` / `services` secondary ranges carved from `network_cidr` (default `10.42.0.0/16`) |
| `google_compute_router` + `google_compute_router_nat` | Cloud NAT so private nodes can pull images and reach GCP APIs |
| `google_service_account` + `google_project_iam_member` | Node service account with logging, monitoring and Artifact Registry read roles |
| `google_container_cluster` | GKE Standard, private nodes, private endpoint by default, release channel, workload identity (`<project>.svc.id.goog`), PD CSI driver enabled |
| `google_container_node_pool` | `e2-standard-2` ×1–4 (autoscaling), COS_CONTAINERD, shielded nodes, `GKE_METADATA` |
| `google_secret_manager_secret` + `..._version` + `..._iam_member` | `<cluster>-dirgha-master-key` holding `master_key` when `create_master_key_secret = true`; the node service account gets `roles/secretmanager.secretAccessor` on that secret name either way |
| `terraform_data.guards` | plan-time preconditions (see below) |

## Preconditions (refused at plan time)

- `create_network = false` requires `network` and `subnetwork` (with secondary
  ranges named `pods` and `services`).
- `cluster_endpoint_public_access = true` requires explicit
  `cluster_endpoint_public_access_cidrs`.
- `0.0.0.0/0` in `cluster_endpoint_public_access_cidrs` is refused.
- `create_master_key_secret = true` requires a non-empty `master_key`; set
  `create_master_key_secret = false` to read a secret created out of band.

## Master key

The cluster module stores the key in Secret Manager; the release stage reads it
back with `data "google_secret_manager_secret_version"` and passes it to
`dirgha-release`, which creates the Kubernetes Secret the chart reads. Two
paths:

- `master_key` + `create_master_key_secret = true` — the module creates the
  Secret Manager secret and its first version. The value lands in Terraform
  state.
- `create_master_key_secret = false` — the secret already exists in Secret
  Manager (created out of band); pass its name in `master_key_secret_name` if
  it is not `<cluster>-dirgha-master-key`. Nothing lands in state; the module
  still grants the node service account `roles/secretmanager.secretAccessor` on
  that secret name.

To skip the cloud secret read entirely, set `existing_master_key_secret` in the
release stage to a pre-created Kubernetes Secret in the namespace.

## Outputs

`cluster_name`, `cluster_endpoint`, `cluster_ca_certificate`, `region`,
`project_id`, `network`, `subnetwork`, `node_service_account`,
`master_key_secret_name`, `storage_provisioner` (`pd.csi.storage.gke.io`). The
generated release root reads the applied cluster with
`data "google_container_cluster"` and `data "google_client_config"`, and uses
the provisioner for the `/data` StorageClass.

## Usage

Normally through the CLI, which renders two stages — this module in `cluster/`,
and the release in `release/`:

```bash
dirgha deploy --target gcp --cluster-name dirgha-prod --region us-central1 \
  --project-id my-project --image-digest sha256:<digest> \
  --master-key-env DIRGHA_MASTER_KEY --render
cd dirgha-deploy/gcp/cluster && terraform init -input=false && terraform plan -input=false && terraform apply
cd ../release && terraform init -input=false && terraform plan -input=false && terraform apply
```

Or called from a root that configures its own `google` provider and then wires
[`../dirgha-release`](../dirgha-release/README.md) from this module's outputs
(`cluster_endpoint`, `cluster_ca_certificate`, `project_id`,
`master_key_secret_name`):

```hcl
provider "google" {
  project = "my-project"
  region  = "us-central1"
}

module "cluster" {
  source = "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/gcp-gke?ref=main"

  cluster_name             = "dirgha-prod"
  region                   = "us-central1"
  project_id               = "my-project"
  master_key               = var.dirgha_master_key
  create_master_key_secret = true
}
```

Set `create_master_key_secret = false` instead when the Secret Manager secret
already exists out of band (then nothing lands in Terraform state).

## Notes

- Requires Terraform 1.6 or newer. `terraform validate` passes on Terraform
  1.9.8 with `hashicorp/google` 6.50.0.
- Bring-your-own-network: set `create_network = false`, `network` and
  `subnetwork`. The subnetwork needs NAT egress for image pulls and secondary
  ranges named `pods` and `services`.
- The private control-plane endpoint is only reachable from inside the VPC (or
  a bastion/VPN); the release stage runs from wherever `kubectl` can reach it.
- Provider credentials come from the standard Google Cloud chain. No cloud
  credentials were used to build it; the first real `apply` is the operator's
  call.
