# `aws-eks` — EKS cluster for Dirgha on AWS

The AWS cluster module behind `dirgha deploy --target aws`. It creates the
network, the EKS cluster, the EBS CSI driver with its own IRSA role and a
managed node group. It does **not** install anything in the cluster: the
release lives in [`../dirgha-release`](../dirgha-release/README.md), which the
generated root wires to this module's outputs.

The module declares no provider: its resources use the caller's `aws`
provider region. The generated `cluster/` root sets
`provider "aws" { region = var.region }`.

## What it creates

| Resource | Notes |
|---|---|
| `module.vpc` (`create_vpc = true`) | 3 AZs, private node subnets, public subnets, one NAT by default (`single_nat_gateway = true`) |
| `module.eks` | EKS control plane, private API endpoint by default, one managed node group (`AL2023_x86_64_STANDARD`, `m6i.large` ×2) |
| `module.ebs_csi_irsa` + `aws_eks_addon.ebs_csi_driver` | EBS CSI driver with a dedicated IRSA role |
| `terraform_data.guards` | plan-time preconditions (see below) |

## Preconditions (refused at plan time)

- `create_vpc = false` requires `vpc_id` and `private_subnet_ids`.
- `cluster_endpoint_public_access = true` requires explicit
  `cluster_endpoint_public_access_cidrs`.
- `0.0.0.0/0` in `cluster_endpoint_public_access_cidrs` is refused; list the
  operator CIDRs.

## Outputs

`cluster_name`, `cluster_endpoint`, `cluster_certificate_authority_data`,
`cluster_oidc_provider_arn`, `region`, `storage_provisioner`
(`ebs.csi.aws.com`). The generated root uses the endpoint and CA to configure
its `kubernetes` and `helm` providers and the provisioner for the `/data`
StorageClass.

## Usage

Normally through the CLI, which renders two stages — this module in `cluster/`,
and the release in `release/`:

```bash
dirgha deploy --target aws --cluster-name dirgha-prod --region eu-west-1 \
  --image-digest sha256:<digest> --master-key-env DIRGHA_MASTER_KEY --render
cd dirgha-deploy/aws/cluster && terraform init -input=false && terraform plan -input=false && terraform apply
cd ../release && terraform init -input=false && terraform plan -input=false && terraform apply
```

Or called directly from a root that configures its own `aws` provider:

```hcl
provider "aws" {
  region = "eu-west-1"
}

module "cluster" {
  source = "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=main"

  cluster_name = "dirgha-prod"
  region       = "eu-west-1"
}
```

The release stage needs the cluster to exist first: the `kubernetes` and
`helm` providers cannot be configured from values that are unknown at plan
time, so `deploy/terraform/dirgha-release` reads the applied cluster with
`data "aws_eks_cluster"` in a second root.

## Notes

- Requires Terraform 1.6 or newer (the module uses `terraform_data`
  preconditions). `terraform validate` passes on Terraform 1.9.8 with the
  provider versions pinned in `versions.tf`.
- Bring-your-own-VPC: set `create_vpc = false`, `vpc_id`, and
  `private_subnet_ids`. The subnets need route-table NAT egress for image
  pulls and AWS API calls.
- Provider credentials come from the standard AWS chain. No cloud
  credentials were used to build it; the first real `apply` is the operator's
  call.
