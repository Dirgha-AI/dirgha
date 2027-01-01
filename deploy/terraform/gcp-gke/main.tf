# GKE cluster for Dirgha: VPC + private nodes + NAT, PD CSI driver, workload
# identity and the master key in Secret Manager. It installs nothing in the
# cluster: deploy/terraform/dirgha-release does that from the release root.

locals {
  project_id              = var.project_id != "" ? var.project_id : data.google_project.current.project_id
  network                 = var.create_network ? google_compute_network.dirgha[0].name : var.network
  subnetwork              = var.create_network ? google_compute_subnetwork.dirgha[0].name : var.subnetwork
  master_key_secret_name  = var.master_key_secret_name != "" ? var.master_key_secret_name : "${var.cluster_name}-dirgha-master-key"
  node_service_account_id = replace(substr("${var.cluster_name}-gke", 0, 30), "/-+$/", "")
  authorized_cidrs        = var.cluster_endpoint_public_access ? var.cluster_endpoint_public_access_cidrs : []
}

data "google_project" "current" {}

resource "terraform_data" "guards" {
  input = var.cluster_name

  lifecycle {
    precondition {
      condition     = var.create_network || (var.network != "" && var.subnetwork != "")
      error_message = "create_network = false requires network and subnetwork."
    }

    precondition {
      condition     = !var.cluster_endpoint_public_access || length(var.cluster_endpoint_public_access_cidrs) > 0
      error_message = "cluster_endpoint_public_access = true requires explicit cluster_endpoint_public_access_cidrs."
    }

    precondition {
      condition     = !contains(var.cluster_endpoint_public_access_cidrs, "0.0.0.0/0")
      error_message = "cluster_endpoint_public_access_cidrs must not include 0.0.0.0/0; list the operator CIDRs explicitly."
    }

    precondition {
      condition     = !var.create_master_key_secret || (var.master_key != null && var.master_key != "")
      error_message = "create_master_key_secret = true requires master_key (the value stored in Secret Manager); set create_master_key_secret = false to read a secret created out of band."
    }
  }
}

resource "google_compute_network" "dirgha" {
  count                   = var.create_network ? 1 : 0
  project                 = local.project_id
  name                    = "${var.cluster_name}-vpc"
  auto_create_subnetworks = false
  routing_mode            = "REGIONAL"
}

resource "google_compute_subnetwork" "dirgha" {
  count                    = var.create_network ? 1 : 0
  project                  = local.project_id
  name                     = "${var.cluster_name}-subnet"
  region                   = var.region
  network                  = google_compute_network.dirgha[0].id
  ip_cidr_range            = cidrsubnet(var.network_cidr, 4, 0)
  private_ip_google_access = true

  secondary_ip_range {
    range_name    = "pods"
    ip_cidr_range = cidrsubnet(var.network_cidr, 4, 1)
  }

  secondary_ip_range {
    range_name    = "services"
    ip_cidr_range = cidrsubnet(var.network_cidr, 4, 2)
  }
}

resource "google_compute_router" "dirgha" {
  count   = var.create_network ? 1 : 0
  project = local.project_id
  name    = "${var.cluster_name}-router"
  region  = var.region
  network = google_compute_network.dirgha[0].id
}

resource "google_compute_router_nat" "dirgha" {
  count                              = var.create_network ? 1 : 0
  project                            = local.project_id
  name                               = "${var.cluster_name}-nat"
  region                             = var.region
  router                             = google_compute_router.dirgha[0].name
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"

  log_config {
    enable = true
    filter = "ERRORS_ONLY"
  }
}

resource "google_service_account" "node" {
  project      = local.project_id
  account_id   = local.node_service_account_id
  display_name = "${var.cluster_name} GKE nodes"
}

resource "google_project_iam_member" "node" {
  for_each = toset([
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
    "roles/monitoring.viewer",
    "roles/stackdriver.resourceMetadata.writer",
    "roles/artifactregistry.reader",
  ])

  project = local.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.node.email}"
}

resource "google_container_cluster" "dirgha" {
  project  = local.project_id
  name     = var.cluster_name
  location = var.region

  network    = local.network
  subnetwork = local.subnetwork

  networking_mode          = "VPC_NATIVE"
  remove_default_node_pool = true
  initial_node_count       = 1
  deletion_protection      = var.deletion_protection

  min_master_version = var.kubernetes_version != "" ? var.kubernetes_version : null

  ip_allocation_policy {
    cluster_secondary_range_name  = "pods"
    services_secondary_range_name = "services"
  }

  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = !var.cluster_endpoint_public_access
    master_ipv4_cidr_block  = var.master_ipv4_cidr_block
  }

  master_authorized_networks_config {
    dynamic "cidr_blocks" {
      for_each = local.authorized_cidrs
      content {
        cidr_block   = cidr_blocks.value
        display_name = "operator"
      }
    }
  }

  release_channel {
    channel = var.release_channel
  }

  workload_identity_config {
    workload_pool = "${local.project_id}.svc.id.goog"
  }

  addons_config {
    gce_persistent_disk_csi_driver_config {
      enabled = true
    }
    http_load_balancing {
      disabled = false
    }
    horizontal_pod_autoscaling {
      disabled = false
    }
  }

  resource_labels = var.labels

  depends_on = [terraform_data.guards]
}

resource "google_container_node_pool" "dirgha" {
  project  = local.project_id
  name     = "dirgha"
  cluster  = google_container_cluster.dirgha.id
  location = var.region

  autoscaling {
    min_node_count = var.node_min_size
    max_node_count = var.node_max_size
  }

  management {
    auto_repair  = true
    auto_upgrade = true
  }

  node_config {
    machine_type    = var.node_machine_type
    disk_size_gb    = var.node_disk_size_gb
    disk_type       = "pd-balanced"
    image_type      = "COS_CONTAINERD"
    service_account = google_service_account.node.email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    labels          = { "app.kubernetes.io/part-of" = "dirgha" }
    metadata = {
      "disable-legacy-endpoints" = "true"
    }

    workload_metadata_config {
      mode = "GKE_METADATA"
    }

    shielded_instance_config {
      enable_secure_boot          = true
      enable_integrity_monitoring = true
    }
  }

  depends_on = [terraform_data.guards]
}

resource "google_secret_manager_secret" "master_key" {
  count     = var.create_master_key_secret ? 1 : 0
  project   = local.project_id
  secret_id = local.master_key_secret_name

  replication {
    auto {}
  }

  labels = var.labels
}

resource "google_secret_manager_secret_version" "master_key" {
  count       = var.create_master_key_secret ? 1 : 0
  secret      = google_secret_manager_secret.master_key[0].id
  secret_data = var.master_key
}

resource "google_secret_manager_secret_iam_member" "node" {
  project   = local.project_id
  secret_id = var.create_master_key_secret ? google_secret_manager_secret.master_key[0].secret_id : local.master_key_secret_name
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.node.email}"
}
