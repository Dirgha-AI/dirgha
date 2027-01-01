# Running Dirgha on a customer cloud

One image, three templates. The image is identical everywhere; only the way the
platform supplies a secret and a volume differs.

**Planner CLI:** `dirgha deploy --target aws|gcp|azure|cerebrium` plans a
self-hosted deployment and renders two Terraform stages:
[`terraform/aws-eks/`](terraform/aws-eks/README.md),
[`terraform/gcp-gke/`](terraform/gcp-gke/README.md) or
[`terraform/azure-aks/`](terraform/azure-aks/README.md) (cluster) in `cluster/`,
then [`terraform/dirgha-release/`](terraform/dirgha-release/README.md) (the
Helm chart) in `release/`; it never applies. Spec:
[`docs/deploy/multi-cloud.md`](../docs/deploy/multi-cloud.md); Cerebrium
serverless GPU adapter design:
[`docs/deploy/cerebrium-adapter.md`](../docs/deploy/cerebrium-adapter.md).

## The public site (dirgha.ai)

The public site is a Cloudflare Pages project (`dirgha-ai`, direct upload); the
tree at `/var/www/dirgha-web` on the host is the source copy Caddy serves
locally. [`site/deploy.sh`](site/deploy.sh) swaps a site tarball into that source
copy, publishes it to Pages with `--pages-upload` and verifies the routes the
public URL actually serves, rolling back by itself when a route fails. Runbook,
dry run and rollback drill are in [`site/README.md`](site/README.md).

## Single VM (Docker Compose)

For a first deployment on one host — a pilot, a trial, or a single-tenant
install — use [`compose/`](compose/README.md): one container, the database on a
named volume, and one required secret. It is a reference topology, not HA:
one replica, one writer, and the volume must be backed up on a schedule.

| | AWS | Azure | Google Cloud |
|---|---|---|---|
| Template | `aws/ecs-task-definition.json` | `azure/container-app.yaml` | `gcp/cloud-run.yaml` |
| Runs on | ECS on Fargate | Container Apps | Cloud Run |
| Secret | Secrets Manager, injected as `DIRGHA_MASTER_KEY` | Key Vault through the app identity | Secret Manager through the runtime service account |
| Durable `/data` | EFS access point | Azure Files share | Cloud Storage / Filestore mount |
| Trap | the EFS access point must grant uid/gid `65532:65532` | the share must be writable by uid `65532` | a plain in-memory volume is writable, but is lost on revision replacement |
| Health probe | task definition `healthCheck` | liveness + readiness HTTP probe | Cloud Run startup probe (this template adds none; add an HTTP `startupProbe` if you want one) |

## Build and pin

The image is built from `deploy/Dockerfile` with the repository root as context:

```bash
docker build -f deploy/Dockerfile -t dirgha/control-plane:2.2.10 .
```

Both base images are pinned by digest. Runtime base is
`gcr.io/distroless/nodejs22-debian12:nonroot` (Apache-2.0): no shell, no package
manager, uid `65532`, and one writable volume at `/data`. The image runs with a
read-only root in the smoke and in the AWS template.

`scripts/cloud-smoke.sh` builds that image and proves it starts, answers a real
request and refuses a bad environment. It needs no cloud credentials. It prints
the image digest on success:

```
image digest: sha256:...
```

Publish the image to your own registry (ECR, ACR, Artifact Registry or GHCR).
A registry does not change a content digest, so the value printed by the smoke
is the value to put in all three templates. All three carry the same place:

```
image: ghcr.io/dirgha/control-plane:2.2.10@sha256:REPLACE_WITH_IMAGE_DIGEST
```

`REPLACE_WITH_IMAGE_DIGEST` is deliberately not a valid digest so an unedited
template fails before a task starts. Replace it once, in all three files; the
smoke's template check asserts the three identical image references and refuses
a tag-only image.

### Published image, signature and SBOM

`.github/workflows/container-publish.yml` publishes
`ghcr.io/dirgha/control-plane` on a `v*` tag (or a manual dispatch with a tag).
The job fails closed unless the tag agrees with the release version vector —
`package.json`, `package-lock.json`, the built-in modules in
`modules.manifest.json`, the desktop version files, the Helm chart, the release
module's `image_tag` and the three cloud templates. Tags come from that vector:
`2.2.10`, `v2.2.10`, `2.2`, `latest` (stable releases only) and
`sha-<12>`. `scripts/publish-image.mjs` checks the same vector locally:

