# Terraform modules

The CLI entry point is `dirgha deploy --target <aws|gcp|azure|cerebrium>`.
The plan is in [`docs/deploy/multi-cloud.md`](../../docs/deploy/multi-cloud.md).

| Module | What it is | Status |
|---|---|---|
| [`aws-eks/`](aws-eks/README.md) | VPC + EKS cluster + EBS CSI driver (AWS provider only) | written |
| [`dirgha-release/`](dirgha-release/README.md) | the `deploy/helm/dirgha` release + namespace + `/data` StorageClass + master-key Secret; inherits `kubernetes`/`helm` providers from the root | written |
| `gcp-gke/` | GKE cluster module; pairs with `dirgha-release` | roadmap |
| `azure-aks/` | AKS cluster module; pairs with `dirgha-release` | roadmap |
| Cerebrium | serverless GPU adapter, not Terraform | design: [`docs/deploy/cerebrium-adapter.md`](../../docs/deploy/cerebrium-adapter.md) |

`dirgha deploy --target aws --render` writes a root that calls both modules:
the cluster module first, then the release module with the root's
`kubernetes`/`helm` providers configured from the cluster outputs. A cloud
module only has to produce a cluster and a `storage_provisioner` string; the
release module is shared.
