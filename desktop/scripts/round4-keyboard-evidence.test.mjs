/** SPDX-License-Identifier: Apache-2.0 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FOCUSABLE_SELECTOR,
  ROUND4_TARGET_AUDITOR_FORMAT,
  TARGET_MINIMUM_CSS_PX,
  inspectBrowserTargets,
  measureBrowserTargets,
  targetProtocol,
  targetSpacing,
} from "./round4-keyboard-metrics.mjs";
import {
  auditTargets,
  assertActionKey,
  compareFocusPaint,
  browserVersion,
  checkFixtureReadiness,
  focusDescription,
  parseHarnessArgs,
  projectionErrors,
  settleScrollPositions,
  screenshotDirectoryFor,
  sidebarResizeErrors,
  sourceVersion,
  trackedSourcePatchDigest,
  validateEvidenceReport,
} from "./round4-keyboard-evidence.mjs";

const rect = (left, top, width, height) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});
const target = (index, label, bounds) => ({
  index,
  tag: "button",
  role: "button",
  label,
  rect: bounds,
  inline: false,
  userAgent: false,
});

test("DOM inspection and focus observation functions serialize without closure dependencies", () => {
  assert.equal(typeof inspectBrowserTargets, "function");
  for (const inspector of [
    inspectBrowserTargets,
    measureBrowserTargets,
    settleScrollPositions,
  ])
    assert.doesNotThrow(() => Function(`return (${inspector.toString()})`),
      `${inspector.name} cannot depend on module-scope helpers`,
    );
  assert.doesNotThrow(() =>
    Function(`return (${focusDescription.toString()})`),
  );
  assert.doesNotThrow(() =>
    Function(`return (${compareFocusPaint.toString()})`),
  );
  assert.match(FOCUSABLE_SELECTOR, /button:not\(:disabled\)/);
  assert.equal(TARGET_MINIMUM_CSS_PX, 24);
  assert.equal(ROUND4_TARGET_AUDITOR_FORMAT, "round4-target-audit.v1");
});

test("24 by 24 CSS pixels is a direct pass", () => {
  const report = targetProtocol([target(1, "Run", rect(100, 100, 24, 24))]);
  assert.equal(report.summaries.directPass, 1);
  assert.equal(report.summaries.failures, 0);
});

test("an isolated fractional control uses spacing, and stays visible in raw evidence", () => {
  const report = targetProtocol([
    target(1, "Close", rect(100, 100, 23.99, 24)),
  ]);
  assert.equal(report.summaries.spacing, 1);
  assert.equal(report.targets[0].rect.width, 23.99);
  assert.equal(report.targets[0].spacing.minimumOffsetPx, 12);
});

test("the official 20px targets with a 4px gap pass their 24px circle test", () => {
  const separated = targetSpacing(rect(0, 0, 20, 20), rect(24, 0, 20, 20));
  assert.equal(separated.offsetPx, 12);
  assert.equal(separated.minimumOffsetPx, 12);
  assert.equal(separated.passes, true);
  assert.equal(
    targetSpacing(rect(0, 0, 20, 20), rect(20, 0, 20, 20)).passes,
    false,
  );
  assert.equal(
    targetSpacing(rect(100, 100, 20, 30), rect(124, 100, 20, 30)).passes,
    true,
  );
  assert.equal(
    targetSpacing(rect(100, 100, 20, 30), rect(134, 100, 30, 30)).passes,
    true,
  );
  assert.equal(
    targetSpacing(rect(100, 100, 20, 30), rect(114, 100, 30, 30)).passes,
    false,
  );
  assert.equal(
    targetSpacing(rect(0, 0, 10, 10), rect(-10, -10, 30, 30)).passes,
    false,
  );
});

test("the official 16px target four pixels from a larger peer passes; touching fails", () => {
  assert.equal(
    targetSpacing(rect(0, 0, 16, 16), rect(20, 0, 40, 40)).offsetPx,
    12,
  );
  assert.equal(
    targetSpacing(rect(0, 0, 16, 16), rect(20, 0, 40, 40)).passes,
    true,
  );
  assert.equal(
    targetSpacing(rect(0, 0, 16, 16), rect(16, 0, 40, 40)).passes,
    false,
  );
  // A single isolated 16px-high row has no adjacent target to intersect.
  const report = targetProtocol([target(1, "One row", rect(0, 0, 60, 16))]);
  assert.equal(report.summaries.spacing, 1);
  assert.equal(report.outOfProtocol.length, 0);
  assert.equal(
    targetSpacing(rect(0, 0, 60, 16), rect(0, 17, 60, 16)).passes,
    false,
  );
});

test("an undersized peer keeps its twelve-pixel exclusion radius", () => {
  const first = rect(0, 0, 10, 10);
  assert.equal(targetSpacing(first, rect(0, 20, 10, 10)).offsetPx, 8);
  assert.equal(targetSpacing(first, rect(0, 20, 10, 10)).passes, false);
  assert.equal(targetSpacing(first, rect(0, 24, 10, 10)).offsetPx, 12);
  assert.equal(targetSpacing(first, rect(0, 24, 10, 10)).passes, true);
});

test("distance is Euclidean; touching corners and enclosure fail", () => {
  assert.ok(
    Math.abs(
      targetSpacing(rect(0, 0, 10, 10), rect(50, 50, 30, 30)).offsetPx -
        63.63961,
    ) < 1e-6,
  );
  assert.equal(
    targetSpacing(rect(0, 0, 10, 10), rect(60, 60, 30, 30)).passes,
    true,
  );
  assert.equal(
    targetSpacing(rect(0, 0, 10, 10), rect(10, 10, 30, 30)).passes,
    false,
  );
  assert.equal(
    targetSpacing(rect(0, 0, 10, 10), rect(0, 0, 30, 30)).passes,
    false,
  );
});

test("missing geometry is a hard error, not an exemption", () => {
  assert.throws(
    () =>
      targetSpacing(rect(0, 0, 10, 10), { left: 10, width: 10, height: 10 }),
    /Peer geometry/,
  );
  assert.throws(() => targetSpacing(rect(0, 0, NaN, 10)), /Target geometry/);
});

test("two isolated small neighbors can use the peer exception with explicit distances", () => {
  const report = targetProtocol([
    target(1, "←", rect(100, 100, 20, 30)),
    target(2, "→", rect(140, 100, 20, 30)),
  ]);
  assert.equal(report.summaries.spacing, 2);
  assert.equal(report.outOfProtocol.length, 0);
});

test("empty accessible names cannot be borrowed as equivalent controls", () => {
  const report = targetProtocol([
    target(1, "", rect(100, 100, 10, 10)),
    target(2, "", rect(100, 100, 10, 10)),
  ]);
  assert.equal(report.summaries.equivalentCandidate, 0);
  assert.equal(report.summaries.failures, 2);
});

test("same names are candidates for review, never self-proven equivalent operations", () => {
  const report = targetProtocol([
    target(1, "Connect", rect(100, 100, 20, 10)),
    target(2, "Connect", rect(100, 100, 20, 20)),
  ]);
  assert.equal(report.summaries.equivalentCandidate, 2);
  assert.equal(report.outOfProtocol.length, 2);
  assert.match(report.targets[0].exception, /operation not asserted/);
  assert.ok(report.targets[0].spacingBlockingPeer);
});

test("all co-visible peers must clear; a distant peer cannot hide a collision", () => {
  const report = targetProtocol([
    target(1, "First", rect(100, 100, 20, 20)),
    target(2, "Colliding", rect(104, 100, 20, 20)),
    target(3, "Distant", rect(300, 100, 20, 20)),
  ]);
  assert.equal(report.summaries.spacing, 1);
  assert.equal(report.outOfProtocol.length, 2);
  assert.equal(report.targets[0].spacing.passes, false);
  assert.equal(report.targets[0].spacingBlockingPeer.index, 2);
  assert.equal(report.targets[0].spacingBlockingPeers.length, 1);
  assert.equal(report.targets[1].spacingBlockingPeer.index, 1);
  assert.equal(report.targets[2].outOfProtocol, false);
});

test("a large peer without a sufficient offset stays a protocol failure", () => {
  const report = targetProtocol([
    target(1, "Close", rect(0, 0, 10, 10)),
    target(2, "", rect(5, 0, 24, 24)),
  ]);
  assert.equal(report.outOfProtocol.length, 1);
});

test("malformed audits fail protocol validation", () => {
  assert.equal(
    projectionErrors(
      { targets: [], disabledAndHidden: [], viewport: { devicePixelRatio: 1 } },
      { minTargets: 1, maxTargets: 10 },
    ).length,
    2,
  );
  assert.match(
    projectionErrors({}, { minTargets: 1, maxTargets: 10 }).join("\n"),
    /nonempty explicit list/,
  );
  assert.match(
    projectionErrors({ targets: [] }, { minTargets: 1, maxTargets: 10 }).join(
      "\n",
    ),
    /disabled-and-hidden list/,
  );
  assert.match(
    projectionErrors({ targets: [] }, { minTargets: 1, maxTargets: 10 }).join(
      "\n",
    ),
    /devicePixelRatio/,
  );
  const audit = {
    targets: [
      target(0, "A", rect(0, 0, 1, 1)),
      target(0, "B", rect(20, 20, 2, 2)),
    ],
    disabledAndHidden: [],
    viewport: { devicePixelRatio: 1 },
  };
  assert.match(
    projectionErrors(audit, { minTargets: 1, maxTargets: 10 }).join("\n"),
    /unique stable index/,
  );
  audit.targets[0].index = undefined;
  assert.match(
    projectionErrors(audit, { minTargets: 1, maxTargets: 10 }).join("\n"),
    /stable index/,
  );
});

test("audit refuses a missing scope, never synthesizes a valid empty projection", async () => {
  const result = await auditTargets(
    null,
    "test",
    "document",
    { minTargets: 0, maxTargets: 10 },
    { error: "Missing target audit root: document" },
  );
  assert.match(result.protocolErrors.join("\n"), /Missing target audit root/);
  assert.equal(result.status, "fail");
});

test("audit recalculates and preserves real protocol failures", async () => {
  const observations = {
    targets: [
      target(0, "Tiny", rect(0, 0, 10, 10)),
      target(1, "Peer", rect(0, 0, 20, 20)),
    ],
    disabledAndHidden: [],
    viewport: { devicePixelRatio: 1 },
  };
  const result = await auditTargets(
    null,
    "small",
    "document",
    { minTargets: 0, maxTargets: 10 },
    observations,
  );
  assert.equal(result.summary.failures, 2);
  assert.equal(result.status, "fail");
  assert.equal(result.targets.length, 2);
});

test("fixture readiness verifies HTTP, MIME and structured shell/count evidence", () => {
  const good = { status: 200, contentType: "text/plain" };
  assert.equal(
    checkFixtureReadiness(
      good,
      "/ok",
      { document: true, projects: 0, threads: 0 },
      "ok",
    ),
    "ready",
  );
  assert.throws(
    () =>
      checkFixtureReadiness(
        good,
        "/ok",
        { document: true, projects: 0, threads: 0 },
        "not ok",
      ),
    /body mismatch/,
  );
  assert.throws(
    () =>
      checkFixtureReadiness(
        { status: 500, contentType: "text/plain" },
        "/ok",
        { document: true, projects: 0, threads: 0 },
        "ok",
      ),
    /HTTP 500/,
  );
  assert.throws(
    () =>
      checkFixtureReadiness(
        { status: 200, contentType: "application/json" },
        "/ok",
        { document: true, projects: 0, threads: 0 },
        "ok",
      ),
    /Content-Type/,
  );
  const html = { status: 200, contentType: "text/html; charset=utf-8" };
  assert.ok(
    checkFixtureReadiness(
      html,
      "/keyboard-evidence.html?screen=artifacts",
      { document: true, projects: 1, threads: 2 },
      "production App fixture",
    ),
  );
  assert.throws(
    () =>
      checkFixtureReadiness(
        { status: 404, contentType: "text/plain" },
        "/keyboard-evidence.html",
        { document: true, projects: 0, threads: 0 },
        "production App fixture",
      ),
    /HTTP 404/,
  );
  assert.throws(
    () =>
      checkFixtureReadiness(
        { status: 200, contentType: "application/json" },
        "/keyboard-evidence.html",
        { document: true, projects: 0, threads: 0 },
        "production App fixture",
      ),
    /Content-Type/,
  );
  assert.throws(
    () =>
      checkFixtureReadiness(
        html,
        "/keyboard-evidence.html",
        { document: false, projects: 0, threads: 0 },
        "production App fixture",
      ),
    /fixture element missing/,
  );
  for (const fixture of [
    { document: true, projects: "0", threads: 0 },
    { document: true, projects: 0, threads: null },
  ])
    assert.throws(
      () =>
        checkFixtureReadiness(
          html,
          "/keyboard-evidence.html",
          fixture,
          "production App fixture",
        ),
      /must be a number/,
    );
});

test("report screenshots have distinct durable sibling directories", () => {
  const canonical = path.resolve("docs/evidence/keyboard/round4/report.json");
  assert.equal(
    screenshotDirectoryFor(canonical),
    path.resolve("docs/evidence/keyboard/round4/screenshots"),
  );
  const relocatedCanonical = path.resolve(
    "../detached-tip/docs/evidence/keyboard/round4/report.json",
  );
  assert.equal(
    screenshotDirectoryFor(relocatedCanonical),
    path.join(path.dirname(relocatedCanonical), "screenshots"),
    "Canonical screenshots survive exact-tip checkout relocation",
  );
  assert.equal(
    screenshotDirectoryFor("/data/tmp/replay.json"),
    path.resolve("/data/tmp/replay.screenshots"),
  );
  assert.notEqual(
    screenshotDirectoryFor("/data/tmp/first.json"),
    screenshotDirectoryFor("/data/tmp/replay.json"),
  );
  for (const output of ["", 42, null])
    assert.throws(() => screenshotDirectoryFor(output));
});

test("Sessions consume a real 900-to-1400 resize rather than retaining a cap", () => {
  const geometry = (listHeight, viewportHeight, clientHeight = listHeight) => ({
    viewport: { width: 1440, height: viewportHeight },
    projectList: {
      top: 594,
      bottom: 594 + listHeight,
      height: listHeight,
      clientHeight,
      scrollHeight: 400,
      scrollPortIsOwnBox: true,
    },
    sessionContent: { top: 620, bottom: 994, height: 374 },
    destinations: { top: 100, bottom: 500, height: 400 },
    footer: { top: 594 + listHeight, bottom: 594 + listHeight + 46, height: 46 },
    projectDisclosure: true,
  });
  const before = geometry(200, 900);
  const tall = geometry(700.375, 1400, 700);
  const restored = geometry(200, 900);
  assert.deepEqual(sidebarResizeErrors(before, tall, restored), []);
  const capped = geometry(200, 1400);
  const errors = sidebarResizeErrors(before, capped, restored);
  assert.ok(errors.some((error) => error.startsWith("projectList grew 0")));
  assert.ok(!errors.some((error) => error.includes("Session tree content shrank")));
  assert.ok(errors.some((error) => error.startsWith("The pinned footer moved by 0")));
  assert.ok(
    sidebarResizeErrors(before, { ...tall, projectList: { ...tall.projectList, bottom: tall.footer.top + 2 } }, restored)
      .some((error) => error.includes("underneath the pinned footer")),
  );
  assert.ok(
    sidebarResizeErrors(before, { ...tall, destinations: { ...tall.destinations, height: 402 } }, restored)
      .some((error) => error.includes("Destinations absorbed 2")),
  );
  assert.ok(
    sidebarResizeErrors(before, { ...tall, projectList: { ...tall.projectList, clientHeight: 33 } }, restored)
      .some((error) => error.includes("not its actual scrollport")),
  );
  assert.ok(
    sidebarResizeErrors(before, { ...tall, sessionContent: { ...before.sessionContent, height: 300 } }, restored)
      .some((error) => error.includes("Session tree content shrank")),
  );
  assert.deepEqual(
    sidebarResizeErrors(before, { ...tall, destinations: { ...tall.destinations, height: 400.875 } }, restored),
    [],
    "Subpixel Destination changes stay within the one-CSS-pixel comparison tolerance",
  );
  assert.deepEqual(
    sidebarResizeErrors(before, { ...tall, footer: { ...tall.footer, top: tall.footer.top - 0.875 } }, restored),
    [],
    "Subpixel footer changes stay within the one-CSS-pixel comparison tolerance",
  );
  assert.ok(
    sidebarResizeErrors(before, tall, { ...restored, footer: { ...restored.footer, top: restored.footer.top + 2 } })
      .some((error) => error.includes("footer did not return")),
  );
});

test("source and Chromium versions come from the actual host, not a claimed build", async () => {
  const source = await sourceVersion(new URL(".", import.meta.url));
  assert.ok(source.branch, "The actual Git branch (or detached HEAD) is recorded");
  assert.match(source.commit, /^[a-f0-9]{40}$/);
  const browser = await browserVersion(() =>
    Promise.resolve({ stdout: "Chromium 154.0.8037.57\n" }),
  );
  assert.equal(browser.product, "Chromium");
  assert.equal(browser.version, "154.0.8037.57");
  const distroBuild = await browserVersion(() =>
    Promise.resolve({
      stdout: "Chromium 154.0.8037.57 built on Debian GNU/Linux 13 (trixie)\n",
    }),
  );
  assert.equal(
    distroBuild.rawVersion,
    "Chromium 154.0.8037.57 built on Debian GNU/Linux 13 (trixie)",
  );
  await assert.rejects(
    browserVersion(() => Promise.resolve({ stdout: "Chromium (future)\n" })),
    /could not determine Chromium version/i,
  );
});

test("CLI accepts only explicit run, output and scene filter arguments", () => {
  assert.deepEqual(
    parseHarnessArgs([
      "--run",
      "--output",
      "e.json",
      "--states",
      "^(first-run)$",
    ]),
    { run: true, reportOnly: false, output: "e.json", input: null, states: "^(first-run)$" },
  );
  assert.deepEqual(parseHarnessArgs(["--run"]), {
    run: true,
    reportOnly: false,
    output: null,
    input: null,
    states: null,
  });
  for (const args of [
    [],
    ["--output"],
    ["--run", "--run"],
    ["--run", "--report-only", "--input", "e.json"],
    ["--report-only", "--output", "e.json"],
    ["--report-only", "--input", "e.json", "--states", "x"],
    ["--run", "--states", "--output", "x"],
    ["--run", "--dev"],
  ])
    assert.throws(() => parseHarnessArgs(args));
});

test("the read-only CLI requires a report input and forbids capture options", () => {
  assert.deepEqual(parseHarnessArgs(["--report-only", "--input", "e.json"]), {
    run: false,
    reportOnly: true,
    output: null,
    input: "e.json",
    states: null,
  });
  for (const args of [
    ["--report-only"],
    ["--input", "e.json"],
    ["--report-only", "--input", "e.json", "--run"],
  ])
    assert.throws(() => parseHarnessArgs(args));
});

test("the committed source patch is byte-identical to the capture's per-file patch", async () => {
  const calls = [];
  const execute = async (command, args) => {
    calls.push({ command, args });
    if (args.includes("--name-status")) {
      return { stdout: "M\0desktop/src/App.tsx\0A\0desktop/example.txt\0D\0desktop/removed.txt\0" };
    }
    if (args[0] === "diff" && args.includes("--binary")) {
      return { stdout: "diff --git a/desktop/src/App.tsx b/desktop/src/App.tsx\n+change\n" };
    }
    throw new Error(`Unexpected Git request: ${args.join(" ")}`);
  };
  // This fixture records M/D ordered by Git and a newly added file covered
  // solely by its source digest; it must never be inserted into the patch.
  const digest = await trackedSourcePatchDigest("a".repeat(40), ["desktop/example.txt"], { execute });
  assert.equal(
    digest,
    createHash("sha256")
      .update("diff --git a/desktop/src/App.tsx b/desktop/src/App.tsx\n+change\n")
      .digest("hex"),
  );
  assert.equal(calls.at(-1).args[1], "--binary");
  assert.equal(calls.at(-1).args.filter((arg) => arg === "desktop/removed.txt").length, 1);
  assert.equal(calls.at(-1).args.includes("desktop/example.txt"), false);
  await assert.rejects(
    trackedSourcePatchDigest("a".repeat(40), [], { execute }),
    /lacks a recorded source digest/i,
  );

  calls.length = 0;
  const cleanDigest = await trackedSourcePatchDigest("a".repeat(40), [], {
    execute: async (command, args) => {
      calls.push({ command, args });
      if (args.includes("--name-status")) return { stdout: "" };
      if (args[0] === "diff" && args.includes("--binary")) return { stdout: "" };
      throw new Error(`Unexpected Git request: ${args.join(" ")}`);
    },
  });
  assert.equal(
    cleanDigest,
    createHash("sha256").update("").digest("hex"),
    "A clean capture tip retains its empty tracked patch after artifact commit",
  );
  assert.equal(calls.at(-1).args.at(-1), ":(exclude)docs/evidence/keyboard/round4");
});

test("report integrity requires unique sources, screenshots and one consumer per focus comparison", () => {
  const keyedFocus = { kind: "direct", passes: true };
  const assertionFocus = { kind: "associated", passes: true };
  const bundleFile = { bytes: 32, sha256: "c".repeat(64) };
  const valid = {
    outputPath: path.resolve("docs/evidence/keyboard/round4/report.json"),
    source: {
      commit: "d".repeat(40),
      base: "e".repeat(40),
      trackedChangesSha256: "f".repeat(64),
      excludedFinalArtifactDirectory: "docs/evidence/keyboard/round4",
    },
    run: {
      productionWebBuild: { files: { "index.html": bundleFile } },
      fixtureBundle: {
        files: { "keyboard-evidence.html": bundleFile },
        observedAtCompletion: { "keyboard-evidence.html": bundleFile },
      },
      receivedResources: { "keyboard-evidence.html": { ...bundleFile } },
      resourceErrors: [],
    },
    targetMatters: [
      {
        fixture: "matrix",
        status: "pass",
        observations: [{}],
        summary: { discovered: 1 },
      },
    ],
    scenarios: [
      {
        name: "matrix",
        status: "pass",
        assertions: [{ status: "pass" }, { status: "pass" }],
        focusStyleComparisons: [keyedFocus, assertionFocus],
        focusEvidenceBindings: [
          { index: 0, consumedBy: "keyboard-event-0" },
          { index: 1, consumedBy: "focus-assertion-1" },
        ],
        keyboardEvents: [
          {
            key: "Tab",
            focusEvidenceBinding: 0,
            focusEvaluation: keyedFocus,
            after: {
              focusVisible: true,
              inViewport: true,
              hasComputedIndicator: true,
            },
            match: { pass: true },
          },
        ],
        cdpDispatches: [{ combination: "Tab" }],
        deliveredKeyEvents: [
          { combination: "Tab", events: [{ trusted: true }] },
        ],
        keyInputVerification: [{ combination: "Tab", deliveryPass: true }],
        pendingFocusEvidence: null,
        instrumentationErrors: [],
      },
    ],
    artifacts: {
      sources: {
        "desktop/scripts/round4-keyboard-evidence.mjs": "a".repeat(64),
      },
      screenshots: [
        {
          id: "matrix-desktop",
          scenario: "matrix",
          file: "screenshots/matrix-desktop.png",
          sha256: "b".repeat(64),
          geometry: { theme: "light", viewport: { width: 1440, height: 900 } },
        },
      ],
    },
  };
  const rejects = (change, pattern) => {
    const invalid = structuredClone(valid);
    change(invalid);
    assert.match(
      validateEvidenceReport(invalid, ["matrix"]).join("\n"),
      pattern,
    );
  };
  assert.deepEqual(validateEvidenceReport(valid, ["matrix"]), []);
  const relocatedCanonical = structuredClone(valid);
  relocatedCanonical.outputPath = path.resolve(
    "../detached-tip/docs/evidence/keyboard/round4/report.json",
  );
  assert.deepEqual(
    validateEvidenceReport(relocatedCanonical, ["matrix"]),
    [],
    "A canonical report remains valid in another checkout root",
  );
  const isolated = structuredClone(valid);
  Object.assign(isolated, {
    outputPath: "/data/tmp/replay.json",
    artifacts: {
      ...isolated.artifacts,
      screenshots: isolated.artifacts.screenshots.map((image) => ({
        ...image,
        file: "replay.screenshots/matrix-desktop.png",
      })),
    },
  });
  assert.deepEqual(validateEvidenceReport(isolated, ["matrix"]), []);
  rejects((data) => {
    data.outputPath = "/data/tmp/replay.json";
  }, /unstable screenshot path/);
  rejects((data) => {
    delete data.outputPath;
  }, /absolute capture output path/);
  assert.deepEqual(
    validateEvidenceReport(JSON.parse(JSON.stringify(valid)), ["matrix"]),
    [],
  );
  rejects((data) => {
    data.scenarios = [];
  }, /requested unique matrix/);
  rejects((data) => {
    data.scenarios[0].focusEvidenceBindings[0].consumedBy = null;
  }, /unconsumed focus comparison 0/);
  rejects((data) => {
    data.scenarios[0].keyboardEvents[0].focusEvidenceBinding = 1;
  }, /keyboard\/focus back-reference|wrong keyed focus comparison/);
  rejects((data) => {
    data.artifacts.screenshots.push(data.artifacts.screenshots[0]);
  }, /duplicate screenshot id|overwritten or unstable screenshot path/);
  rejects((data) => {
    data.scenarios[0].instrumentationErrors.push({ combination: "Tab" });
  }, /instrumentation errors/);
  rejects((data) => {
    data.artifacts.sources = {};
  }, /No nonoverwriting source-digest map/);
  rejects((data) => {
    delete data.scenarios[0].keyboardEvents[0].match;
  }, /actual keyboard outcome/);
  rejects((data) => {
    data.run.receivedResources["keyboard-evidence.html"].sha256 = "0".repeat(
      64,
    );
  }, /Browser response does not match/);
  rejects((data) => {
    data.targetMatters[0].observations = [];
    data.targetMatters[0].summary.discovered = 0;
  }, /empty or inconsistent target projection/);
  rejects((data) => {
    data.targetMatters[0].status = "fail";
  }, /did not pass/);
  const nativeBoundary = JSON.parse(JSON.stringify(valid));
  nativeBoundary.scenarios[0].focusStyleComparisons.push({
    kind: "none",
    passes: false,
  });
  nativeBoundary.scenarios[0].focusEvidenceBindings.push({
    index: 2,
    consumedBy: "keyboard-event-1",
  });
  nativeBoundary.scenarios[0].keyboardEvents.push({
    key: "Tab",
    focusEvidenceBinding: 2,
    focusEvaluation: { kind: "none", passes: false },
    match: { pass: true, nativeBoundary: true },
    after: {
      focusVisible: false,
      inViewport: true,
      hasComputedIndicator: false,
    },
  });
  for (const key of [
    "cdpDispatches",
    "deliveredKeyEvents",
    "keyInputVerification",
  ])
    nativeBoundary.scenarios[0][key].push(
      structuredClone(nativeBoundary.scenarios[0][key][0]),
    );
  assert.deepEqual(validateEvidenceReport(nativeBoundary, ["matrix"]), []);
  const fakeBoundary = structuredClone(nativeBoundary);
  fakeBoundary.scenarios[0].keyboardEvents[0].focusEvaluation.passes = false;
  assert.match(
    validateEvidenceReport(fakeBoundary, ["matrix"]).join("\n"),
    /no valid passing focus comparison/,
  );
});

test("direct keyboard probes dispatch the keys named by their asserts", () => {
  assertActionKey(
    "Shift+Tab",
    "Explicit trusted Shift+Tab wraps first-to-last inside the Dialog",
  );
  assertActionKey("Tab", "Tab reaches the native document boundary");
  assert.throws(
    () => assertActionKey("Tab", "Shift+Tab wraps first to last"),
    /must dispatch Shift\+Tab, not Tab/,
  );
  assert.throws(
    () => assertActionKey("Enter", "Escape returns to the opener"),
    /must dispatch Escape, not Enter/,
  );
});

test("normal CLI execution requires the ordinary web build before its fixture build", async () => {
  assert.equal(
    (await stat(new URL("../dist/index.html", import.meta.url))).isFile(),
    true,
  );
  assert.equal(
    (await stat(new URL("../dist/web-build.json", import.meta.url))).isFile(),
    true,
  );
});

test(
  "native-browser probes reject bad geometry, non-focus styling and missing targets",
  { skip: process.env.ROUND4_BROWSER_PROBES !== "1" },
  async (t) => {
    const { chromium } = await import("@playwright/test");
    const executablePath =
      process.env.ROUND4_CHROMIUM_PATH || "/usr/bin/chromium";
    await stat(executablePath);
    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      env: { ...process.env, TMPDIR: process.env.TMPDIR || os.tmpdir() },
    });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 960, height: 900 },
      deviceScaleFactor: 1,
      locale: "en-US",
    });
    const page = await context.newPage();
    t.after(() => context.close());
    await page.setContent(`<style>
    body { margin: 0; } button { padding: 0; border: 0; display: block; position: absolute; }
    #roving { left: 20px; top: 20px; width: 20px; height: 20px; }
    #direct { left: 100px; top: 20px; width: 32px; height: 32px; }
    .clip { position:absolute; left:200px; top:20px; width:40px; height:30px; overflow:hidden; }
    #clipped { left:0; top:0; width:40px; height:60px; }
    #covered { left:300px; top:20px; width:40px; height:40px; }
    #overlay { position:absolute; left:300px; top:20px; width:40px; height:40px; }
    #rounded { left:400px; top:20px; width:40px; height:40px; border-radius:20px; clip-path:inset(50%); }
    #other { left:500px; top:20px; width:24px; height:24px; }
  </style><main id="scope">
    <button id="roving" tabindex="-1">Roving</button><button id="direct">Direct</button>
    <div class="clip"><button id="clipped">Clipped</button></div>
    <button id="covered">Covered</button><div id="overlay"></div>
    <button id="rounded">Rounded</button><div tabindex="-1" id="programmatic-only">Not a target</div>
  </main><button id="other">Other</button>`);
    const observed = await page.evaluate(inspectBrowserTargets, {
      selector: "#scope",
      minTargets: 1,
      maxTargets: 20,
      minimum: 24,
    });
    assert.equal(observed.error, undefined);
    const roving = observed.targets.find((item) => item.id === "roving");
    assert.equal(roving.tabIndex, -1);
    assert.equal(
      observed.targets.some((item) => item.id === "programmatic-only"),
      false,
    );
    const measured = await page.evaluate(measureBrowserTargets, observed);
    assert.equal(measured.error, undefined);
    const decisions = targetProtocol(measured.targets);
    assert.ok(
      measured.targets.length > 0,
      "the selector must produce projected targets",
    );
    for (const id of ["clipped", "covered", "rounded"]) {
      const item = decisions.targets.find((target) => target.id === id);
      assert.equal(
        item.physicalMatch,
        false,
        `${id}: ${JSON.stringify(item.hitSamples)}`,
      );
      assert.equal(
        item.outOfProtocol,
        true,
        `${id} must remain a failure, not a spacing exemption`,
      );
      console.log("EXPECTED REJECT", id, item.physicalReasons);
    }
    assert.ok(decisions.summaries.failures >= 3);

    const unrelatedScroll = await targetProtocol([
      {
        index: 0,
        auditToken: "small",
        label: "Small",
        rect: { left: 10, top: 10, width: 16, height: 16 },
        peerGeometry: {},
        physicalMatch: true,
        inline: false,
        userAgent: false,
      },
      {
        index: 1,
        auditToken: "large",
        label: "Large",
        rect: { left: 10, top: 10, width: 180, height: 36 },
        physicalMatch: true,
        inline: false,
        userAgent: false,
      },
    ]);
    assert.equal(unrelatedScroll.targets[0].exception, "spacing");
    assert.equal(unrelatedScroll.targets[0].outOfProtocol, false);
    assert.equal(unrelatedScroll.targets[0].spacingBlockingPeer, null);

    const fixedContext = await browser.newContext({
      viewport: { width: 960, height: 900 },
      deviceScaleFactor: 1,
    });
    t.after(() => fixedContext.close());
    const fixedPage = await fixedContext.newPage();
    await fixedPage.setContent(`<style>
    body { margin:0; }
    #outer { width:300px; height:200px; overflow:auto; }
    #content { height:1200px; }
    #fixed-overlay { position:fixed; inset:0; pointer-events:none; }
    #nested-dialog-content { pointer-events:none; }
    #fixed-control { position:absolute; left:20px; top:700px; width:120px; height:32px; border-radius:6px; pointer-events:auto; }
    #rounded { position:absolute; left:400.234375px; top:48.125px; width:132px; height:32px; border-radius:6px; }
    #fixed-block { }
    #fixed-clip { transform:translate(0,0); width:200px; height:20px; overflow:hidden; margin-top:300px; margin-left:80px; }
    #fixed-clipped { position:fixed; left:90px; top:310px; width:40px; height:40px; }
    #backdrop-block { backdrop-filter:blur(2px); }
    #backdrop-control { position:absolute; left:620px; top:700px; width:120px; height:32px; pointer-events:auto; }
    #backdrop-clip-block { backdrop-filter:blur(2px); width:200px; height:20px; overflow:hidden; margin-top:100px; margin-left:580px; }
    #backdrop-clipped { position:fixed; left:590px; top:410px; width:40px; height:40px; }
    #clip-outside-backdrop { width:200px; height:20px; overflow:hidden; margin-top:50px; margin-left:580px; }
    #backdrop-inside-clip { backdrop-filter:blur(2px); }
    #ancestor-clipped { position:fixed; left:590px; top:510px; width:40px; height:40px; }
  </style><main id="fixed-scope">
    <div id="outer"><div id="content"></div><div id="fixed-overlay"><div id="nested-dialog-content"><button id="fixed-control">Visible fixed dialog control</button></div></div></div>
    <button id="rounded">Rounded target</button>
    <div id="fixed-block"><div id="fixed-clip"><button id="fixed-clipped">Actually clipped</button></div></div>
    <div id="backdrop-block"><div id="fixed-overlay"><button id="backdrop-control">Visible backdrop containing block</button></div></div>
    <div id="backdrop-clip-block"><button id="backdrop-clipped">Clipped backdrop containing block</button></div>
    <div id="clip-outside-backdrop"><div id="backdrop-inside-clip"><button id="ancestor-clipped">Ancestor clips containing block</button></div></div>
  </main>`);
    const fixedObservations = await fixedPage.evaluate(inspectBrowserTargets, {
      selector: "#fixed-scope",
      minTargets: 6,
      maxTargets: 6,
      minimum: 24,
    });
    assert.equal(fixedObservations.error, undefined);
    const fixedMeasurement = await fixedPage.evaluate(
      measureBrowserTargets,
      fixedObservations,
    );
    assert.equal(fixedMeasurement.error, undefined);
    const fixedDecisions = targetProtocol(fixedMeasurement.targets);
    for (const id of ["fixed-control", "rounded", "backdrop-control"]) {
      const item = fixedDecisions.targets.find((target) => target.id === id);
      assert.equal(
        item.outOfProtocol,
        false,
        `${id}: ${JSON.stringify(item.physicalReasons)}`,
      );
      assert.equal(item.physicalMatch, true);
    }
    assert.ok(
      fixedDecisions.targets
        .find(({ id }) => id === "rounded")
        .hitSamples.some(({ source }) => source === "inside rounded boundary"),
    );
    for (const id of ["fixed-clipped", "backdrop-clipped", "ancestor-clipped"]) {
      const clipped = fixedDecisions.targets.find((target) => target.id === id);
      assert.equal(
        clipped.physicalMatch,
        false,
        `${id}: actual fixed-containing-block clipping must not be removed`,
      );
      assert.ok(
        clipped.physicalReasons.some((reason) => reason.includes("clipped")),
      );
    }
    assert.equal(fixedMeasurement.scrollBaselineRestored, true);

    // A label's siblings are not owned by its native control. In the real
    // sidebar the search label's parent also contains the entire Session nav;
    // sibling exclusion would erase the nav and its roving treeitem targets.
    await page.setContent(
      `<style>aside { width: 360px; } nav { height: 100px; overflow: auto; } button, [role="treeitem"] { display: block; width: 160px; height: 30px; }</style><aside><label>Search <input /></label><nav id="sessions" aria-label="Sessions"><div id="tree-row" role="treeitem" tabindex="-1"><button id="session-action">Open Session</button></div><button id="more">Show more</button></nav></aside>`,
    );
    const scoped = await page.evaluate(inspectBrowserTargets, {
      selector: "#sessions",
      minTargets: 3,
      maxTargets: 3,
      minimum: 24,
    });
    assert.deepEqual(scoped.errors, []);
    assert.deepEqual(scoped.targets.map(({ role }) => role).sort(), [
      "button",
      "button",
      "treeitem",
    ]);
    assert.equal(
      scoped.targets.find(({ id }) => id === "tree-row")?.tabIndex,
      -1,
    );

    await page.setContent(`<style>
    #permanent { width:100px; height:40px; box-shadow: 0 0 5px black; outline:none; }
    #permanent:focus-visible { box-shadow: 0 0 5px black; }
    #invisible:focus-visible { outline:2px solid rgba(0,0,0,0); }
    #association:focus-within { box-shadow:0 0 0 4px black; }
    #association-transition { transition: box-shadow 160ms linear; }
    #association-transition:focus-within { box-shadow:0 0 0 4px black; }
    #child, #nested-child, #transition-child { outline:none; box-shadow:none; }
    #stale-unrelated { box-shadow: 0 4px 12px black; }
    #association-unrelated { box-shadow: 0 0 0 2px black; }
    #association-unrelated:focus-within { box-shadow: 0 0 0 4px black; }
    #direct:focus-visible { outline:3px solid black; }
  </style><button id="permanent">Permanent</button><button id="invisible">Invisible</button><div id="association"><button id="child">Associated</button></div><div id="association-transition"><button id="transition-child">Transition-associated</button></div><div id="stale-unrelated"><div id="association-unrelated"><button id="nested-child">Nested associated</button></div></div><button id="direct">Direct</button>`);
    for (const [id, passes, kind] of [
      ["permanent", false, "none"],
      ["invisible", false, "none"],
      ["child", true, "associated"],
      ["transition-child", true, "associated"],
      ["nested-child", true, "associated"],
      ["direct", true, "direct"],
    ]) {
      if (id === "direct") await page.locator("#nested-child").press("Tab");
      else await page.locator(`#${id}`).focus();
      const result = await page.evaluate(compareFocusPaint);
      assert.equal(result.passes, passes, `${id}: ${JSON.stringify(result)}`);
      assert.equal(result.kind, kind, `${id}: ${JSON.stringify(result)}`);
      assert.equal(result.restored, true);
      assert.equal(
        await page
          .locator(`#${id}`)
          .evaluate((element) => document.activeElement === element),
        true,
      );
      console.log("EXPECTED FOCUS PROBE", id, result.kind, result.passes);
    }
  },
);

test(
  "live production-browser gate is explicit and reports totals",
  { skip: process.env.ROUND4_LIVE_BROWSER_TEST !== "1" },
  async (t) => {
    const temp = await mkdtemp(
      path.join(process.env.TMPDIR || os.tmpdir(), "round4-harness-"),
    );
    t.after(() => rm(temp, { recursive: true, force: true }));
    const artifact = path.join(temp, "evidence.json");
    const script = new URL("./round4-keyboard-evidence.mjs", import.meta.url);
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [script, "--run", "--output", artifact],
        {
          cwd: new URL("..", import.meta.url),
          env: { ...process.env, TMPDIR: process.env.TMPDIR || os.tmpdir() },
          stdio: "inherit",
        },
      );
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(exitCode, 0);
    const evidence = JSON.parse(await readFile(artifact, "utf8"));
    assert.equal(evidence.protocol, ROUND4_TARGET_AUDITOR_FORMAT);
    assert.match(evidence.run.serverAddress, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(evidence.summary.scenarios >= 3);
    assert.equal(evidence.summary.targetFailures, 0);
    assert.equal(evidence.summary.keyboardFailures, 0);
  },
);
