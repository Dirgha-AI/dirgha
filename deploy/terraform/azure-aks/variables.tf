variable "cluster_name" {
  description = "AKS cluster name, also the prefix for the resource group, network, node pool and Key Vault secret."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,31}[a-z0-9]$", var.cluster_name))
    error_message = "cluster_name must be 3-33 characters: lowercase letters, digits and dashes, starting with a letter."
  }
}

variable "location" {
  description = "Azure region for the cluster, network and Key Vault. The module declares no provider: resources use the caller's `azurerm` provider credentials."
  type        = string
  default     = "eastus"
}

variable "kubernetes_version" {
  description = "AKS Kubernetes version. Empty lets AKS pick its default version."
  type        = string
  default     = ""
}

variable "create_resource_group" {
  description = "Create a dedicated resource group. Set false to bring an existing one (resource_group_name required)."
  type        = bool
  default     = true
}

variable "resource_group_name" {
  description = "Resource group name. Empty uses <cluster_name>-rg when create_resource_group is true."
  type        = string
  default     = ""
}

variable "create_network" {
  description = "Create a dedicated VNet and AKS subnet. Set false to bring an existing subnet (subnet_id required)."
  type        = bool
  default     = true
}

variable "virtual_network_name" {
  description = "VNet name. Empty uses <cluster_name>-vnet when create_network is true."
  type        = string
  default     = ""
}

variable "subnet_id" {
  description = "Existing subnet id when create_network is false."
  type        = string
  default     = ""
}

variable "vnet_cidr" {
  description = "IPv4 CIDR for the created VNet. The AKS subnet is carved from it with 4 additional bits (a /28 at the shortest allowed prefix)."
  type        = string
  default     = "10.42.0.0/16"

  validation {
    condition     = can(cidrnetmask(var.vnet_cidr)) && try(tonumber(split("/", var.vnet_cidr)[1]), 0) <= 24
    error_message = "vnet_cidr must be an IPv4 CIDR with a prefix of /24 or shorter; the AKS subnet is carved from it with 4 additional bits."
  }
}

variable "cluster_endpoint_public_access" {
  description = "Expose the AKS API server publicly. Off by default (private cluster with a system private DNS zone)."
  type        = bool
  default     = false
}

variable "cluster_endpoint_public_access_cidrs" {
  description = "Allowed IPv4 CIDRs for the public API server when cluster_endpoint_public_access is true. Required in that case; each CIDR must have a prefix of /8 or longer and 0.0.0.0/0 is refused."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.cluster_endpoint_public_access_cidrs : can(cidrnetmask(c)) && try(tonumber(split("/", c)[1]), 0) >= 8])
    error_message = "cluster_endpoint_public_access_cidrs must be IPv4 CIDRs with a prefix of /8 or longer; list the operator CIDRs explicitly."
  }
}

variable "node_vm_size" {
  description = "VM size for the Dirgha node pool."
  type        = string
  default     = "Standard_D2s_v5"
}

variable "node_min_size" {
  description = "Minimum nodes in the Dirgha node pool."
  type        = number
  default     = 1
}

variable "node_max_size" {
  description = "Maximum nodes in the Dirgha node pool."
  type        = number
  default     = 4
}

variable "node_os_disk_size_gb" {
  description = "OS disk size in GB for each node."
  type        = number
  default     = 50
}

variable "create_master_key_secret" {
  description = "Create the Key Vault secret holding the master key from var.master_key. Set false when the secret is managed out of band; the release stage reads it by name."
  type        = bool
  default     = true
}

variable "master_key" {
  description = "DIRGHA_MASTER_KEY value stored in Key Vault when create_master_key_secret is true. Sensitive: it lands in Terraform state; prefer create_master_key_secret = false with an out-of-band secret for production."
  type        = string
  sensitive   = true
  default     = null
}

variable "master_key_secret_name" {
  description = "Key Vault secret name holding the master key. Empty uses <cluster_name>-dirgha-master-key."
  type        = string
  default     = ""
}

variable "key_vault_name" {
  description = "Key Vault name (3-24 alphanumerics and dashes, globally unique). Empty derives <first 20 chars of cluster-name-without-dashes>-kv."
  type        = string
  default     = ""
}

variable "purge_protection_enabled" {
  description = "Enable Key Vault purge protection (recommended for a secret store; blocks name reuse until soft-delete retention expires)."
  type        = bool
  default     = true
}

variable "key_vault_public_network_access_enabled" {
  description = "Allow public network access to the Key Vault. Keep true unless a private endpoint fronts the vault; access is still gated by RBAC and the applying principal's role assignments."
  type        = bool
  default     = true
}

variable "tags" {
  description = "Tags applied to the Azure resources created by the module."
  type        = map(string)
  default     = {}
}
