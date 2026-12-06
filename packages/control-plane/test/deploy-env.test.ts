/**
 * The deploy-time environment contract.
 *
 * `loadConfig` has a safe default for every value so a developer checkout runs
 * with no env file. A cloud task cannot afford that: a relative database path
 * or a missing master key fails on the first request, after the healthcheck has
 * already passed. These tests pin the startup refusal instead: one named line
 * per bad variable and exit code 78, before a socket is opened.
 */

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { deployEnvIssues, formatDeployEnvIssues, EXIT_CONFIG } from "../src/deploy/env.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = join(packageRoot, "src", "server.ts");

/** A clean environment: no inherited master key or deploy flag. */
function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["DIRGHA_DB_PATH", "DIRGHA_MASTER_KEY", "DIRGHA_REQUIRE_DEPLOY_ENV"]) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

function startServerProcess(overrides: Record<string, string>) {
  return spawnSync(
    process.execPath,
    ["--experimental-sqlite", "--experimental-strip-types", serverPath],
    {
      cwd: packageRoot,
      env: cleanEnv(overrides),
      encoding: "utf8",
      timeout: 20_000,
    },
  );
}

describe("deployEnvIssues", () => {
  it("is inert unless DIRGHA_REQUIRE_DEPLOY_ENV=1, so a local checkout is unchanged", () => {
    assert.deepEqual(deployEnvIssues(cleanEnv()), []);
    assert.deepEqual(
      deployEnvIssues(cleanEnv({ DIRGHA_REQUIRE_DEPLOY_ENV: "0", DIRGHA_DB_PATH: "data/x.sqlite" })),
      [],
    );
  });

  it("names both required variables when both are missing", () => {
    const issues = deployEnvIssues(cleanEnv({ DIRGHA_REQUIRE_DEPLOY_ENV: "1" }));
    assert.deepEqual(
      issues.map((issue) => issue.variable),
      ["DIRGHA_DB_PATH", "DIRGHA_MASTER_KEY"],
    );
  });

  it("refuses a relative database path, which would write into the image layer", () => {
    const issues = deployEnvIssues(
      cleanEnv({ DIRGHA_REQUIRE_DEPLOY_ENV: "1", DIRGHA_DB_PATH: "data/dirgha.db", DIRGHA_MASTER_KEY: "k" }),
    );
    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.variable, "DIRGHA_DB_PATH");
    assert.match(issues[0]?.message ?? "", /absolute path/);
  });

  it("accepts the documented image environment", () => {
    assert.deepEqual(
      deployEnvIssues(
        cleanEnv({
          DIRGHA_REQUIRE_DEPLOY_ENV: "1",
          DIRGHA_DB_PATH: "/data/dirgha.db",
          DIRGHA_MASTER_KEY: "0".repeat(64),
        }),
      ),
      [],
    );
  });

  it("formats each issue as a named configuration error", () => {
    const text = formatDeployEnvIssues(
      deployEnvIssues(cleanEnv({ DIRGHA_REQUIRE_DEPLOY_ENV: "1" })),
    );
    assert.match(text, /^dirgha-control-plane: configuration error: DIRGHA_DB_PATH: /);
    assert.match(text, /\ndirgha-control-plane: configuration error: DIRGHA_MASTER_KEY: /);
  });
});

describe("server startup refusal", () => {
  it("exits 78 and names the missing master key instead of starting", () => {
    const result = startServerProcess({
      DIRGHA_REQUIRE_DEPLOY_ENV: "1",
      DIRGHA_DB_PATH: "/tmp/dirgha-deploy-test.sqlite",
    });
    assert.equal(result.status, EXIT_CONFIG, `stderr: ${result.stderr}`);
    assert.match(result.stderr, /configuration error: DIRGHA_MASTER_KEY: /);
    assert.doesNotMatch(result.stdout, /listening on/);
  });

  it("exits 78 and names a relative database path instead of starting", () => {
    const result = startServerProcess({
      DIRGHA_REQUIRE_DEPLOY_ENV: "1",
      DIRGHA_DB_PATH: "data/dirgha.db",
      DIRGHA_MASTER_KEY: "0".repeat(64),
    });
    assert.equal(result.status, EXIT_CONFIG, `stderr: ${result.stderr}`);
    assert.match(result.stderr, /configuration error: DIRGHA_DB_PATH: /);
    assert.doesNotMatch(result.stdout, /listening on/);
  });
});