```bash
node scripts/publish-image.mjs --dry-run        # vector, tags, publish commands
node scripts/publish-image.mjs --expect-tag v2.2.10
node scripts/publish-image.mjs --push --sbom sbom.cdx.json   # needs docker + cosign
```

The workflow pushes the digest, signs it keyless with cosign (OIDC), attaches a
CycloneDX SBOM attestation and a SLSA build provenance attestation, verifies
all three, and writes `image-digest.json` (repository, digest, tags, version,
commit) to the run summary and artifacts. Pin the digest it reports:

```bash
cosign verify ghcr.io/dirgha/control-plane@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/Dirgha-AI/dirgha/\.github/workflows/container-publish\.yml@refs/(tags|heads)/.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
cosign verify-attestation --type cyclonedx ghcr.io/dirgha/control-plane@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/Dirgha-AI/dirgha/\.github/workflows/container-publish\.yml@refs/(tags|heads)/.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify oci://ghcr.io/dirgha/control-plane@sha256:<digest> --repo Dirgha-AI/dirgha
```

## Where the two clouds differ

- **AWS** needs an execution role for Secrets Manager and CloudWatch, a task role
  for EFS, and an EFS access point whose POSIX user and group are `65532`. The
  task definition sets `readonlyRootFilesystem: true` and gives `/tmp` a tmpfs.
- **Azure** needs a system-assigned identity with `Key Vault Secrets User` on the
  vault. Container Apps does not expose a read-only-root flag; the image is
  read-only-friendly regardless because it writes only to `/data`.
- **Google Cloud** needs the runtime service account to have
  `roles/secretmanager.secretAccessor`. Keep `maxScale` at `1`: SQLite has one
  writer. A Cloud Run in-memory volume is fine for a smoke but is not a durable
  database.

## Environment contract

Every variable, its default, whether it is required and whether it is a secret
is in [`docs/deploy/env.md`](../docs/deploy/env.md). The image sets
`DIRGHA_REQUIRE_DEPLOY_ENV=1`, so a missing `DIRGHA_MASTER_KEY` or a relative
`DIRGHA_DB_PATH` stops the container with exit code `78` and a line naming the
variable, instead of failing on the first request.

## Kubernetes (Helm)

`helm/dirgha/` is a packaged, non-root Helm chart for running the same image
in your own VPC (EKS / GKE / AKS / air-gapped on-prem). Safe enterprise
defaults: `runAsNonRoot` with uid `10001`, read-only root filesystem, all
capabilities dropped, probes on `/api/health`, a NetworkPolicy, and the
organization policy lock mountable read-only at `/etc/dirgha/policy.json`:

```bash
helm install dirgha deploy/helm/dirgha \
  --namespace dirgha --create-namespace \
  --set image.digest=sha256:<digest>

# Enterprise overlay (non-HA: one replica on SQLite, OIDC + SCIM secret refs,
# stricter NetworkPolicy egress, ServiceMonitor):
helm install dirgha deploy/helm/dirgha \
  --namespace dirgha --create-namespace \
  -f deploy/helm/dirgha/values-enterprise.yaml \
  --set image.digest=sha256:<digest>
```

The chart runs one replica. SQLite is the default store; set
`database.type: postgres` and `database.existingSecret` (a Secret holding the
`postgres://` DSN under `database.key`, default `url`) to use an external
Postgres database instead — the chart injects `DIRGHA_DATABASE_URL` from that
Secret and refuses to render Postgres without it. Postgres is a
single-connection store with no HA; the chart rejects `replicaCount > 1` until
the HA design lands (`docs/design/store-ha-design.md`). The control plane fails
closed at startup when the configured Postgres database is unreachable.

Pin `image.digest` (the value printed by `scripts/cloud-smoke.sh`) for any
real deployment, create the referenced Secrets (master key) in the target
namespace, and make sure the `/data` volume is writable by uid/gid `10001` —
the same ownership trap as the EFS access point above. See
`helm/dirgha/README.md` for the chart's values contract.

## What is not claimed

No cloud is claimed supported without `scripts/cloud-smoke.sh` passing locally
on the same image. Publishing happens only through the `container-publish.yml`
release workflow (a manual `--push` needs registry credentials); the CLI never
creates a cloud account or applies a template.

The image carries the control-plane module graph, not the CLI build: ACP
requests that load `dist/safety/*.js` from `DIRGHA_CLI_ROOT` report
`AcpEngineUnavailable` unless a CLI build is mounted and `DIRGHA_CLI_ROOT`
points at it.
