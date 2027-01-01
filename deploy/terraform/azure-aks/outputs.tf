output "cluster_name" {
  description = "AKS cluster name."
  value       = azurerm_kubernetes_cluster.dirgha.name
}

output "cluster_endpoint" {
  description = "AKS API server FQDN, used by the root's kubernetes and helm providers."
  value       = azurerm_kubernetes_cluster.dirgha.fqdn
}

output "resource_group_name" {
  description = "Resource group the cluster lives in."
  value       = local.resource_group_name
}

output "location" {
  description = "Azure region the cluster was created in."
  value       = var.location
}

output "subscription_id" {
  description = "Azure subscription the cluster lives in."
  value       = data.azurerm_client_config.current.subscription_id
}

output "key_vault_name" {
  description = "Key Vault holding the master key; the release stage reads it."
  value       = azurerm_key_vault.dirgha.name
}

output "key_vault_id" {
  description = "Resource id of the Key Vault holding the master key."
  value       = azurerm_key_vault.dirgha.id
}

output "kubelet_identity_object_id" {
  description = "Object id of the kubelet identity (Key Vault Secrets User)."
  value       = azurerm_kubernetes_cluster.dirgha.kubelet_identity[0].object_id
}

output "master_key_secret_name" {
  description = "Key Vault secret name holding the master key; the release stage reads it."
  value       = local.master_key_secret_name
}

output "storage_provisioner" {
  description = "CSI provisioner backing the /data PersistentVolumeClaim on this cluster."
  value       = "disk.csi.azure.com"
}
