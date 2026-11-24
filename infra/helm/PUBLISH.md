# Publishing the signed OCI Helm chart

The chart source lives at [`infra/helm/dirgha-enterprise/`](../dirgha-enterprise/);
the packaged artifact is `dirgha-enterprise-<version>.tgz`. Publishing pushes it
to an OCI registry and signs it, so Terraform (`chart_verify = true`) and
`helm upgrade --verify` can reject tampered charts.

## Prerequisites

- `helm` 3.14+, `cosign` 2.x
- Push access to the target registry (GHCR: `GH_TOKEN`; private registry: registry login)
- The org's cosign signing key available locally (or in KMS/HashiCorp Vault)

## Steps (run where the key lives — not in CI without provenance)

```bash
cd infra/helm

# 1. Package (idempotent; run lint/template first)
helm lint dirgha-enterprise
helm package dirgha-enterprise -d .

# 2. Push to the OCI registry
REGISTRY=ghcr.io/dirgha-ai/charts
helm push dirgha-enterprise-2.0.2.tgz "oci://$REGISTRY"

# 3. Sign the pushed artifact (keyless, with OIDC provenance) ...
cosign sign "$REGISTRY/dirgha-enterprise:2.0.2"

#    ... or with a key file:
# cosign sign --key cosign.key "$REGISTRY/dirgha-enterprise:2.0.2"

# 4. Verify from a consumer's point of view
cosign verify \
  --certificate-identity-regexp '^https://github\.com/dirgha-ai/dirgha/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  "$REGISTRY/dirgha-enterprise:2.0.2"
```

For an air-gapped registry, use a key file and export the public key ring
(`cosign public-key --key cosign.key > charts-signing-keyring.pub`); consumers
point the Terraform module's `chart_keyring` at it.

## Terraform consumption

See [`infra/terraform/modules/dirgha-enterprise/`](../terraform/modules/dirgha-enterprise/)
(`chart_repository`, `chart_version`, `chart_verify`, `chart_keyring`) and the
ready-made air-gapped deployment in
[`infra/terraform/deployments/air-gapped/`](../terraform/deployments/air-gapped/).

`terraform validate` runs green locally; `terraform apply` is intentionally not
exercised in this workspace — it needs a real cluster and registry credentials.
