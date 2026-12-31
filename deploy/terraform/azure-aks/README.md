# `azure-aks` — AKS cluster for Dirgha on Azure

The Azure cluster module for Dirgha on Azure. It creates the resource group,
network, a private AKS cluster with workload identity and the Key Vault master
key. It does **not** install anything in the cluster: the release lives in
[`../dirgha-release`](../dirgha-release/README.md), which a caller root wires
to this module's outputs.

The module declares no provider: resources use the caller's `azurerm` provider
credentials and subscription. Set `subscription_id` on the caller's `azurerm`
provider block or through `ARM_SUBSCRIPTION_ID`; the module takes no
subscription variable, and its `subscription_id` output reports the
subscription it actually ran against. The `dirgha deploy --target azure
--render` CLI render generates a two-stage root around this module and the
release module.

## What it creates

| Resource | Notes |
|---|---|
| `azurerm_resource_group` (`create_resource_group = true`) | `<cluster>-rg` by default |
| `azurerm_virtual_network` + `azurerm_subnet` (`create_network = true`) | VNet (`vnet_cidr`, default `10.42.0.0/16`) and the AKS subnet (`/20`) |
| `azurerm_key_vault` | RBAC-authorized vault (`<first 20 chars of cluster-without-dashes>-kv` by default), purge protection on by default, public network access controlled by `key_vault_public_network_access_enabled` (default `true`) |
| `azurerm_role_assignment` (Secrets Officer) | the applying principal can create the master-key secret |
| `azurerm_kubernetes_cluster` | AKS with system-assigned identity, Azure CNI, private cluster and API server by default, OIDC issuer + workload identity, Key Vault secrets provider add-on, one autoscaling node pool (`Standard_D2s_v5` ×1–4) |
| `azurerm_role_assignment` (Secrets User) | the kubelet identity reads the vault |
| `time_sleep.rbac_propagation` | 30 s wait after the role assignments so RBAC propagates before the secret is written |
| `azurerm_key_vault_secret` | `<cluster>-dirgha-master-key` holding `master_key` (only when `create_master_key_secret = true`) |
| `terraform_data.guards` | plan-time preconditions (see below) |

## Preconditions (refused at plan time)

- `create_resource_group = false` requires `resource_group_name`.
- `create_network = false` requires `subnet_id`.
- `vnet_cidr` must be an IPv4 CIDR with a prefix of `/24` or shorter.
- `cluster_endpoint_public_access = true` requires explicit
  `cluster_endpoint_public_access_cidrs` (IPv4 CIDRs with a prefix of `/8` or
  longer).
- `0.0.0.0/0` in `cluster_endpoint_public_access_cidrs` is refused.
- `create_master_key_secret = true` requires a non-empty `master_key`; set
  `create_master_key_secret = false` to read a secret created out of band.

## Master key

The cluster module stores the key in Key Vault; a release root reads it back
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
`master_key_secret_name`, `storage_provisioner` (`disk.csi.azure.com`). A
release root reads the applied cluster with
`data "azurerm_kubernetes_cluster"`; local accounts are enabled
(`local_account_disabled = false`) so its `kubernetes`/`helm` providers can
authenticate with the cluster's client certificate. When
`cluster_endpoint_public_access = true`, restrict
`cluster_endpoint_public_access_cidrs` to operator addresses, because that
certificate is reachable from the allowed ranges.

## Usage

Call it from a root that configures its own `azurerm` provider:

```hcl
provider "azurerm" {
  features {}
  subscription_id = "00000000-0000-0000-0000-000000000000"
}

module "cluster" {
  source = "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/azure-aks?ref=main"

  cluster_name = "dirgha-prod"
  location     = "eastus"
  master_key   = var.master_key
}
```

`dirgha deploy --target azure --render` writes a two-stage root around this
module: `cluster/` calls it with `provider "azurerm"`, and `release/` reads the
applied cluster and the Key Vault secret and calls `dirgha-release`.

## Notes

- Requires Terraform 1.6 or newer. `terraform validate` passes on Terraform
  1.9.8 with `hashicorp/azurerm` 4.81.0 and `hashicorp/time` 0.14.x.
- Bring-your-own-network: set `create_network = false` and `subnet_id`. The
  subnet must not overlap AKS's default service CIDR `10.0.0.0/16`, needs
  outbound access for image pulls and Azure APIs, and when it lives outside
  this module's resource group the cluster identity needs `Network
  Contributor` on it.
- The Key Vault name is globally unique and capped at 24 characters: the
  derived name uses the first 20 characters of the cluster name without dashes
  plus `-kv`. Override `key_vault_name` when the derived name is taken.
- The vault allows public network access by default (RBAC still gates every
  call); set `key_vault_public_network_access_enabled = false` when a private
  endpoint fronts it.
- On a fresh subscription Azure RBAC can lag past the 30 s wait; if the secret
  creation returns `403` on the first apply, run `terraform apply` again.
- Provider credentials come from the standard Azure chain (`azurerm` provider
  environment variables or CLI login). No cloud credentials were used to build
  it; the first real `apply` is the operator's call.
