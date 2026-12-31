# Control-plane air-gap bundle

This directory documents the offline deployment artifact built by
`scripts/build-airgap-bundle.mjs`. The bundle contains source, lockfiles and
deployment files, not a running service or an executed air-gap installation.
Building and verifying a bundle does **not** prove that it has been installed on
an isolated host.

## What is inside

One gzip-compressed tar archive with the fixed top-level directory
`dirgha-airgap/`:

- root `package.json` and `package-lock.json`;
- `packages/control-plane/package.json`, `package-lock.json` and `src/`;
- the modules the control plane imports by repository path:
  `packages/integrations/src/{audit,events,vault}.mjs`, `src/spend/` and
  `src/evidence/canonical.ts` (the same closure `deploy/Dockerfile` copies);
- `deploy/Dockerfile` and `deploy/compose/docker-compose.yml`;
- `deploy/airgap/.env.example` and this guide;
- `scripts/build-airgap-bundle.mjs` and `scripts/verify-airgap-bundle.mjs`;
- `manifest.json`: artifact schema, root version, full source commit, recorded
  image platform, dirty state, image status, and sorted file sizes/modes/SHA-256
  digests;
- `SHA256SUMS.txt`: every payload file and the manifest, in sorted order;
- optionally `images/dirgha-control-plane.tar`, produced by `docker save`.

Only the two scripts have executable tar modes. There are no symlinks. The
source bundle uses fixed tar metadata, sorted entries and a timestamp-free gzip
header: identical inputs and overrides produce identical source-bundle bytes.
`docker save` metadata is not guaranteed byte-reproducible.

**Exclusion rule:** the builder copies an explicit allowlist. It refuses
`.env` (other than `.env.example`), private keys, certificate/key-store files,
databases, `data/`, `.dirgha/`, `.git/`, `node_modules/`, special files and
symlinks encountered in that allowlist. It never packages `~/.dirgha` or your
working `.env`. If a prohibited path is encountered, the build fails rather than
silently shipping it. Generated bundles and `.env` files belong outside version
control.

## Create the bundle online

Prerequisites: Node.js 22+, Git (recommended for commit provenance), and enough
disk for the archive. Docker is optional. From a checkout:

```bash
node scripts/build-airgap-bundle.mjs
node scripts/verify-airgap-bundle.mjs \
  --bundle artifacts/airgap/dirgha-control-plane-2.1.15-linux-amd64.tar.gz
```

Use the version printed by the builder rather than assuming the example name.
For a release build, also pass `--version X.Y.Z --commit <full-sha> --platform
linux/amd64` to make the provenance explicit; the version must match the root
`package.json`. `--include-image` changes the optional image from best-effort to
mandatory. `--no-image` skips the Docker probe entirely for a source-only build.

To include an image, first build it on the connected machine with the repository
root as context:

```bash
docker build -f deploy/Dockerfile -t dirgha/control-plane:local .
node scripts/build-airgap-bundle.mjs --include-image
```

The builder probes the local Docker daemon and that exact tag. If either is
unavailable, the default bundle is still created with
`"image": {"payload": "not-included", ...}` and a reason. It never pulls or
builds an image and never contacts a registry. `--image-tag` selects a different
local tag. The recorded `platform` is the intended target; when an image is
included, verify its `image.architecture` in the manifest matches your host.

## Transfer and verify on the isolated host

Prerequisites on the host: Docker Engine with Compose v2, a tar implementation,
and Node.js 22+ for verification. A CLI client with `dirgha login --server` is
also needed on the operator machine; the CLI package itself is not in this
bundle.

Transfer both the archive and its expected version/commit over your approved
removable-media process. On the isolated host:

```bash
sha256sum dirgha-control-plane-2.1.15-linux-amd64.tar.gz
node scripts/verify-airgap-bundle.mjs \
  --bundle dirgha-control-plane-2.1.15-linux-amd64.tar.gz \
  --version 2.1.15 --commit <full-sha> --platform linux/amd64
mkdir -p dirgha-airgap-install
tar -xzf dirgha-control-plane-2.1.15-linux-amd64.tar.gz \
  -C dirgha-airgap-install
cd dirgha-airgap-install/dirgha-airgap
```

