# One VM, one command: the control plane with Docker Compose

This is the smallest deployment that is still real: one container, one host, a
SQLite database on a named volume, and one command to start it. It is for an
integrator who wants the control plane answering on `:4100` before deciding on a
cloud, and for a single-tenant install where one VM is the whole estate.

`docker-compose.yml` and `.env.example` are the two files here. Nothing else is
needed, and no secret is written to either.

## Prerequisites

- Docker Engine with the Compose v2 plugin (`docker compose version`). The file
  uses `name:` and `env_file`, both Compose v2 only.
- 2 vCPU and 2 GB RAM minimum, with a few GB of free disk for the image, the
  database and its backups. The image is distroless Node; there is no compiler,
  shell or package manager inside it to grow.
- An `openssl` binary somewhere to generate one key.

## Quickstart

```bash
cd deploy/compose

# 1. Take the template.
cp .env.example .env

# 2. Set the one required value. Prints 64 hex characters; paste after the `=`
#    on the DIRGHA_MASTER_KEY line of .env.
openssl rand -hex 32

# 3. Build and start.
docker compose up -d --build
```

`.env` is gitignored. If `DIRGHA_MASTER_KEY` is empty the container does not
start: it exits `78` (`EX_CONFIG`) with a line naming the variable, because
`docker-compose.yml` sets `DIRGHA_REQUIRE_DEPLOY_ENV=1`. That is the intended
failure — `docker compose logs control-plane` shows it.

The healthcheck runs every 30 s and `restart: unless-stopped` brings the
container back after a crash or a host reboot.

## Availability and scaling

This topology has **one active writer and no failover**. Process restart is not
high availability, and multiple active control-plane instances must not share
this SQLite database. The architectural decision and the requirements for a
future HA implementation are recorded in
[`docs/adr/0001-single-writer-sqlite.md`](../../docs/adr/0001-single-writer-sqlite.md).
Keep the backup schedule off-host; host or volume loss is not automatically
recoverable by this deployment.

## Verify

```bash
curl http://localhost:4100/api/v1/health
docker compose ps          # STATUS should read "healthy" after ~20 s
```

`/api/health` is the same handler under a shorter alias. Neither route needs a
credential; everything below it does.

## Authenticate a client

The API is the only interface in this topology (no console bundle is served), so
the first account, workspace and token are created with `curl`. The first account
you register becomes the owner of the workspace you create next.

```bash
# a. First account. Password: 10+ characters. Save the session cookie and note
#    the csrfToken in the response body.
curl -sS -c cookies.txt -X POST http://localhost:4100/api/v1/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"change-this-password"}'

# b. A workspace. Export the csrfToken from step (a) first.
CSRF='paste-csrfToken-here'
curl -sS -b cookies.txt -X POST http://localhost:4100/api/v1/workspaces \
  -H 'content-type: application/json' -H "x-dirgha-csrf: $CSRF" \
  -d '{"name":"Default"}'

# c. An API token for that workspace. Note the workspace id from step (b).
#    The `token` in the response starts with `drg_live_` and is shown once.
curl -sS -b cookies.txt -X POST http://localhost:4100/api/v1/tokens \
  -H 'content-type: application/json' -H "x-dirgha-csrf: $CSRF" \
  -d '{"workspaceId":"paste-workspace-id","name":"laptop"}'
```

With a token in hand, point the CLI at this deployment:

```bash
dirgha login --url http://localhost:4100 --token drg_live_...
dirgha doctor
dirgha status
```

`dirgha login` verifies the token against `GET /api/v1/auth/me` before writing
anything, and only then stores it in `~/.dirgha/control-plane.json`. A bad token
never lands on disk.

`dirgha doctor` reports the local environment (Node, SQLite, config, network) and
`dirgha status` prints the CLI's current login and configuration. Neither one
proves the control plane is reachable from that machine — the `curl` above and
the verification inside `dirgha login` are the checks that do. Delete
`cookies.txt` when you are done; it is a live session.

