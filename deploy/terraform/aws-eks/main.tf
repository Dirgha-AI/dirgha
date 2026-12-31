provider "aws" {
  region = var.region
}

locals {
  vpc_id             = var.create_vpc ? module.vpc[0].vpc_id : var.vpc_id
  private_subnet_ids = var.create_vpc ? module.vpc[0].private_subnets : var.private_subnet_ids

  chart_path = var.chart_path != "" ? var.chart_path : "${path.module}/../../helm/dirgha"
  master_key_secret = (
    var.existing_master_key_secret != "" ? var.existing_master_key_secret : var.master_key_secret_name
  )

  azs = var.create_vpc ? slice(data.aws_availability_zones.available[0].names, 0, 3) : []

  public_access_cidrs = var.cluster_endpoint_public_access ? var.cluster_endpoint_public_access_cidrs : []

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
      storageClass = kubernetes_storage_class_v1.gp3.metadata[0].name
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

data "aws_availability_zones" "available" {
  count = var.create_vpc ? 1 : 0
  state = "available"
}

resource "terraform_data" "guards" {
  input = var.cluster_name

  lifecycle {
    precondition {
      condition     = var.master_key != null || var.existing_master_key_secret != ""
      error_message = "Set master_key (64 hex chars, written to Terraform state) or existing_master_key_secret (a Secret already present in var.namespace); the chart fails closed without DIRGHA_MASTER_KEY."
    }

    precondition {
      condition     = !var.cluster_endpoint_public_access || length(var.cluster_endpoint_public_access_cidrs) > 0
      error_message = "cluster_endpoint_public_access = true requires explicit cluster_endpoint_public_access_cidrs; the module does not open the EKS API endpoint to 0.0.0.0/0 by default."
    }

    precondition {
      condition     = var.create_vpc || (var.vpc_id != "" && length(var.private_subnet_ids) > 0)
      error_message = "create_vpc = false requires vpc_id and private_subnet_ids."
    }
  }
}

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.13.0"
  count   = var.create_vpc ? 1 : 0

  name = "${var.cluster_name}-vpc"
  cidr = var.vpc_cidr
  azs  = local.azs

  private_subnets = [for i, az in local.azs : cidrsubnet(var.vpc_cidr, 4, i)]
  public_subnets  = [for i, az in local.azs : cidrsubnet(var.vpc_cidr, 4, i + 8)]

  enable_nat_gateway   = true
  single_nat_gateway   = var.single_nat_gateway
  enable_dns_hostnames = true

  map_public_ip_on_launch = false

  private_subnet_tags = {
    "kubernetes.io/role/internal-elb"           = "1"
    "kubernetes.io/cluster/${var.cluster_name}" = "shared"
  }
  public_subnet_tags = {
    "kubernetes.io/role/elb"                    = "1"
    "kubernetes.io/cluster/${var.cluster_name}" = "shared"
  }

  tags = var.tags
}

module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 20.24"

  cluster_name    = var.cluster_name
  cluster_version = var.kubernetes_version

  vpc_id     = local.vpc_id
  subnet_ids = local.private_subnet_ids

  cluster_endpoint_private_access      = true
  cluster_endpoint_public_access       = var.cluster_endpoint_public_access
  cluster_endpoint_public_access_cidrs = local.public_access_cidrs

  enable_irsa = true

  eks_managed_node_groups = {
    dirgha = {
      ami_type       = "AL2023_x86_64_STANDARD"
      instance_types = var.node_instance_types
      min_size       = var.node_min_size
      max_size       = var.node_max_size
      desired_size   = var.node_desired_size
      labels = {
        "app.kubernetes.io/part-of" = "dirgha"
      }
    }
  }

  tags = var.tags
}

module "ebs_csi_irsa" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
  version = "~> 5.48"

  role_name             = "${var.cluster_name}-ebs-csi"
  attach_ebs_csi_policy = true
  oidc_providers = {
    main = {
      provider_arn               = module.eks.oidc_provider_arn
      namespace_service_accounts = ["kube-system:ebs-csi-controller-sa"]
    }
  }

  tags = var.tags
}

resource "aws_eks_addon" "ebs_csi_driver" {
  cluster_name                = module.eks.cluster_name
  addon_name                  = "aws-ebs-csi-driver"
  service_account_role_arn    = module.ebs_csi_irsa.iam_role_arn
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "PRESERVE"
}

data "aws_eks_cluster_auth" "this" {
  name = module.eks.cluster_name
}

provider "kubernetes" {
  host                   = module.eks.cluster_endpoint
  cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)
  token                  = data.aws_eks_cluster_auth.this.token
}

provider "helm" {
  kubernetes {
    host                   = module.eks.cluster_endpoint
    cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)
    token                  = data.aws_eks_cluster_auth.this.token
  }
}

resource "kubernetes_namespace_v1" "dirgha" {
  metadata {
    name = var.namespace
    labels = {
      "app.kubernetes.io/part-of" = "dirgha"
    }
  }
}

resource "kubernetes_storage_class_v1" "gp3" {
  metadata {
    name = "${var.cluster_name}-gp3"
  }

  storage_provisioner    = "ebs.csi.aws.com"
  volume_binding_mode    = "WaitForFirstConsumer"
  allow_volume_expansion = true
  reclaim_policy         = "Retain"

  parameters = {
    type      = "gp3"
    encrypted = "true"
    fsType    = "ext4"
  }
}

resource "kubernetes_secret_v1" "master_key" {
  count = var.master_key != null && var.existing_master_key_secret == "" ? 1 : 0

  metadata {
    name      = var.master_key_secret_name
    namespace = kubernetes_namespace_v1.dirgha.metadata[0].name
  }

  type = "Opaque"
  data = {
    "master-key" = var.master_key
  }
}

resource "helm_release" "dirgha" {
  name       = "dirgha"
  namespace  = kubernetes_namespace_v1.dirgha.metadata[0].name
  chart      = local.chart_path
  timeout    = var.helm_timeout_seconds
  wait       = true
  atomic     = true
  values     = [yamlencode(local.values)]
  depends_on = [terraform_data.guards, aws_eks_addon.ebs_csi_driver, kubernetes_secret_v1.master_key]

  lifecycle {
    precondition {
      condition     = var.image_digest != "" || var.image_tag != ""
      error_message = "Set image_digest to pin the control-plane image."
    }
  }
}
