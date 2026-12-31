output "namespace" {
  description = "Namespace the release runs in."
  value       = var.namespace
}

output "release_name" {
  description = "Helm release name."
  value       = helm_release.dirgha.name
}

output "chart_path" {
  description = "Helm chart the release installed (local path or repository)."
  value       = local.chart_path
}

output "storage_class" {
  description = "StorageClass backing the /data PersistentVolumeClaim."
  value       = kubernetes_storage_class_v1.data.metadata[0].name
}

output "image_digest" {
  description = "Pinned control-plane image digest."
  value       = var.image_digest
}

output "profile" {
  description = "Policy profile (enterprise enables the fail-closed org policy lock)."
  value       = var.profile
}

output "control_plane" {
  description = "How to reach the control plane after apply."
  value       = "kubectl -n ${var.namespace} port-forward svc/${helm_release.dirgha.name} 4100:4100; health at http://127.0.0.1:4100/api/health"
}
