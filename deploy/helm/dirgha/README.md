# Dirgha control plane Helm chart

Production-grade, non-root Helm chart for running the Dirgha control plane
in your own VPC (EKS / GKE / AKS / air-gapped on-prem). This is the packaged
enterprise deployment described in `docs/ENTERPRISE_STACK.md`; it follows
the standard Helm community chart pattern — no deployment framework is built
here, only Dirgha-specific values, the organization-policy-lock mount, and
the security defaults.

## Install

Pin the image by digest first (the digest printed by
`scripts/cloud-smoke.sh`; see `deploy/README.md`), create the referenced
Secrets in the target namespace, then:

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

## Store: SQLite default or opt-in Postgres, single replica (non-HA)

The chart runs one replica. SQLite (`node:sqlite`, one active writer) is the
default on the `/data` volume. Postgres is opt-in:

```bash
kubectl create secret generic dirgha-postgres --from-literal=url='postgres://user:pass@db:5432/dirgha'
helm install dirgha deploy/helm/dirgha --namespace dirgha --create-namespace \
  --set image.digest=sha256:<digest> \
  --set database.type=postgres \
  --set database.existingSecret=dirgha-postgres \
  --set database.key=url
```

The chart injects the DSN as `DIRGHA_DATABASE_URL` from the Secret and refuses
to render `database.type: postgres` without `database.existingSecret`. The
control plane fails closed at startup if the database is unreachable. Postgres
still holds one connection per process, so the chart rejects
`replicaCount > 1` and `hpa.enabled` with `maxReplicas > 1` at render time:
scaling replicas is not high availability. A Postgres deployment must allow
egress from the pod to the database host (see `networkPolicy.egress` in
`values-enterprise.yaml`). The enterprise overlay is a non-HA overlay
(OIDC/SCIM secret references, stricter egress, ServiceMonitor, org policy
lock). HA is roadmap only — see `docs/design/store-ha-design.md`.

## Security defaults (`values.yaml`)

- Non-root: `runAsNonRoot: true`, `runAsUser: 10001`, `fsGroup: 10001`.
- `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`,
  `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`.
- Probes on `/api/health` (liveness, readiness, startup).
- `networkPolicy.enabled: true` — deny-by-default posture with DNS egress
  in the default values; the enterprise overlay narrows egress further.
- Secrets are referenced by name only (master key, OIDC/SCIM credentials);
  values never live in this chart.
- The `/data` volume must be writable by uid/gid `10001` (grant the PVC /
  storage class accordingly, or set the ids to `65532` to match the image
  staging in `deploy/Dockerfile`).

## Organization policy lock

Set `orgPolicyLock.enabled: true` and the chart renders a ConfigMap mounted
read-only at `/etc/dirgha/policy.json` (`DIRGHA_ORG_POLICY` points at it).
With `orgPolicyLock.policy` empty the file is `{}`; supply the locked
enterprise profile JSON from your own values file. Alternatively set
`orgPolicyLock.configMapName` to mount an externally managed ConfigMap.

## Templates

`deployment`, `service`, `ingress`, `configmap-policy-lock`, `pvc`,
`secret` (opt-in), `serviceaccount`, `hpa`, `pdb`, `networkpolicy`,
`servicemonitor`, `NOTES.txt`, plus `_helpers.tpl`.
