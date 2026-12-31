variable "cluster_name" {
  description = "EKS cluster name, also the prefix for the VPC and node group."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,31}[a-z0-9]$", var.cluster_name))
    error_message = "cluster_name must be 3-33 characters: lowercase letters, digits and dashes, starting with a letter."
  }
}

variable "region" {
  description = "Region reported in the outputs. The module declares no provider: its resources use the caller's `aws` provider region (the generated root sets `provider \"aws\" { region = var.region }`)."
  type        = string
  default     = "us-east-1"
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
  description = "Allowed CIDRs when cluster_endpoint_public_access is true. Required in that case; 0.0.0.0/0 is refused."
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

variable "tags" {
  description = "Tags applied to the AWS resources created by the module."
  type        = map(string)
  default     = {}
}
