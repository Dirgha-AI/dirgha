/**
 * Offline guards for the Lab console accessibility evidence capture.
 * Licensed under the Apache License, Version 2.0.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  consoleServerOptions,
  evidenceDocument,
  requireAxePath,
  runCapture,
  targetFailures,
} from "../capture-lab-console-screens.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const readJson = (path) => JSON.parse(readFileSync(resolve(ROOT, path), "utf8"));

const verified = {
  api: {
    status: 200,
    body: { ok: true, verified: true, trust: "hmac-sha256-dev", errors: [] },
  },
  inventorySignedStatus: "verified",
  reportStatus: "verified",
};

test("missing axe-core is an actionable hard failure before a server or browser starts", async () => {
  await assert.rejects(
    runCapture({
      env: {},
      resolveModule() { throw new Error("MODULE_NOT_FOUND"); },
    }),
    /axe-core is required; run npm ci/,
  );
  assert.throws(
    () => requireAxePath({ env: {}, resolveModule() { throw new Error("MODULE_NOT_FOUND"); } }),
    /axe-core is required; run npm ci/,
  );
  assert.throws(
    () => requireAxePath({ env: { AXE_PATH: "/missing/axe.min.js" }, fileExists: () => false }),
    /AXE_PATH does not exist/,
  );
  assert.equal(
    requireAxePath({ env: {}, resolveModule: () => "/virtual/axe.min.js", fileExists: () => true }),
    "/virtual/axe.min.js",
  );
});

test("capture uses the real top-level hmacKey server option", () => {
  const options = consoleServerOptions("/fixture/root");
  assert.equal(options.root, "/fixture/root");
  assert.equal(typeof options.hmacKey, "string");
  assert.ok(options.hmacKey.length > 0);
  assert.equal(Object.hasOwn(options, "verificationKeys"), false);
});

test("gate rejects every violation and all target-level failures", () => {
  assert.deepEqual(targetFailures({
    axeResult: { violations: [] }, overflow: false, externalRequests: [], verification: verified,
  }), []);
  const failures = targetFailures({
    axeResult: { violations: [
      { id: "color-contrast", impact: "serious", nodes: [{}, {}] },
      { id: "minor-rule", impact: "minor", nodes: [{}] },
    ] },
    overflow: true,
    externalRequests: ["https://example.invalid/asset.js"],
    verification: {
      api: { status: 200, body: { ok: true, verified: false, trust: null, errors: ["missing key"] } },
      inventorySignedStatus: "failed",
      reportStatus: "failed",
    },
  });
  assert.equal(failures.length, 7);
  assert.ok(failures.some((failure) => failure.includes("color-contrast (serious): 2 node(s)")));
  assert.ok(failures.some((failure) => failure.includes("minor-rule (minor): 1 node(s)")));
  assert.ok(failures.some((failure) => failure.includes("horizontal overflow")));
  assert.ok(failures.some((failure) => failure.includes("https://example.invalid/asset.js")));
});

test("evidence retains raw findings, incomplete, passes and inapplicable records", () => {
  const axeResult = {
    testEngine: { name: "axe-core", version: "4.14.1" },
    timestamp: "2026-12-26T00:00:00.000Z",
    violations: [{ id: "raw-finding", nodes: [{ html: "<button>x</button>" }] }],
    incomplete: [{ id: "raw-incomplete", nodes: [] }],
    passes: [{ id: "raw-pass", nodes: [] }],
    inapplicable: [{ id: "raw-inapplicable", nodes: [] }],
  };
  const document = evidenceDocument({
    source: { type: "test" },
    tool: { name: "axe-core" },
    browser: { name: "Chromium" },
    steps: [{ name: "run-default-enabled-axe" }],
    target: { viewport: { width: 320 } },
    axeResult,
  });
  assert.strictEqual(document.findings, axeResult.violations);
  assert.strictEqual(document.incomplete, axeResult.incomplete);
  assert.strictEqual(document.passes, axeResult.passes);
  assert.strictEqual(document.inapplicable, axeResult.inapplicable);
  assert.deepEqual(document.axe, { testEngine: axeResult.testEngine, timestamp: axeResult.timestamp });
});

test("committed evidence recomputes counts and target gates from raw records", () => {
  for (const width of [320, 768, 1440]) {
    const evidence = readJson(`docs/lab/evidence/lab-console-a11y-${width}.json`);
    assert.equal(evidence.source.type, "built-local-console");
    assert.equal(evidence.source.module, "packages/lab-console/dist/packages/lab-console/src/index.js");
    assert.equal(evidence.tool.name, "axe-core");
    assert.equal(evidence.tool.version, "4.14.1");
    assert.equal(evidence.browser.name, "Chromium");
    assert.ok(evidence.browser.version.length > 0);
    const axeStep = evidence.steps.find((step) => step.name === "run-default-enabled-axe");
    assert.ok(axeStep);
    assert.equal(axeStep.coverage, "default-enabled");
    assert.equal(axeStep.colorContrastEnabled, true);
    assert.equal(axeStep.defaultDisabledRulesEvaluated, false);
    assert.equal(evidence.target.viewport.width, width);

    for (const key of ["findings", "incomplete", "passes", "inapplicable"]) {
      assert.ok(Array.isArray(evidence[key]), `${width}px evidence must retain ${key}`);
    }
    const recomputedCounts = Object.fromEntries(
      ["findings", "incomplete", "passes", "inapplicable"].map((key) => [key, evidence[key].length]),
    );
    assert.deepEqual(evidence.target.counts, recomputedCounts, `${width}px counts must derive from raw buckets`);

    const overflowStep = evidence.steps.find((step) => step.name === "check-horizontal-overflow");
    const requestsStep = evidence.steps.find((step) => step.name === "check-offline-requests");
    assert.ok(overflowStep);
    assert.ok(requestsStep);
    const overflow = overflowStep.scrollWidth > overflowStep.viewportWidth;
    assert.equal(overflowStep.overflow, overflow);
    assert.equal(overflowStep.status, overflow ? "failed" : "passed");
    assert.equal(requestsStep.status, requestsStep.externalRequests.length ? "failed" : "passed");

    const verification = evidence.target.verification;
    assert.equal(verification.api.body.verified, true);
    assert.equal(verification.api.body.trust, "hmac-sha256-dev");
    assert.equal(verification.inventorySignedStatus, "verified");
    assert.equal(verification.reportStatus, "verified");
    const recomputedFailures = targetFailures({
      axeResult: { violations: evidence.findings },
      overflow,
      externalRequests: requestsStep.externalRequests,
      verification,
    });
    assert.deepEqual(recomputedFailures, [], `${width}px raw records must pass independently`);
    assert.deepEqual(evidence.target.failures, recomputedFailures, `${width}px summary must match raw-derived failures`);

    if (width === 320) {
      assert.equal(evidence.incomplete.length, 1);
      assert.equal(evidence.incomplete[0].id, "color-contrast");
      assert.equal(evidence.incomplete[0].nodes.length, 5, "320px must retain all five incomplete contrast nodes");
    } else {
      assert.equal(evidence.incomplete.length, 0);
    }
  }
});

test("root build, capture, dependency and offline test gates are registered", () => {
  const root = readJson("package.json");
  const desktop = readJson("desktop/package.json");
  const lock = readJson("package-lock.json");
  assert.equal(root.devDependencies["axe-core"], "4.14.1");
  assert.equal(root.devDependencies["axe-core"], desktop.devDependencies["axe-core"]);
  assert.equal(lock.packages["node_modules/axe-core"].version, "4.14.1");
  assert.match(root.scripts["build:lab-console"] ?? "", /tsc -p packages\/lab-console\/tsconfig\.json/);
  assert.match(root.scripts["capture:lab-console"] ?? "", /npm run build:lab-console && node scripts\/capture-lab-console-screens\.mjs/);
  assert.match(root.scripts["test:lab-console-evidence"] ?? "", /capture-lab-console-screens\.test\.mjs/);
  assert.ok(
    (root.scripts["test:docs"] ?? "").includes("npm run test:lab-console-evidence"),
    "test:docs must run the capture guards without needing installed dependencies",
  );
});