The verifier returns **0** for valid, **1** for invalid, and **2** for a missing
input. It validates before extraction: every digest, manifest version/commit,
required file, lockfile, size, mode, sorted manifest order, and exact file
coverage are checked. Traversal paths, links, extra files and unexpected
executables are rejected. Re-run the embedded verifier after extraction if
desired:

```bash
node scripts/verify-airgap-bundle.mjs --bundle ../dirgha-control-plane-2.1.15-linux-amd64.tar.gz
```

Checksums detect corruption and tampering relative to a trusted copy; they do
not establish who signed the archive. Obtain the expected version/commit through
a separate trusted channel.

## Load the image and start Compose

If `manifest.json` says `image.payload` is `included`, load the saved image
**before** disconnecting, or transfer it to the isolated host:

```bash
docker load -i images/dirgha-control-plane.tar
docker image inspect dirgha/control-plane:local
```

The Compose file uses that local tag. Do not add `--build`.

If the payload is `not-included`, an offline source tree alone is **not** a
runnable offline installation: the Dockerfile's base images and npm dependencies
must already be cached, and `npm ci` still needs a populated npm cache. Prefer
building and saving the image on a connected staging machine, then load it on
the isolated host. Building from source offline is possible only when the pinned
base images and every locked dependency are present in the local caches; the
bundle does not vendor those caches or base images.

Configure and start:

```bash
cp deploy/airgap/.env.example deploy/compose/.env
# Edit deploy/compose/.env and set DIRGHA_MASTER_KEY (openssl rand -hex 32).
docker compose -f deploy/compose/docker-compose.yml up -d --no-build --pull never
```

Compose resolves `env_file: .env` relative to `deploy/compose/`, which is why the
copy goes there. Keep the real `.env` on the host, not in the transfer archive.
Never reuse the empty example key.

## Health check and client login

```bash
docker compose -f deploy/compose/docker-compose.yml ps
curl --fail --silent --show-error http://localhost:4100/api/v1/health
```

Wait for the container to report `healthy`. On a machine with the Dirgha CLI,
create the first account/token using the procedure in
`deploy/compose/README.md`, then authenticate against the isolated server:

```bash
dirgha login --server http://localhost:4100 --token drg_live_...
dirgha status
```

`dirgha login` verifies the token before saving its local login. The CLI stores
that login in `~/.dirgha/`; neither that directory nor any `.env` belongs in a
bundle.

## Offline update

1. Build and verify the next bundle on the connected staging machine. Include
   its image if using the image path.
2. Stop writers and back up the SQLite volume before an update. The authoritative
   backup/restore commands are in `deploy/compose/README.md`; a database copied
   while SQLite is writing may miss a WAL checkpoint.
3. Transfer and verify the new archive on the isolated host. Check the manifest's
   version, commit and platform. Never reuse the old verification result.
4. Extract into a **new** directory. Transfer the existing real
   `deploy/compose/.env` through your approved secret-handling process; do not
   copy it from or into a bundle.
5. From the new directory, run `docker compose -f deploy/compose/docker-compose.yml
   down` to stop the old containers without deleting the named volume, load the
   new image if included, then run the same `up -d --no-build --pull never`.
6. Repeat the health check and a CLI login check. Retain the previous bundle,
   image and database backup. Roll back by restoring the backup into a clean
   volume and starting the previous image; do not assume a schema downgrade is
   safe.

## Limits

- **One VM, one writer.** Compose uses SQLite on a named volume; there is no HA,
  failover, secret manager, automatic backup or TLS termination.
- **No isolated-host installation claim.** Local builder/verifier evidence does
  not prove an image build, image load, Compose start, login or health check on
  an isolated network. Run those steps on the target host and record them.
- **Optional image.** `not-included` requires separately staged base images,
  npm dependencies or, preferably, a saved image. The source bundle is not a
  substitute for an offline registry/cache.
- **Integrity is not authenticity.** SHA-256 protects against accidental changes
  and corruption; sign the archive through your release process if provenance
  against a malicious supplier is required.
- **Architecture matters.** The default platform label is `linux/amd64`. An
  included image must match the target CPU/OS; the verifier does not emulate or
  execute it.
- **No CLI, cloud templates or console bundle.** This artifact deploys the
  control-plane API only. Install the CLI separately and use your own reverse
  proxy, identity provider and secrets management as required.
