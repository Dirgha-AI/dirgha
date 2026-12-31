# `aws-eks` — EKS cluster for Dirgha on AWS

The AWS cluster module behind `dirgha deploy --target aws`. It creates the
network, the EKS cluster, the EBS CSI driver with its own IRSA role and a
managed node group. It does **not** install anything in the cluster: the
release lives in [`../dirgha-release`](../dirgha-release/README.md), which the
generated root wires to this module's outputs.

The module sets its own `aws` provider to `var.region`, so every resource it
creates lands in that region.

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

Normally through the CLI:

```bash
dirgha deploy --target aws --cluster-name dirgha-prod --region eu-west-1 \
  --image-digest sha256:<digest> --master-key-secret dirgha-master-key \
  --render
cd dirgha-deploy/aws
terraform init -input=false && terraform plan -input=false && terraform apply
```

Or called directly from a root that configures the `kubernetes`/`helm`
providers itself:

```hcl
module "cluster" {
  source = "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=main"

  cluster_name = "dirgha-prod"
  region       = "eu-west-1"
}
```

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
