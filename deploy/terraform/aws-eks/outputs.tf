output "plan" {
  description = "What this module creates, in one map the root can print."
  value = {
    cluster_name  = module.eks.cluster_name
    region        = var.region
    namespace     = var.namespace
    release       = helm_release.dirgha.name
    channel       = helm_release.dirgha.chart
    chart_version = helm_release.dirgha.version
    image_digest  = var.image_digest
    profile       = var.profile
    storage_class = kubernetes_storage_class_v1.gp3.metadata[0].name
    control_plane = "port-forward svc/dirgha 4100:4100 in namespace ${var.namespace}; health at /api/health"
  }
}

output "cluster_name" {
  value = module.eks.cluster_name
}

output "cluster_endpoint" {
  value = module.eks.cluster_endpoint
}

output "namespace" {
  value = kubernetes_namespace_v1.dirgha.metadata[0].name
}

output "release_name" {
  value = helm_release.dirgha.name
}

output "update_kubeconfig" {
  value = "aws eks update-kubeconfig --name ${module.eks.cluster_name} --region ${var.region}"
}
