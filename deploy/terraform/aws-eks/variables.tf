variable "cluster_name" {
  description = "EKS cluster name, also the prefix for the VPC, node group and gp3 StorageClass."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,31}[a-z0-9]$", var.cluster_name))
    error_message = "cluster_name must be 3-33 characters: lowercase letters, digits and dashes, starting with a letter."
  }
}

variable "region" {
  description = "AWS region. The module sets its own `aws` provider to this region, so every resource it creates lands here."
  type        = string
  default     = "us-east-1"
}

variable "namespace" {
  description = "Kubernetes namespace for the Dirgha control plane + policy gate release."
  type        = string
  default     = "dirgha"
}

variable "kubernetes_version" {
  description = "EKS control-plane version."
  type        = string
  default     = "1.30"
}

variable "create_vpc" {
  description = "Create a dedicated VPC (3 AZs, private node subnets, NAT). Set false to bring an existing VPC."
  type        = bool
  default     = true
}

variable "vpc_id" {
  description = "Existing VPC id when create_vpc is false."
  type        = string
  default     = ""
}

variable "private_subnet_ids" {
  description = "Existing private subnet ids when create_vpc is false."
  type        = list(string)
  default     = []
}

variable "vpc_cidr" {
  description = "CIDR for the created VPC."
  type        = string
  default     = "10.42.0.0/16"
}

variable "single_nat_gateway" {
  description = "One NAT gateway for all AZs (cheaper, not multi-AZ resilient). Set false for one per AZ."
  type        = bool
  default     = true
}

variable "cluster_endpoint_public_access" {
  description = "Expose the EKS API endpoint publicly. Off by default: apply from inside the VPC or a bastion/VPN."
  type        = bool
  default     = false
}

variable "cluster_endpoint_public_access_cidrs" {
  description = "Allowed CIDRs when cluster_endpoint_public_access is true. Required in that case: the module refuses an open 0.0.0.0/0 endpoint."
  type        = list(string)
  default     = []
}

variable "node_instance_types" {
  description = "Managed node group instance types."
  type        = list(string)
  default     = ["m6i.large"]
}

variable "node_desired_size" {
  description = "Desired nodes in the managed node group."
  type        = number
  default     = 2
}

variable "node_min_size" {
  description = "Minimum nodes in the managed node group."
  type        = number
  default     = 1
}

variable "node_max_size" {
  description = "Maximum nodes in the managed node group."
  type        = number
  default     = 4
}

variable "image_repository" {
  description = "Control-plane image repository. The chart renders repository@sha256:... when image_digest is set."
  type        = string
  default     = "ghcr.io/dirgha/control-plane"
}

variable "image_tag" {
  description = "Image tag used only when image_digest is empty (not recommended for production)."
  type        = string
  default     = "2.1.4"
}

variable "image_digest" {
  description = "sha256:<64 hex> image digest pin. Empty leaves the chart's tag; pin it before apply (scripts/cloud-smoke.sh prints it)."
  type        = string
  default     = ""

  validation {
    condition     = var.image_digest == "" || can(regex("^sha256:[0-9a-f]{64}$", var.image_digest))
    error_message = "image_digest must be empty or sha256:<64 lowercase hex>."
  }
}

variable "image_pull_policy" {
  description = "Image pull policy for the control-plane container."
  type        = string
  default     = "IfNotPresent"
}

variable "profile" {
  description = "\"enterprise\" enables the fail-closed organization policy lock; \"default\" leaves it off."
  type        = string
  default     = "enterprise"

  validation {
    condition     = contains(["enterprise", "default"], var.profile)
    error_message = "profile must be \"enterprise\" or \"default\"."
  }
}

variable "master_key" {
  description = "DIRGHA_MASTER_KEY value (64 hex chars, base64 of 32 bytes, or a passphrase). Sensitive: prefer existing_master_key_secret so the key never enters Terraform state."
  type        = string
  sensitive   = true
  default     = null
}

variable "master_key_secret_name" {
  description = "Name of the Kubernetes Secret holding the master key under key `master-key`."
  type        = string
  default     = "dirgha-master-key"
}

variable "existing_master_key_secret" {
  description = "Pre-created Secret name to read the master key from. Overrides master_key and skips Secret creation."
  type        = string
  default     = ""
}

variable "data_volume_size" {
  description = "Size of the /data PersistentVolumeClaim (EBS gp3)."
  type        = string
  default     = "20Gi"
}

variable "service_type" {
  description = "Kubernetes Service type for the control plane."
  type        = string
  default     = "ClusterIP"
}

variable "chart_path" {
  description = "Path to the Helm chart. Empty uses the repository's deploy/helm/dirgha next to this module."
  type        = string
  default     = ""
}

variable "helm_timeout_seconds" {
  description = "Timeout for the Helm release."
  type        = number
  default     = 600
}

variable "tags" {
  description = "Tags applied to the AWS resources created by the module."
  type        = map(string)
  default     = {}
}
