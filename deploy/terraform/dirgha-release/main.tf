# The Dirgha release: namespace, /data StorageClass, master-key Secret and the
# deploy/helm/dirgha release (control plane + fail-closed Lokahi policy gate).
# Providers are inherited from the root: this module declares none, so the root
# can configure kubernetes/helm from its cluster module's outputs.

locals {
  chart_path = var.chart_path != "" ? var.chart_path : "${path.module}/../../helm/dirgha"
  master_key_secret = (
    var.existing_master_key_secret != "" ? var.existing_master_key_secret : var.master_key_secret_name
  )

  values = {
    replicaCount = 1
    image = {
      repository = var.image_repository
      tag        = var.image_tag
      digest     = trimspace(var.image_digest)
      pullPolicy = var.image_pull_policy
    }
    service = {
      type = var.service_type
    }
    persistence = {
      enabled      = true
      size         = var.data_volume_size
      storageClass = var.storage_class_name
    }
    secrets = {
      create = false
      masterKey = {
        secretName = local.master_key_secret
        key        = "master-key"
      }
    }
    orgPolicyLock = {
      enabled = var.profile == "enterprise"
      policy = {
        locked  = var.profile == "enterprise"
        profile = var.profile == "enterprise" ? "enterprise" : "developer"
        lokahi = {
          mode       = var.profile == "enterprise" ? "enforce" : "off"
          failClosed = var.profile == "enterprise"
        }
      }
    }
    networkPolicy = { enabled = true }
  }
}

resource "terraform_data" "guards" {
  input = var.release_name

  lifecycle {
    precondition {
      condition     = var.master_key != null || var.existing_master_key_secret != ""
      error_message = "Set master_key (64 hex chars, written to Terraform state) or existing_master_key_secret (a Secret already present in var.namespace); the chart fails closed without DIRGHA_MASTER_KEY."
    }

    precondition {
      condition     = var.image_digest != ""
      error_message = "Set image_digest to pin the control-plane image (scripts/cloud-smoke.sh prints the digest)."
    }
  }
}

resource "kubernetes_namespace_v1" "dirgha" {
  count = var.create_namespace ? 1 : 0

  metadata {
    name = var.namespace
    labels = {
      "app.kubernetes.io/part-of" = "dirgha"
    }
  }
}

resource "kubernetes_storage_class_v1" "data" {
  metadata {
    name = var.storage_class_name
  }

  storage_provisioner    = var.storage_provisioner
  volume_binding_mode    = "WaitForFirstConsumer"
  allow_volume_expansion = true
  reclaim_policy         = "Retain"

  parameters = var.storage_parameters
}

resource "kubernetes_secret_v1" "master_key" {
  count = var.master_key != null && var.existing_master_key_secret == "" ? 1 : 0

  metadata {
    name      = var.master_key_secret_name
    namespace = var.namespace
  }

  type = "Opaque"
  data = {
    "master-key" = var.master_key
  }

  depends_on = [kubernetes_namespace_v1.dirgha]
}

resource "helm_release" "dirgha" {
  name      = var.release_name
  namespace = var.namespace
  chart     = local.chart_path
  timeout   = var.helm_timeout_seconds
  wait      = true
  atomic    = true
  values    = [yamlencode(local.values)]

  depends_on = [
    terraform_data.guards,
    kubernetes_namespace_v1.dirgha,
    kubernetes_secret_v1.master_key,
    kubernetes_storage_class_v1.data,
  ]
}
