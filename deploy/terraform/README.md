# Terraform modules

The CLI entry point is `dirgha deploy --target <aws|gcp|azure|cerebrium>`.
The plan is in [`docs/deploy/multi-cloud.md`](../../docs/deploy/multi-cloud.md).

| Module | What it is | Status |
|---|---|---|
| [`aws-eks/`](aws-eks/README.md) | VPC + EKS cluster + EBS CSI driver (AWS provider only) | written |
| [`dirgha-release/`](dirgha-release/README.md) | the `deploy/helm/dirgha` release + namespace + `/data` StorageClass + master-key Secret; inherits `kubernetes`/`helm` providers from the root | written |
| [`gcp-gke/`](gcp-gke/README.md) | VPC + private GKE Standard cluster + PD CSI driver + Secret Manager master key (Google provider only); pairs with `dirgha-release` | written |
| [`azure-aks/`](azure-aks/README.md) | Resource group + VNet + private AKS cluster + Key Vault master key (AzureRM provider only); pairs with `dirgha-release` | written |
| Cerebrium | serverless GPU adapter, not Terraform | design: [`docs/deploy/cerebrium-adapter.md`](../../docs/deploy/cerebrium-adapter.md) |

`dirgha deploy --target aws --render` writes two stages: `cluster/` calls the
cluster module with `provider "aws" { region }`; `release/` reads the applied
cluster with `data "aws_eks_cluster"` / `data "aws_eks_cluster_auth"`,
configures `kubernetes`/`helm` from them, and calls the release module.
`dirgha deploy --target azure --render` writes the same two stages: `cluster/`
calls `azure-aks` with `provider "azurerm" { features {} }` (plus
`subscription_id` when passed); `release/` reads the applied cluster with
`data "azurerm_kubernetes_cluster"` and the master key with
`data "azurerm_key_vault"` + `data "azurerm_key_vault_secret"`, then calls
`dirgha-release`. Two stages because those providers cannot be configured from
values unknown at plan time. A cloud module only has to produce a cluster and
its master-key source; the release module is shared.
`node scripts/acceptance-deploy.mjs --require-tools` renders every module
target, validates the modules and rendered stages with `terraform` and
dry-runs the Helm chart per cloud.
