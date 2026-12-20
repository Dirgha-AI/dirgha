#!/usr/bin/env node
/**
 * Runs the desktop DOM suite at 320/768/1440 and records JUnit + JSON.
 *
 * The widths are passed to the suite through DESKTOP_VIEWPORT_WIDTH; the
 * suite installs window.innerWidth and the matchMedia answers itself. PNG
 * screenshots are NOT produced: jsdom has no renderer and this environment
 * has no browser or Electron harness. The report says so instead of pretending
 * a visual matrix ran.
 *
 * Usage:
 *   node scripts/run-width-matrix.mjs
 *   node scripts/run-width-matrix.mjs --widths=320,768 --suite=src/qa/widthMatrix.test.tsx
 *   node scripts/run-width-matrix.mjs --out=test-results/my-matrix
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function parseArgs(argv) {
  const options = {
    widths: [320, 768, 1440],
    suite: "src/qa/widthMatrix.test.tsx",
    out: "test-results/width-matrix",
  };
  for (const argument of argv) {
    if (argument.startsWith("--widths=")) {
      options.widths = argument
        .slice("--widths=".length)
        .split(",")
        .map((value) => Number(value.trim()))
        .filter((value) => Number.isInteger(value) && value > 0);
    } else if (argument.startsWith("--suite=")) {
      options.suite = argument.slice("--suite=".length);
    } else if (argument.startsWith("--out=")) {
      options.out = argument.slice("--out=".length);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (options.widths.length === 0) throw new Error("No valid widths given.");
  return options;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function toJUnit(report) {
  const suites = report.widths
    .map((entry) => {
      const failures = entry.tests.filter((test) => test.status === "failed");
      const cases = entry.tests
        .map((test) => {
          const time = (test.durationMs / 1000).toFixed(3);
          if (test.status === "failed") {
            return `    <testcase classname="${xmlEscape(`desktop-dom-${entry.width}`)}" name="${xmlEscape(test.name)}" time="${time}">
      <failure message="${xmlEscape(test.failure ?? "failed")}">${xmlEscape(test.failure ?? "failed")}</failure>
    </testcase>`;
          }
          return `    <testcase classname="${xmlEscape(`desktop-dom-${entry.width}`)}" name="${xmlEscape(test.name)}" time="${time}" />`;
        })
        .join("\n");
      return `  <testsuite name="desktop DOM @ ${entry.width}px" tests="${entry.tests.length}" failures="${failures.length}" errors="${entry.error ? 1 : 0}" time="${(entry.durationMs / 1000).toFixed(3)}">
${cases}
  </testsuite>`;
    })
    .join("\n");
  const totals = report.totals;
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="desktop-width-matrix" tests="${totals.tests}" failures="${totals.failed}" errors="${totals.errors}">
${suites}
</testsuites>
`;
}

const options = parseArgs(process.argv.slice(2));
const desktopRoot = resolve(import.meta.dirname, "..");
const outDir = resolve(desktopRoot, options.out);
mkdirSync(outDir, { recursive: true });

const vitest = join(desktopRoot, "node_modules", "vitest", "vitest.mjs");
if (!existsSync(vitest)) {
  console.error(`[width-matrix] vitest not found at ${vitest}; run npm ci first.`);
  process.exit(2);
}

const widths = [];
for (const width of options.widths) {
  const jsonFile = join(outDir, `width-${width}.json`);
  console.log(`[width-matrix] ${width}px: running ${options.suite}`);
  const run = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      options.suite,
      "--reporter=json",
      `--outputFile=${jsonFile}`,
    ],
    {
      cwd: desktopRoot,
      env: { ...process.env, DESKTOP_VIEWPORT_WIDTH: String(width) },
      encoding: "utf8",
    },
  );

  const entry = {
    width,
    exitCode: run.status,
    durationMs: 0,
    tests: [],
    error: null,
  };
  if (!existsSync(jsonFile)) {
    entry.error = `vitest produced no JSON report (exit ${run.status}).`;
    entry.tests = [
      {
        name: "suite execution",
        status: "failed",
        durationMs: 0,
        failure: entry.error,
      },
    ];
    widths.push(entry);
    continue;
  }

  const json = JSON.parse(readFileSync(jsonFile, "utf8"));
  entry.durationMs = json.testResults.reduce(
    (sum, file) => sum + (file.endTime - file.startTime),
    0,
  );
  entry.tests = json.testResults.flatMap((file) =>
    file.assertionResults.map((test) => ({
      name: `${test.ancestorTitles.join(" > ")} > ${test.title}`.replace(
        /^ > /,
        "",
      ),
      status: test.status,
      durationMs: test.duration ?? 0,
      failure:
        test.status === "failed" ? test.failureMessages.join("\n") : undefined,
    })),
  );
  const passed = entry.tests.filter((test) => test.status === "passed").length;
  const failed = entry.tests.filter((test) => test.status === "failed").length;
  console.log(`[width-matrix] ${width}px: ${passed} passed, ${failed} failed`);
  widths.push(entry);
}

const totals = widths.reduce(
  (sum, entry) => {
    sum.tests += entry.tests.length;
    sum.passed += entry.tests.filter((test) => test.status === "passed").length;
    sum.failed += entry.tests.filter((test) => test.status === "failed").length;
    if (entry.error) sum.errors += 1;
    return sum;
  },
  { tests: 0, passed: 0, failed: 0, errors: 0 },
);

const report = {
  generatedAt: new Date().toISOString(),
  suite: options.suite,
  widths: widths.map((entry) => ({
    width: entry.width,
    exitCode: entry.exitCode,
    durationMs: entry.durationMs,
    error: entry.error,
    passed: entry.tests.filter((test) => test.status === "passed").length,
    failed: entry.tests.filter((test) => test.status === "failed").length,
    tests: entry.tests,
  })),
  totals,
  visualEvidence: {
    screenshots: false,
    reason:
      "No browser or Electron harness is available in this environment; jsdom cannot render pixels. DOM assertions and JUnit/JSON results are recorded instead.",
  },
};

writeFileSync(
  join(outDir, "width-matrix.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
writeFileSync(join(outDir, "width-matrix.xml"), toJUnit(report));

console.log(
  `[width-matrix] ${totals.tests} tests across ${widths.length} widths: ` +
    `${totals.passed} passed, ${totals.failed} failed, ${totals.errors} suite errors`,
);
console.log(`[width-matrix] report: ${join(options.out, "width-matrix.json")}`);
console.log(
  "[width-matrix] screenshots: not captured (no browser/Electron harness; DOM-only matrix)",
);

process.exitCode = totals.failed > 0 || totals.errors > 0 ? 1 : 0;