## Backup and restore

State lives in exactly one place: the `dirgha-data` volume, mounted at `/data`.
The database is SQLite with WAL, so copy it with the container stopped (or the
copy can miss a checkpoint). The volume's real Docker name is
`dirgha_dirgha-data` — Compose prefixes it with the project name (`dirgha`).

```bash
# Backup: stop the writer, archive the volume, start again.
docker compose stop control-plane
docker run --rm -v dirgha_dirgha-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/dirgha-data-$(date +%F).tar.gz -C /data .
docker compose start control-plane
```

Move that tarball off the host. A backup on the same disk as the database is not
a backup.

```bash
# Restore into a volume of the same name.
docker compose down                 # keeps the volume: do not add -v
docker volume rm dirgha_dirgha-data
docker run --rm -v dirgha_dirgha-data:/data -v "$PWD":/backup alpine sh -c \
  'tar xzf /backup/dirgha-data-<date>.tar.gz -C /data && chown -R 65532:65532 /data'
docker compose up -d
```

The `chown` matters: the container runs as uid `65532` and cannot write a
database owned by anyone else. `docker compose down -v` deletes the volume, and
with it the deployment's only copy of its data.

## Upgrade

```bash
git pull                      # or however the checkout is updated
docker compose build --pull   # rebuild from deploy/Dockerfile
docker compose up -d          # recreate; the volume is reused as-is
```

There is no registry image for this topology — the container is built from
`deploy/Dockerfile` in the checkout — so `docker compose pull` has nothing to
fetch. `--build --pull` refreshes the pinned base images instead.

Schema migrations run at startup against the existing file, so a downgrade is not
supported by this path: take a backup before an upgrade, and roll back by
restoring it. Pinning a digest is the reproducible option (`deploy/README.md`);
this file builds `dirgha/control-plane:local`.

## Limits

- **One host, no HA.** One replica, one SQLite writer, no failover and no leader
  election. If the host is lost, the deployment is down until the volume is
  restored somewhere else. `deploy/helm/` runs one replica on SQLite too;
  multiple replicas are not supported until the Postgres HA design lands
  (`docs/design/store-ha-design.md`, not implemented).
- **Plain HTTP on `:4100`.** `4100` is published on all host interfaces with no
  TLS and no authentication on the health routes. Put a reverse proxy (Caddy,
  nginx, Traefik) in front to terminate TLS, and when you do: set
  `OAUTH_REDIRECT_BASE` and `BILLING_PUBLIC_URL` to the https origin, set
  `CORS_ORIGIN` to the console origin, and set `DIRGHA_SECURE_COOKIES=1`. Better
  still, do not publish `4100` beyond the proxy — bind it to `127.0.0.1:4100`.
- **The master key is not rotatable in place.** It encrypts workspace signing
  keys; changing it makes the existing ones unreadable, with no recovery path
  short of restoring the volume. Treat a rotation as a migration: re-encrypt
  under the new key (or re-issue the signing keys) while the old key is still
  present, verify signing still works, and only then remove the old key.
- **No secret store.** `.env` is a plain file readable by anyone who can read the
  checkout, and it is not encrypted at rest. That is acceptable for a single-VM
  reference deployment and not for a shared host; the cloud and Helm paths inject
  the same key from Secrets Manager, Key Vault, Secret Manager or a Kubernetes
  Secret instead.
- **No inbound email, no Stripe/Razorpay webhooks** unless you configure them.
  Unset providers leave those features unconfigured rather than broken; see
  [`docs/deploy/env.md`](../../docs/deploy/env.md) for every variable.

## Where to go next

- [`../README.md`](../README.md) — the image contract, the cloud templates, the
  env contract.
- [`../helm/dirgha/README.md`](../helm/dirgha/README.md) — a non-root, read-only
  root filesystem chart when one VM is not enough.
