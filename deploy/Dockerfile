# syntax=docker/dockerfile:1.7
#
# The cloud image for the Dirgha Control Plane.
#
# One image runs on AWS Fargate, Azure Container Apps and Google Cloud Run; the
# only differences are the templates in deploy/aws, deploy/azure and deploy/gcp.
#
# Integrating instead of building:
#   - Runtime base is GoogleContainerTools/distroless (`nodejs22-debian12:nonroot`,
#     Apache-2.0). It is maintained, has no package manager and no shell, and
#     already runs as uid 65532. We do not build or CVE-patch a Node rootfs.
#   - The build stage is the official Node image, pinned by digest. It exists only
#     to install the pinned runtime dependencies and to load the module graph.
#   - HEALTHCHECK is Docker's own probe against the app's real liveness route.
#
# The final layer has no compiler, no npm, no apt and no shell. `USER` is
# numeric so the runtime does not depend on /etc/passwd. The only writable path
# the app needs is the /data volume.
#
# The repository layout is preserved under /app: the control plane imports
# packages/integrations and the spend/evidence modules by their repository
# paths (`../../../integrations/...`, `../../../../src/...`), so flattening
# the package into /app would break the module graph at build time.

ARG BUILD_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e

FROM ${BUILD_IMAGE} AS build
WORKDIR /app
ENV NODE_ENV=production

# `npm ci` (not install) and `--ignore-scripts` are the supply-chain contract.
# The lockfile is the only thing that decides what lands in the image.
COPY packages/control-plane/package.json packages/control-plane/package-lock.json ./packages/control-plane/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --prefix packages/control-plane

COPY packages/control-plane/src ./packages/control-plane/src
# The runtime import closure outside packages/control-plane: integrations
# events/audit/vault, the spend ledger + policy, and the canonical JSON helper.
COPY packages/integrations/src ./packages/integrations/src
COPY src/spend ./src/spend
COPY src/evidence/canonical.ts ./src/evidence/canonical.ts

# Fail the build, not the first request: load the whole module graph with the
# same flags the runtime uses.
RUN node --experimental-sqlite --experimental-strip-types \
      -e "import('./packages/control-plane/src/routes.ts').then(() => console.log('module graph loads'))"

# /data is staged here so the final COPY can carry its ownership. A named volume
# created from this image inherits the 65532:65532 owner, which is what makes a
# non-root container able to write SQLite's database, WAL and SHM files.
RUN install -d -o 65532 -g 65532 -m 0770 /data

FROM ${RUNTIME_IMAGE} AS runtime

LABEL org.opencontainers.image.title="Dirgha Control Plane" \
      org.opencontainers.image.description="Self-hosted Dirgha control plane API" \
      org.opencontainers.image.licenses="Apache-2.0"

# Config is entirely from the environment. These are the documented defaults,
# not secrets; every credential comes from the orchestrator.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4100 \
    DIRGHA_DB_PATH=/data/dirgha.db \
    DIRGHA_REQUIRE_DEPLOY_ENV=1

WORKDIR /app

COPY --from=build --chown=65532:65532 /app/packages/control-plane/node_modules ./packages/control-plane/node_modules
COPY --from=build --chown=65532:65532 /app/packages/control-plane/package.json ./packages/control-plane/package.json
COPY --from=build --chown=65532:65532 /app/packages/control-plane/src ./packages/control-plane/src
COPY --from=build --chown=65532:65532 /app/packages/integrations/src ./packages/integrations/src
COPY --from=build --chown=65532:65532 /app/src ./src
COPY --from=build --chown=65532:65532 /data /data

# Distroless defines the `nonroot` user, but a numeric uid keeps the image
# runnable under orchestrators that rewrite /etc/passwd or mount it read-only.
USER 65532:65532

EXPOSE 4100
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 4100) + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Distroless already sets ENTRYPOINT ["/nodejs/bin/node"]; restating it keeps the
# flags next to the code they run when this file is read without the base.
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["--experimental-sqlite", "--experimental-strip-types", "packages/control-plane/src/server.ts"]
