# Dirgha Enterprise Stack — Terraform Module
#
# Deploys the Dirgha enterprise sovereign stack (namespace with restricted
# pod security, immutable org-policy ConfigMap, hardened control-plane
# deployment, ClusterIP service, and the nightly Arniko SARIF audit CronJob)
# onto any Kubernetes cluster, cloud or air-gapped.
#
# Zero secrets are managed here: create the `dirgha-provider-secrets`
# Secret out of band (or External Secrets Operator / Vault) and reference
# it by name via `provider_secret_name`.

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    helm = {
      source  = "hashicorp/helm"
      version = ">= 2.12.0"
    }
  }
}

variable "chart_repository" {
  description = "OCI reference of the signed dirgha-enterprise chart, e.g. oci://ghcr.io/dirgha-ai/charts/dirgha-enterprise."
  type        = string
  default     = "oci://ghcr.io/dirgha-ai/charts/dirgha-enterprise"
}

variable "chart_version" {
  description = "Chart version to deploy. Pin for reproducibility."
  type        = string
  default     = "2.0.2"
}

variable "chart_verify" {
  description = "Verify the chart's cosign signature before applying (cosign must be on PATH)."
  type        = bool
  default     = true
}

variable "chart_keyring" {
  description = "Path to a keyring file containing the public keys used to verify the chart signature (helm verify). Empty disables explicit keyring selection."
  type        = string
  default     = ""
}

variable "namespace" {
  description = "Namespace for the Dirgha enterprise stack."
  type        = string
  default     = "dirgha-enterprise"
}

variable "control_plane_image" {
  description = "Container image for the Dirgha control plane."
  type        = string
  default     = "ghcr.io/dirgha-ai/dirgha-code:2.0.2"
}

variable "replicas" {
  description = "Number of control-plane replicas."
  type        = number
  default     = 2
}

variable "allowed_jurisdictions" {
  description = "Jurisdictions the org policy lock permits for compute."
  type        = list(string)
  default     = ["EU", "IN", "US"]
}

variable "max_gpu_budget_usd" {
  description = "Maximum GPU budget in USD per policy cycle."
  type        = number
  default     = 250
}

variable "audit_cron" {
  description = "Cron schedule for the nightly Arniko SARIF audit."
  type        = string
  default     = "0 2 * * *"
}

variable "provider_secret_name" {
  description = "Existing Kubernetes Secret holding provider API keys. Must be created out of band."
  type        = string
  default     = "dirgha-provider-secrets"
}

variable "values" {
  description = "Additional Helm values, applied last."
  type        = map(any)
  default     = {}
}

resource "helm_release" "dirgha_enterprise" {
  name             = "dirgha-enterprise"
  namespace        = var.namespace
  create_namespace = true
  repository       = var.chart_repository
  chart            = "dirgha-enterprise"
  version          = var.chart_version
  verify           = var.chart_verify
  keyring          = var.chart_keyring != "" ? var.chart_keyring : null

  values = [
    yamlencode(merge(
      {
        controlPlane = {
          image              = var.control_plane_image
          replicas           = var.replicas
          providerSecretName = var.provider_secret_name
        }
        orgPolicy = {
          locked               = true
          minLokahiMode        = "enforce"
          requireArniko        = true
          allowedJurisdictions = var.allowed_jurisdictions
          maxGpuBudgetUsd      = var.max_gpu_budget_usd
        }
        audit = {
          schedule = var.audit_cron
        }
      },
      var.values
    ))
  ]
}

output "release_name" {
  description = "Deployed Helm release name."
  value       = helm_release.dirgha_enterprise.name
}

output "release_namespace" {
  description = "Namespace the stack was deployed into."
  value       = helm_release.dirgha_enterprise.namespace
}

output "release_version" {
  description = "Deployed chart version."
  value       = var.chart_version
}
