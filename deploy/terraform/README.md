# Terraform modules

The CLI entry point is `dirgha deploy --target <aws|gcp|azure|cerebrium>`.
The plan is in [`docs/deploy/multi-cloud.md`](../../docs/deploy/multi-cloud.md).

| Target | Module | Status |
|---|---|---|
| `aws` | [`aws-eks/`](aws-eks/README.md) | written; installs `deploy/helm/dirgha` |
| `gcp` | `gcp-gke/` | roadmap — the same chart, GKE + Filestore/Persistent Disk |
| `azure` | `azure-aks/` | roadmap — the same chart, AKS + Azure Files/Managed Disk |
| `cerebrium` | n/a (serverless adapter) | design: [`docs/deploy/cerebrium-adapter.md`](../../docs/deploy/cerebrium-adapter.md) |

Everything Kubernetes-shaped reuses the one Helm chart at
`deploy/helm/dirgha`: the control plane and the Lokahi policy gate ship in
the same release, with the organization policy lock mounted read-only when
the profile is `enterprise`. A new cloud module only has to produce a
cluster, a data StorageClass, the master-key Secret and the chart values.
