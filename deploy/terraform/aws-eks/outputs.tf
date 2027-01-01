output "cluster_name" {
  description = "EKS cluster name."
  value       = module.eks.cluster_name
}

output "cluster_endpoint" {
  description = "EKS API endpoint, used by the root's kubernetes and helm providers."
  value       = module.eks.cluster_endpoint
}

output "cluster_certificate_authority_data" {
  description = "Base64 cluster CA certificate, used by the root's kubernetes and helm providers."
  value       = module.eks.cluster_certificate_authority_data
}

output "cluster_oidc_provider_arn" {
  description = "OIDC provider ARN of the cluster (IRSA)."
  value       = module.eks.oidc_provider_arn
}

output "region" {
  description = "Region the cluster was created in."
  value       = var.region
}

output "storage_provisioner" {
  description = "CSI provisioner backing the /data PersistentVolumeClaim on this cluster."
  value       = "ebs.csi.aws.com"
}
