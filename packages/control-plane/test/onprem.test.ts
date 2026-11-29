/**
 * On-prem packaging: Dockerfile.console and docker-compose.onprem.yml.
 *
 * There is no Docker daemon on the machine these tests were written on, so the
 * image build itself is not exercised. What this file does prove is that the
 * two files exist, are shaped correctly, pin the same runtime and port the code
 * uses, mount the database on a volume, run unprivileged, and carry no secret
 * value — every credential is an environment pass-through.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dockerfile = readFileSync(join(packageRoot, "Dockerfile.console"), "utf8");
const compose = readFileSync(join(packageRoot, "docker-compose.onprem.yml"), "utf8");

describe("Dockerfile.console", () => {
  it("is a multi-stage build on node:22-alpine", () => {
    const stages = [...dockerfile.matchAll(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/gim)].map((match) => ({
      image: match[1],
      name: match[2],
    }));
    assert.ok(stages.length >= 2, "expected at least a build and a runtime stage");
    for (const stage of stages) assert.equal(stage.image, "node:22-alpine");
    assert.deepEqual(
      stages.map((stage) => stage.name),
      ["build", "runtime"],
    );
  });

  it("runs the production server unprivileged on 4100 and health-checks /health", () => {
    assert.match(dockerfile, /^USER node$/m, "the runtime must not be root");
    assert.doesNotMatch(dockerfile, /^USER root$/m);
    assert.match(dockerfile, /^EXPOSE 4100$/m);
    assert.match(dockerfile, /^HEALTHCHECK .*$/m);
    assert.match(dockerfile, /\/api\/v1\/health/, "the healthcheck hits the real liveness route");
    assert.match(dockerfile, /^CMD \["node",.*"src\/server\.ts"\]$/m);
    assert.match(dockerfile, /ENV NODE_ENV=production/);
    assert.match(dockerfile, /DIRGHA_DB_PATH=\/data\/dirgha\.db/);
  });

  it("bakes in no credential and copies no env file", () => {
    assert.doesNotMatch(dockerfile, /COPY\s+[^\n]*\.env/);
    assert.doesNotMatch(dockerfile, /(CLIENT_SECRET|MASTER_KEY|RESEND_API_KEY)\s*=\s*\S+/);
  });
});

describe("docker-compose.onprem.yml", () => {
  it("publishes 4100 and mounts a named volume at /data", () => {
    assert.match(compose, /\n {2}control-plane:\n/);
    assert.match(compose, /\n {4}ports:\n {6}- "4100:4100"\n/, "the API port is published");
    assert.match(compose, /\n {4}volumes:\n {6}- dirgha-data:\/data\n/, "the data volume is mounted at /data");
    assert.match(compose, /\nvolumes:\n {2}dirgha-data:\n?$/, "the volume is declared");
    assert.match(compose, /\n {6}DIRGHA_DB_PATH: \/data\/dirgha\.db\n/, "SQLite lives on the volume");
  });

  it("does not use tabs, which YAML forbids for indentation", () => {
    assert.doesNotMatch(compose, /\t/);
  });

  it("passes every credential through from the environment with no value baked in", () => {
    for (const key of [
      "DIRGHA_MASTER_KEY",
      "RESEND_API_KEY",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "OAUTH_REDIRECT_BASE",
    ]) {
      const line = compose.split(/\r?\n/).find((candidate) => candidate.trim().startsWith(`${key}:`));
      assert.ok(line, `${key} is not passed to the container`);
      assert.match(
        line as string,
        new RegExp(`^\\s+${key}: \\$\\{${key}:-\\}$`),
        `${key} must interpolate from the environment, never carry a value`,
      );
    }
  });

  it("builds the image from Dockerfile.console in this directory", () => {
    assert.match(compose, /dockerfile: Dockerfile\.console/);
    assert.match(compose, /context: \./);
  });
});
