# `azure-aks` — AKS cluster for Dirgha on Azure

The Azure cluster module behind `dirgha deploy --target azure`. It creates the
resource group, network, a private AKS cluster with workload identity and the
Key Vault master key. It does **not** install anything in the cluster: the
release lives in [`../dirgha-release`](../dirgha-release/README.md), which the
generated root wires to this module's outputs.

The module declares no provider: resources use the caller's `azurerm` provider
credentials and subscription (set `subscription_id` or `ARM_SUBSCRIPTION_ID`).
The generated `cluster/` root sets
`provider "azurerm" { features {} }`.

## What it creates

| Resource | Notes |
|---|---|
| `azurerm_resource_group` (`create_resource_group = true`) | `<cluster>-rg` by default |
| `azurerm_virtual_network` + `azurerm_subnet` (`create_network = true`) | VNet (`vnet_cidr`, default `10.42.0.0/16`) and the AKS subnet |
| `azurerm_key_vault` | RBAC-authorized vault (`<cluster-without-dashes>-kv` by default), purge protection on by default |
| `azurerm_role_assignment` (Secrets Officer) | the applying principal can create the master-key secret |
| `azurerm_kubernetes_cluster` | AKS with system-assigned identity, Azure CNI, private cluster and API server by default, OIDC issuer + workload identity, Key Vault secrets provider add-on, one autoscaling node pool (`Standard_D2s_v5` ×1–4) |
| `azurerm_role_assignment` (Secrets User) | the kubelet identity reads the vault |
| `azurerm_key_vault_secret` | `<cluster>-dirgha-master-key` holding `master_key` (only when `create_master_key_secret = true`) |
| `terraform_data.guards` | plan-time preconditions (see below) |

## Preconditions (refused at plan time)

- `create_resource_group = false` requires `resource_group_name`.
- `create_network = false` requires `subnet_id`.
- `cluster_endpoint_public_access = true` requires explicit
  `cluster_endpoint_public_access_cidrs`.
- `0.0.0.0/0` in `cluster_endpoint_public_access_cidrs` is refused.
- `create_master_key_secret = true` requires a non-empty `master_key`; set
  `create_master_key_secret = false` to read a secret created out of band.

## Master key

The cluster module stores the key in Key Vault; the release stage reads it back
with `data "azurerm_key_vault_secret"` and passes it to `dirgha-release`, which
creates the Kubernetes Secret the chart reads. Two paths:

- `master_key` + `create_master_key_secret = true` — the module creates the
  Key Vault secret. The value lands in Terraform state.
- `create_master_key_secret = false` — the secret already exists in Key Vault
  (created out of band); pass its name in `master_key_secret_name` if it is not
  `<cluster>-dirgha-master-key`. Nothing lands in state.

To skip the cloud secret read entirely, set `existing_master_key_secret` in the
release stage to a pre-created Kubernetes Secret in the namespace.

## Outputs

`cluster_name`, `cluster_endpoint`, `resource_group_name`, `location`,
`subscription_id`, `key_vault_name`, `key_vault_id`, `kubelet_identity_object_id`,
`master_key_secret_name`, `storage_provisioner` (`disk.csi.azure.com`). The
generated release root reads the applied cluster with
`data "azurerm_kubernetes_cluster"` (local accounts are enabled so the
`kubernetes`/`helm` providers can use the cluster's client certificate).

## Usage

Normally through the CLI, which renders two stages — this module in `cluster/`,
and the release in `release/`:

```bash
dirgha deploy --target azure --cluster-name dirgha-prod --region eastus \
  --image-digest sha256:<digest> --master-key-env DIRGHA_MASTER_KEY --render
cd dirgha-deploy/azure/cluster && terraform init -input=false && terraform plan -input=false && terraform apply
cd ../release && terraform init -input=false && terraform plan -input=false && terraform apply
```

Or called directly from a root that configures its own `azurerm` provider:

```hcl
provider "azurerm" {
  features {}
  subscription_id = "00000000-0000-0000-0000-000000000000"
}

module "cluster" {
  source = "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/azure-aks?ref=main"

  cluster_name = "dirgha-prod"
  location     = "eastus"
}
```

## Notes

- Requires Terraform 1.6 or newer. `terraform validate` passes on Terraform
  1.9.8 with `hashicorp/azurerm` 4.81.0.
- Bring-your-own-network: set `create_network = false` and `subnet_id`; the
  subnet needs outbound access for image pulls and Azure APIs.
- The Key Vault name is globally unique: override `key_vault_name` when the
  derived name is taken.
- Provider credentials come from the standard Azure chain (`azurerm` provider
  environment variables or CLI login). No cloud credentials were used to build
  it; the first real `apply` is the operator's call.
