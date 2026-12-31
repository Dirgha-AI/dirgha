# AKS cluster for Dirgha: resource group + VNet + private AKS cluster + Key
# Vault master key. It installs nothing in the cluster: the release lives in
# deploy/terraform/dirgha-release and is wired from the generated release root.

locals {
  resource_group_name    = var.resource_group_name != "" ? var.resource_group_name : "${var.cluster_name}-rg"
  virtual_network_name   = var.virtual_network_name != "" ? var.virtual_network_name : "${var.cluster_name}-vnet"
  subnet_id              = var.create_network ? azurerm_subnet.aks[0].id : var.subnet_id
  key_vault_name         = var.key_vault_name != "" ? var.key_vault_name : "${substr(replace(var.cluster_name, "-", ""), 0, 20)}-kv"
  master_key_secret_name = var.master_key_secret_name != "" ? var.master_key_secret_name : "${var.cluster_name}-dirgha-master-key"
  authorized_ranges      = var.cluster_endpoint_public_access ? var.cluster_endpoint_public_access_cidrs : []
}

data "azurerm_client_config" "current" {}

resource "terraform_data" "guards" {
  input = var.cluster_name

  lifecycle {
    precondition {
      condition     = var.create_resource_group || var.resource_group_name != ""
      error_message = "create_resource_group = false requires resource_group_name."
    }

    precondition {
      condition     = var.create_network || var.subnet_id != ""
      error_message = "create_network = false requires subnet_id."
    }

    precondition {
      condition     = !var.cluster_endpoint_public_access || length(var.cluster_endpoint_public_access_cidrs) > 0
      error_message = "cluster_endpoint_public_access = true requires explicit cluster_endpoint_public_access_cidrs."
    }

    precondition {
      condition     = !contains([for c in var.cluster_endpoint_public_access_cidrs : trimspace(c)], "0.0.0.0/0")
      error_message = "cluster_endpoint_public_access_cidrs must not include 0.0.0.0/0; list the operator CIDRs explicitly."
    }

    precondition {
      condition     = !var.create_master_key_secret || (var.master_key != null && var.master_key != "")
      error_message = "create_master_key_secret = true requires master_key (the value stored in Key Vault); set create_master_key_secret = false to read a secret created out of band."
    }
  }
}

resource "azurerm_resource_group" "dirgha" {
  count    = var.create_resource_group ? 1 : 0
  name     = local.resource_group_name
  location = var.location
  tags     = var.tags
}

resource "azurerm_virtual_network" "dirgha" {
  count               = var.create_network ? 1 : 0
  name                = local.virtual_network_name
  location            = var.location
  resource_group_name = local.resource_group_name
  address_space       = [var.vnet_cidr]
  tags                = var.tags

  depends_on = [azurerm_resource_group.dirgha]
}

resource "azurerm_subnet" "aks" {
  count                = var.create_network ? 1 : 0
  name                 = "${var.cluster_name}-aks"
  resource_group_name  = local.resource_group_name
  virtual_network_name = azurerm_virtual_network.dirgha[0].name
  address_prefixes     = [cidrsubnet(var.vnet_cidr, 4, 0)]

  depends_on = [azurerm_resource_group.dirgha]
}

resource "azurerm_key_vault" "dirgha" {
  name                          = local.key_vault_name
  location                      = var.location
  resource_group_name           = local.resource_group_name
  tenant_id                     = data.azurerm_client_config.current.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = var.purge_protection_enabled
  soft_delete_retention_days    = 7
  public_network_access_enabled = var.key_vault_public_network_access_enabled
  tags                          = var.tags

  depends_on = [azurerm_resource_group.dirgha]
}

resource "azurerm_role_assignment" "secrets_officer" {
  scope                            = azurerm_key_vault.dirgha.id
  role_definition_name             = "Key Vault Secrets Officer"
  principal_id                     = data.azurerm_client_config.current.object_id
  skip_service_principal_aad_check = true
}

resource "azurerm_kubernetes_cluster" "dirgha" {
  name                              = var.cluster_name
  location                          = var.location
  resource_group_name               = local.resource_group_name
  dns_prefix                        = var.cluster_name
  kubernetes_version                = var.kubernetes_version != "" ? var.kubernetes_version : null
  private_cluster_enabled           = !var.cluster_endpoint_public_access
  private_dns_zone_id               = var.cluster_endpoint_public_access ? null : "System"
  local_account_disabled            = false
  role_based_access_control_enabled = true
  oidc_issuer_enabled               = true
  workload_identity_enabled         = true
  tags                              = var.tags

  default_node_pool {
    name                 = "dirgha"
    vm_size              = var.node_vm_size
    auto_scaling_enabled = true
    min_count            = var.node_min_size
    max_count            = var.node_max_size
    os_disk_size_gb      = var.node_os_disk_size_gb
    os_disk_type         = "Managed"
    vnet_subnet_id       = local.subnet_id
    node_labels          = { "app.kubernetes.io/part-of" = "dirgha" }
  }

  identity {
    type = "SystemAssigned"
  }

  network_profile {
    network_plugin    = "azure"
    load_balancer_sku = "standard"
  }

  key_vault_secrets_provider {
    secret_rotation_enabled = true
  }

  dynamic "api_server_access_profile" {
    for_each = var.cluster_endpoint_public_access ? [1] : []
    content {
      authorized_ip_ranges = local.authorized_ranges
    }
  }

  depends_on = [terraform_data.guards, azurerm_role_assignment.secrets_officer]
}

resource "azurerm_role_assignment" "kubelet_secrets_user" {
  scope                            = azurerm_key_vault.dirgha.id
  role_definition_name             = "Key Vault Secrets User"
  principal_id                     = azurerm_kubernetes_cluster.dirgha.kubelet_identity[0].object_id
  skip_service_principal_aad_check = true
}

resource "time_sleep" "rbac_propagation" {
  create_duration = "30s"

  depends_on = [
    azurerm_role_assignment.secrets_officer,
    azurerm_role_assignment.kubelet_secrets_user,
  ]
}

resource "azurerm_key_vault_secret" "master_key" {
  count        = var.create_master_key_secret ? 1 : 0
  name         = local.master_key_secret_name
  value        = var.master_key
  key_vault_id = azurerm_key_vault.dirgha.id

  depends_on = [time_sleep.rbac_propagation]
}
