# Air-gapped / on-prem example: deploy the module against an existing
# cluster context, with the chart pulled from a private OCI registry.

module "dirgha_enterprise" {
  source = "../../modules/dirgha-enterprise"

  chart_repository     = "oci://registry.internal.example.com/dirgha/charts/dirgha-enterprise"
  chart_version        = "2.0.2"
  chart_verify         = true
  chart_keyring        = "/etc/dirgha/charts-signing-keyring.gpg"
  control_plane_image  = "registry.internal.example.com/dirgha/dirgha-code:2.0.2"
  allowed_jurisdictions = ["IN", "EU"]
  max_gpu_budget_usd   = 500
}

output "release_name" {
  value = module.dirgha_enterprise.release_name
}

output "release_namespace" {
  value = module.dirgha_enterprise.release_namespace
}
