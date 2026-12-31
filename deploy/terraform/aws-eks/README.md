# `aws-eks` — Dirgha on Amazon EKS

One Terraform module for a self-hosted Dirgha deployment on AWS. It creates a
VPC (optional), an EKS cluster with a managed node group, the EBS CSI driver
with its own IRSA role, a gp3 StorageClass, the namespace, and a Helm release
of the repository chart at `deploy/helm/dirgha` — the control plane with the
fail-closed Lokahi policy gate and the organization policy lock enabled.

The module never applies itself. `dirgha deploy --target aws --render` writes
a thin root around it; you review and run `terraform`.

## What it creates

| Resource | Notes |
|---|---|
| `module.vpc` (`create_vpc = true`) | 3 AZs, private node subnets, public subnets, one NAT by default (`single_nat_gateway = true`) |
| `module.eks` | EKS control plane, private API endpoint by default, one managed node group (`AL2023_x86_64_STANDARD`) |
| `aws_eks_addon.ebs_csi_driver` + IRSA role | EBS CSI driver for the `/data` PersistentVolumeClaim |
| `kubernetes_storage_class_v1.gp3` | `<cluster_name>-gp3`, encrypted, `WaitForFirstConsumer`, `Retain` |
| `kubernetes_namespace_v1.dirgha` | the release namespace |
| `kubernetes_secret_v1.master_key` | only when `master_key` is set and no existing Secret is named |
| `terraform_data.guards` | plan-time preconditions: a master key is supplied, a public API endpoint has explicit CIDRs, and bring-your-own-VPC names its VPC and subnets |
| `helm_release.dirgha` | `deploy/helm/dirgha`, one replica, `profile = "enterprise"` adds the org policy lock |

## Usage

```hcl
module "dirgha" {
  source = "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=main"

  cluster_name = "dirgha-prod"
  region       = "eu-west-1"
  namespace    = "dirgha"
  image_digest = "sha256:<digest from scripts/cloud-smoke.sh>"

  existing_master_key_secret = "dirgha-master-key" # already in the namespace
}
```

Or let the CLI write the root:

```bash
dirgha deploy --target aws --cluster-name dirgha-prod --region eu-west-1 \
  --image-digest sha256:<digest> --render
cd dirgha-deploy/aws
terraform init -input=false
terraform plan -input=false
terraform apply          # operator-owned; creates billable AWS resources
```

## Secrets

The module refuses to install the release without a master key (the chart
fails closed without `DIRGHA_MASTER_KEY`). Pick one:

- `master_key = "<64 hex chars>"` — the module creates the Secret in the new
  namespace. Sensitive, but it lands in Terraform state.
- `existing_master_key_secret = "<name>"` — a Secret that already exists in
  `var.namespace`. On a first apply the namespace does not exist yet, so
  either pre-create the namespace and Secret (for example with External
  Secrets or `kubectl -n dirgha create secret generic dirgha-master-key
  --from-literal=master-key=$(openssl rand -hex 32)`) or apply in two steps:
  first with `-target=module.eks -target=kubernetes_namespace_v1.dirgha`,
  create the Secret, then apply the rest.

## Region and endpoint

The module sets its own `aws` provider to `var.region`, so every resource
lands in that region regardless of the ambient provider. The EKS API endpoint
is private by default. Turning on `cluster_endpoint_public_access` requires
explicit `cluster_endpoint_public_access_cidrs`; the module refuses to open
the endpoint to `0.0.0.0/0`.

## Accessing the control plane

The endpoint is private by default (`cluster_endpoint_public_access = false`).
From inside the VPC:

```bash
aws eks update-kubeconfig --name dirgha-prod --region eu-west-1
kubectl -n dirgha port-forward svc/dirgha 4100:4100
curl -fsS http://127.0.0.1:4100/api/health
```

## Notes

- The chart is non-HA: one replica on SQLite. The module does not lift that
  limit (`replicaCount = 1`, no HPA).
- Bring-your-own-VPC: set `create_vpc = false`, `vpc_id`, and
  `private_subnet_ids`. The subnets need route-table NAT egress for image
  pulls and AWS API calls.
- Provider credentials come from the standard AWS chain. The module configures
  its own `aws`, `kubernetes` and `helm` providers from `var.region` and the
  cluster it creates, so the root needs no provider blocks. That is a
  deliberate trade-off for the single-cluster root `dirgha deploy --render`
  writes; a multi-cluster root should instead call the resources with provider
  aliases passed in.
- Requires Terraform 1.6 or newer (the module uses `terraform_data`
  preconditions). `terraform validate` passes on Terraform 1.9.8 with the
  provider versions pinned in `versions.tf`. No cloud credentials were used to
  build it; the first real `apply` is the operator's call.
