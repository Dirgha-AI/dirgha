variable "cluster_name" {
  description = "GKE cluster name, also the prefix for the network, node pool and Secret Manager secret."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,31}[a-z0-9]$", var.cluster_name))
    error_message = "cluster_name must be 3-33 characters: lowercase letters, digits and dashes, starting with a letter."
  }
}

variable "region" {
  description = "GCP region for the cluster, subnetwork, router and NAT. The module declares no provider: resources use the caller's `google` provider credentials."
  type        = string
  default     = "us-central1"
}

variable "project_id" {
  description = "GCP project id. Empty uses the provider's default project (GOOGLE_PROJECT or the credentials' project)."
  type        = string
  default     = ""
}

variable "kubernetes_version" {
  description = "GKE min_master_version. Empty lets the release channel pick the current version."
  type        = string
  default     = ""
}

variable "release_channel" {
  description = "GKE release channel: REGULAR, STABLE or RAPID."
  type        = string
  default     = "REGULAR"

  validation {
    condition     = contains(["REGULAR", "STABLE", "RAPID"], var.release_channel)
    error_message = "release_channel must be REGULAR, STABLE or RAPID."
  }
}

variable "create_network" {
  description = "Create a dedicated VPC, subnet (with pods/services secondary ranges), Cloud Router and NAT. Set false to bring an existing network and subnetwork."
  type        = bool
  default     = true
}

variable "network" {
  description = "Existing VPC name when create_network is false."
  type        = string
  default     = ""
}

variable "subnetwork" {
  description = "Existing subnetwork name when create_network is false. It must carry secondary ranges named pods and services."
  type        = string
  default     = ""
}

variable "network_cidr" {
  description = "CIDR for the created VPC. The node subnet and the pods/services secondary ranges are carved from it."
  type        = string
  default     = "10.42.0.0/16"

  validation {
    condition     = can(cidrnetmask(var.network_cidr)) && try(tonumber(split("/", var.network_cidr)[1]) <= 16, false)
    error_message = "network_cidr must be a /16 or larger network (prefix length at most 16, for example 10.42.0.0/16): the module carves /20 subnet, pods and services ranges from it."
  }
}

variable "master_ipv4_cidr_block" {
  description = "The /28 CIDR for the GKE control plane's private endpoint."
  type        = string
  default     = "172.16.0.0/28"
}

variable "cluster_endpoint_public_access" {
  description = "Expose the GKE control-plane endpoint publicly. Off by default: apply from inside the VPC or a bastion/VPN."
  type        = bool
  default     = false
}

variable "cluster_endpoint_public_access_cidrs" {
  description = "Allowed CIDRs for the public control-plane endpoint when cluster_endpoint_public_access is true. Required in that case; 0.0.0.0/0 is refused."
  type        = list(string)
  default     = []
}

variable "node_machine_type" {
  description = "Machine type for the Dirgha node pool."
  type        = string
  default     = "e2-standard-2"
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

variable "node_disk_size_gb" {
  description = "Boot disk size in GB for each node."
  type        = number
  default     = 50
}

variable "create_master_key_secret" {
  description = "Create the Secret Manager secret holding the master key from var.master_key. Set false when the secret is managed out of band; the release stage reads it by name."
  type        = bool
  default     = true
}

variable "master_key" {
  description = "DIRGHA_MASTER_KEY value stored in Secret Manager when create_master_key_secret is true. Sensitive: it lands in Terraform state; prefer create_master_key_secret = false with an out-of-band secret for production."
  type        = string
  sensitive   = true
  default     = null
}

variable "master_key_secret_name" {
  description = "Secret Manager secret id holding the master key. Empty uses <cluster_name>-dirgha-master-key."
  type        = string
  default     = ""
}

variable "deletion_protection" {
  description = "Protect the GKE cluster from accidental deletion."
  type        = bool
  default     = true
}

variable "labels" {
  description = "Labels applied to the GCP resources created by the module."
  type        = map(string)
  default     = {}
}
