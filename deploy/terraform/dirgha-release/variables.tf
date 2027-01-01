variable "namespace" {
  description = "Kubernetes namespace for the Dirgha control plane + policy gate release."
  type        = string
  default     = "dirgha"

  validation {
    condition     = can(regex("^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$", var.namespace))
    error_message = "namespace must be a Kubernetes DNS label."
  }
}

variable "create_namespace" {
  description = "Create the namespace. Set false when it already exists (for example when a pre-created master-key Secret lives in it)."
  type        = bool
  default     = true
}

variable "release_name" {
  description = "Helm release name."
  type        = string
  default     = "dirgha"
}

variable "chart_path" {
  description = "Path to the Helm chart. Empty uses the repository's deploy/helm/dirgha next to this module."
  type        = string
  default     = ""
}

variable "image_repository" {
  description = "Control-plane image repository. The chart renders repository@sha256:... when image_digest is set."
  type        = string
  default     = "ghcr.io/dirgha/control-plane"
}

variable "image_tag" {
  description = "Image tag, used only when image_digest is empty."
  type        = string
  default     = "2.2.10"
}

variable "image_digest" {
  description = "sha256:<64 hex> image digest pin. Required: the release refuses to install without one (scripts/cloud-smoke.sh prints it)."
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

variable "service_type" {
  description = "Kubernetes Service type for the control plane."
  type        = string
  default     = "ClusterIP"
}

variable "data_volume_size" {
  description = "Size of the /data PersistentVolumeClaim."
  type        = string
  default     = "20Gi"
}

variable "storage_class_name" {
  description = "StorageClass the /data PersistentVolumeClaim uses. The module creates it."
  type        = string
  default     = "dirgha-gp3"
}

variable "storage_provisioner" {
  description = "CSI provisioner for the StorageClass (ebs.csi.aws.com on EKS, pd.csi.storage.gke.io on GKE, disk.csi.azure.com on AKS)."
  type        = string
  default     = "ebs.csi.aws.com"
}

variable "storage_parameters" {
  description = "Provisioner parameters for the StorageClass."
  type        = map(string)
  default = {
    type      = "gp3"
    encrypted = "true"
    fsType    = "ext4"
  }
}

variable "master_key" {
  description = "DIRGHA_MASTER_KEY value (64 hex chars, base64 of 32 bytes, or a passphrase). Sensitive: it lands in Terraform state; prefer existing_master_key_secret where the Secret can be created out of band."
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
  description = "Pre-created Secret name in var.namespace to read the master key from. Overrides master_key and skips Secret creation."
  type        = string
  default     = ""
}

variable "helm_timeout_seconds" {
  description = "Timeout for the Helm release."
  type        = number
  default     = 600
}
