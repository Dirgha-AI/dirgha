output "cluster_name" {
  description = "GKE cluster name."
  value       = google_container_cluster.dirgha.name
}

output "cluster_endpoint" {
  description = "GKE API endpoint, used by the root's kubernetes and helm providers."
  value       = google_container_cluster.dirgha.endpoint
}

output "cluster_ca_certificate" {
  description = "Base64 cluster CA certificate, used by the root's kubernetes and helm providers."
  value       = google_container_cluster.dirgha.master_auth[0].cluster_ca_certificate
}

output "region" {
  description = "Region the cluster was created in."
  value       = var.region
}

output "project_id" {
  description = "GCP project the cluster lives in."
  value       = local.project_id
}

output "network" {
  description = "VPC network name."
  value       = local.network
}

output "subnetwork" {
  description = "Subnetwork name (carries the pods and services secondary ranges)."
  value       = local.subnetwork
}

output "node_service_account" {
  description = "Service account the GKE nodes run as."
  value       = google_service_account.node.email
}

output "master_key_secret_name" {
  description = "Secret Manager secret id holding the master key; the release stage reads it."
  value       = local.master_key_secret_name
}

output "storage_provisioner" {
  description = "CSI provisioner backing the /data PersistentVolumeClaim on this cluster."
  value       = "pd.csi.storage.gke.io"
}
