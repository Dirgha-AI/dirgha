#!/usr/bin/env node
/** Offline black-box tests for scripts/run-eval-ci.mjs. Apache-2.0. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNNER = join(REPO_ROOT, "scripts", "run-eval-ci.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-eval-ci-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanEnv(home) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/API_KEY|TOKEN|SECRET|ACCESS_KEY/i.test(key)) delete env[key];
  }
  env.HOME = home;
  env.USERPROFILE = home;
  return env;
}

function runFixture(fixture, t, { networkGuard = false } = {}) {
  const dir = tempDir(t);
  const outPath = join(dir, "report.json");
  const env = cleanEnv(dir);
  const args = [RUNNER, "--fixture", fixture, "--out", outPath];

  if (networkGuard) {
    const guardPath = join(dir, "deny-network.mjs");
    writeFileSync(
      guardPath,
      `import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";

const deny = name => () => { throw new Error("network disabled by eval CI test: " + name); };
net.Socket.prototype.connect = deny("net.Socket.connect");
net.createConnection = deny("net.createConnection");
http.request = deny("http.request");
http.get = deny("http.get");
https.request = deny("https.request");
https.get = deny("https.get");
tls.connect = deny("tls.connect");
dns.lookup = deny("dns.lookup");
dns.resolve = deny("dns.resolve");
dgram.createSocket = deny("dgram.createSocket");
globalThis.fetch = deny("fetch");

const guard = process.env.DIRGHA_EVAL_CI_NETWORK_GUARD;
const originalSpawn = childProcess.spawn;
childProcess.spawn = function(command, args, options) {
  if (!guard || !options || !options.env) return originalSpawn.call(this, command, args, options);
  const env = { ...options.env };
  const preload = "--import=" + guard;
  env.NODE_OPTIONS = env.NODE_OPTIONS && env.NODE_OPTIONS.includes(preload)
    ? env.NODE_OPTIONS
    : [env.NODE_OPTIONS, preload].filter(Boolean).join(" ");
  return originalSpawn.call(this, command, args, { ...options, env });
};
syncBuiltinESMExports();
`,
      "utf8",
    );
    const guardUrl = pathToFileURL(guardPath).href;
    env.DIRGHA_EVAL_CI_NETWORK_GUARD = guardUrl;
    env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${guardUrl}`].filter(Boolean).join(" ");
  }

  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
  const report = JSON.parse(readFileSync(outPath, "utf8"));
  return { result, report, outPath };
}

test("good fixture passes the offline gate", t => {
  const { result, report } = runFixture("good", t);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(report.pass, true);
  assert.equal(report.gate.pass, true);
  assert.equal(report.preconditions.baselineGreen, true);
  assert.equal(report.preconditions.candidateCompleted, true);
  assert.equal(report.baseline.failed, 0);
  assert.equal(report.candidate.failed, 0);
  assert.equal(report.diff.regressed.length, 0);
  assert.equal(report.diff.unchanged.length, report.baseline.total);
  assert.equal(report.caseDiffs.length, report.baseline.total);
  assert.ok(report.caseDiffs.every(row => row.change === "unchanged"));
  assert.deepEqual(report.offline, {
    networkRequired: false,
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  });
  assert.ok(report.candidate.results.every(row => row.usage.costUsd === 0));
});

test("regressed fixture fails and records a case-level diff", t => {
  const { result, report } = runFixture("regressed", t);

  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(report.pass, false);
  assert.equal(report.gate.pass, false);
  assert.equal(report.baseline.failed, 0);
  assert.equal(report.candidate.failed, 1);
  assert.deepEqual(report.diff.regressed, [
    { taskId: "config-json", baseline: "pass", candidate: "fail", change: "regressed" },
  ]);
  assert.deepEqual(report.gate.regressions, ["config-json"]);
  assert.ok(report.failureReasons.some(reason => reason.includes("regressions")));

  const caseDiff = report.caseDiffs.find(row => row.taskId === "config-json");
  assert.equal(caseDiff.change, "regressed");
  assert.equal(caseDiff.baseline.ok, true);
  assert.equal(caseDiff.candidate.ok, false);
  assert.match(caseDiff.baseline.reason, /command passed/);
  assert.match(caseDiff.candidate.reason, /command failed with exit code 1/);
});

test("good fixture needs no network access", t => {
  const { result, report } = runFixture("good", t, { networkGuard: true });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(report.pass, true);
  assert.equal(report.offline.networkRequired, false);
});

test("invalid CLI usage exits 2", t => {
  const dir = tempDir(t);
  const result = spawnSync(process.execPath, [RUNNER, "--fixture", "unknown"], {
    cwd: REPO_ROOT,
    env: cleanEnv(dir),
    encoding: "utf8",
    timeout: 10_000,
  });

  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--fixture must be one of: good, regressed/);
});
