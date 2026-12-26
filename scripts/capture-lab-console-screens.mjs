#!/usr/bin/env node
/**
 * Capture the installed local Lab console and run axe's default-enabled rules
 * at 320, 768 and 1440 px. Raw rule results are committed as JSON evidence.
 *
 * Usage:
 *   npm run capture:lab-console
 *   node scripts/capture-lab-console-screens.mjs [--out docs/lab/screenshots]
 *                                                [--evidence-out docs/lab/evidence]
 *
 * Uses the repository's Playwright and axe-core dev dependencies and an
 * already-installed Chromium; it never downloads a browser.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CONSOLE_MODULE = join(REPO, "packages", "lab-console", "dist", "packages", "lab-console", "src", "index.js");
const EVIDENCE_MODULE = join(REPO, "packages", "lab-console", "dist", "packages", "lab-evidence", "src", "index.js");
const HMAC_KEY = "capture-lab-console-hmac-key";
const SIGNED_PATH = "evidence/signed.json";
const WIDTHS = [320, 768, 1440];

function findChrome(env = process.env) {
  const candidates = [
    env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    const dirs = readdirSync(cache)
      .filter((name) => name.startsWith("chromium"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const suffix of [
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
        "chrome-headless-shell-linux64/chrome-headless-shell",
      ]) {
        candidates.push(join(cache, dir, suffix));
      }
    }
  }
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error("no Chromium found; set CHROME_PATH");
  return found;
}

/** Resolve the pinned dependency. A missing scanner is never a skipped gate. */
export function requireAxePath({
  env = process.env,
  resolveModule = (id) => createRequire(import.meta.url).resolve(id),
  fileExists = existsSync,
} = {}) {
  const configured = env.AXE_PATH?.trim();
  if (configured) {
    const path = resolve(configured);
    if (!fileExists(path)) throw new Error(`AXE_PATH does not exist: ${path}`);
    return path;
  }
  let path;
  try {
    path = resolveModule("axe-core/axe.min.js");
  } catch (cause) {
    throw new Error("axe-core is required; run npm ci before capturing Lab console evidence", { cause });
  }
  if (!fileExists(path)) throw new Error(`axe-core resolved to a missing file: ${path}; run npm ci`);
  return path;
}

/** Keep the known server contract in one testable place; keys never enter evidence. */
export function consoleServerOptions(root) {
  return { root, hmacKey: HMAC_KEY };
}

function signedApiVerified(api) {
  return (
    api.status === 200 && api.body.ok === true && api.body.verified === true &&
    api.body.trust === "hmac-sha256-dev" && Array.isArray(api.body.errors) && api.body.errors.length === 0
  );
}

/** Every axe violation is a failure, regardless of impact. */
export function targetFailures({ axeResult, overflow, externalRequests, verification }) {
  const failures = [];
  const api = verification.api;
  if (!signedApiVerified(api)) {
    failures.push("signed fixture did not verify through /api/evidence with hmac-sha256-dev");
  }
  if (verification.inventorySignedStatus !== "verified") {
    failures.push(`signed inventory badge was ${JSON.stringify(verification.inventorySignedStatus)}, expected "verified"`);
  }
  if (verification.reportStatus !== "verified") {
    failures.push(`signed report badge was ${JSON.stringify(verification.reportStatus)}, expected "verified"`);
  }
  if (overflow) failures.push("page has horizontal overflow");
  for (const url of externalRequests) failures.push(`external request: ${url}`);
  for (const violation of axeResult.violations) {
    failures.push(`axe ${violation.id} (${violation.impact ?? "unknown"}): ${violation.nodes.length} node(s)`);
  }
  return failures;
}

/** Preserve raw axe rule records while using the evidence vocabulary. */
export function evidenceDocument({ source, tool, browser, steps, target, axeResult }) {
  const { violations, incomplete, passes, inapplicable, ...axeMetadata } = axeResult;
  return {
    schema: "dirgha.lab.console-accessibility-evidence/1",
    source,
    tool,
    browser,
    steps,
    target,
    axe: axeMetadata,
    findings: violations,
    incomplete,
    passes,
    inapplicable,
  };
}

function parseArgs(argv) {
  const options = {
    outDir: join(REPO, "docs", "lab", "screenshots"),
    evidenceDir: join(REPO, "docs", "lab", "evidence"),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag !== "--out" && flag !== "--evidence-out") throw new Error(`unknown argument: ${flag}`);
    const value = argv[++index];
    if (!value) throw new Error(`${flag} needs a directory`);
    if (flag === "--out") options.outDir = resolve(value);
    else options.evidenceDir = resolve(value);
  }
  return options;
}

function writeJson(root, relativePath, value) {
  const target = join(root, ...relativePath.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function fixtureRoot(CampaignEvidence) {
  const root = mkdtempSync(join(tmpdir(), "dirgha-lab-console-shots-"));
  const protocol = JSON.parse(readFileSync(join(REPO, "examples", "lab-workcell", "protocol.json"), "utf8"));
  const workcell = JSON.parse(readFileSync(join(REPO, "examples", "lab-workcell", "workcell.json"), "utf8"));
  writeJson(root, "protocols/thermostability.json", protocol);
  writeJson(root, "workcells/reference.json", workcell);

  function bundle(campaignId, seal) {
    const evidence = new CampaignEvidence({
      schema: "dirgha.lab.campaign-manifest/1",
      campaign_id: campaignId,
      protocol: { protocol_id: protocol.protocol_id, version: protocol.version, sha256: "a".repeat(64) },
      workcell_id: workcell.workcell_id,
      created_at: "2026-12-16T00:00:00.000Z",
      agent: "lab-console-capture",
      provenance: "simulated",
    });
    evidence.append("campaign_started", { campaign_id: campaignId, seed: 7 });
    evidence.append("measurement", { sample_id: "sample-a", value: 62.4, unit: "C" });
    evidence.append("measurement", { sample_id: "sample-b", value: 67.8, unit: "C" });
    evidence.append("campaign_completed", { best_value: 67.8, total_cost_cents: 12 });
    evidence.attachArtifact({ sha256: "b".repeat(64), uri: "artifact://plate-1", media_type: "application/json" });
    seal(evidence);
    return JSON.parse(JSON.stringify(evidence.toBundle()));
  }

  const signed = bundle("capture-signed", (evidence) => evidence.seal({ scheme: "hmac-sha256-dev", key: HMAC_KEY }));
  const unsigned = bundle("capture-unsigned", (evidence) => evidence.seal({ scheme: "unsigned-dev" }));
  const tampered = JSON.parse(JSON.stringify(unsigned));
  tampered.events[1].payload.value = 99;
  writeJson(root, SIGNED_PATH, signed);
  writeJson(root, "evidence/unsigned.json", unsigned);
  writeJson(root, "evidence/tampered.json", tampered);
  return root;
}

function displayPath(path) {
  const local = relative(REPO, path);
  return local && !local.startsWith("..") && !isAbsolute(local) ? local : path;
}

export async function runCapture({
  argv = process.argv.slice(2),
  env = process.env,
  resolveModule,
} = {}) {
  const { outDir, evidenceDir } = parseArgs(argv);
  const axePath = requireAxePath({ env, ...(resolveModule ? { resolveModule } : {}) });
  const chromePath = findChrome(env);
  const [{ chromium }, { createConsoleServer }, { CampaignEvidence }] = await Promise.all([
    import("playwright"),
    import(CONSOLE_MODULE),
    import(EVIDENCE_MODULE),
  ]);
  const moduleRequire = createRequire(import.meta.url);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });

  const root = fixtureRoot(CampaignEvidence);
  let consoleServer;
  let browser;
  const failures = [];
  const targets = [];
  try {
    consoleServer = await createConsoleServer(consoleServerOptions(root));
    browser = await chromium.launch({ executablePath: chromePath, args: ["--no-sandbox"] });
    const commonSource = {
      type: "built-local-console",
      package: "@dirgha/lab-console",
      module: "packages/lab-console/dist/packages/lab-console/src/index.js",
      fixture: {
        generator: "packages/lab-evidence CampaignEvidence",
        protocol: "examples/lab-workcell/protocol.json",
        workcell: "examples/lab-workcell/workcell.json",
        evidence: [SIGNED_PATH, "evidence/unsigned.json", "evidence/tampered.json"],
        signedScheme: "hmac-sha256-dev",
      },
    };
    for (const width of WIDTHS) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: "light" });
      const externalRequests = [];
      page.on("request", (request) => {
        const url = request.url();
        if (!url.startsWith(consoleServer.url) && !url.startsWith("data:") && !url.startsWith("blob:")) {
          externalRequests.push(url);
        }
      });
      await page.goto(consoleServer.url, { waitUntil: "networkidle" });
      await page.waitForFunction(() => {
        const rows = Array.from(document.querySelectorAll("#artifact-rows tr"));
        return rows.length >= 5 && rows.every((row) => {
          const badge = row.querySelector(".badge");
          return badge && badge.getAttribute("data-badge-status") !== "pending";
        });
      }, undefined, { timeout: 15_000 });
      const inventory = await page.evaluate(() => Array.from(document.querySelectorAll("#artifact-rows tr")).map((row) => ({
        path: row.querySelector("td")?.textContent ?? "",
        status: row.querySelector(".badge")?.getAttribute("data-badge-status") ?? null,
      })));
      const api = await page.evaluate(async (path) => {
        const response = await fetch(`/api/evidence?path=${encodeURIComponent(path)}`);
        return { status: response.status, body: await response.json() };
      }, SIGNED_PATH);
      await page.click(`button[aria-label="View report for ${SIGNED_PATH}"]`);
      await page.waitForFunction((path) => {
        const status = document.getElementById("report-status")?.textContent ?? "";
        return status === `Showing report for ${path}.` || status === "Could not load the report.";
      }, SIGNED_PATH, { timeout: 15_000 });
      const reportStatus = await page.locator("#report-badge").getAttribute("data-badge-status");
      const reportLabel = await page.locator("#report-badge").textContent();
      const layout = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      }));
      const file = join(outDir, `lab-console-${width}.png`);
      await page.screenshot({ path: file, fullPage: true });

      await page.addScriptTag({ path: axePath });
      const axeResult = await page.evaluate(async () => window.axe.run(document, {
        rules: { "color-contrast": { enabled: true } },
      }));
      const verification = {
        api,
        inventorySignedStatus: inventory.find((row) => row.path === SIGNED_PATH)?.status ?? null,
        reportStatus,
      };
      const targetFailureList = targetFailures({ axeResult, overflow: layout.overflow, externalRequests, verification });
      const screenshot = displayPath(file);
      const evidencePath = join(evidenceDir, `lab-console-a11y-${width}.json`);
      const steps = [
        { name: "load-built-local-console", status: "passed", url: consoleServer.url },
        { name: "settle-inventory-verification", status: "passed", rows: inventory },
        { name: "verify-signed-fixture-api", status: signedApiVerified(api) ? "passed" : "failed", response: api },
        { name: "open-signed-report", status: reportStatus === "verified" ? "passed" : "failed", badgeStatus: reportStatus, badgeLabel: reportLabel },
        { name: "check-horizontal-overflow", status: layout.overflow ? "failed" : "passed", ...layout },
        { name: "check-offline-requests", status: externalRequests.length ? "failed" : "passed", externalRequests },
        {
          name: "run-default-enabled-axe",
          status: "completed",
          coverage: "default-enabled",
          colorContrastEnabled: true,
          defaultDisabledRulesEvaluated: false,
        },
        { name: "capture-full-page-screenshot", status: "passed", path: screenshot },
      ];
      const target = {
        viewport: { width, height: 900, deviceScaleFactor: 1, colorScheme: "light" },
        screenshot,
        verification,
        failures: targetFailureList,
        counts: {
          findings: axeResult.violations.length,
          incomplete: axeResult.incomplete.length,
          passes: axeResult.passes.length,
          inapplicable: axeResult.inapplicable.length,
        },
      };
      const document = evidenceDocument({
        source: commonSource,
        tool: {
          name: "axe-core",
          version: axeResult.testEngine.version,
          runner: "Playwright",
          runnerVersion: moduleRequire("playwright/package.json").version,
          options: { rules: { "color-contrast": { enabled: true } } },
        },
        browser: { name: "Chromium", version: browser.version(), executablePath: chromePath, headless: true },
        steps,
        target,
        axeResult,
      });
      writeJson(evidenceDir, `lab-console-a11y-${width}.json`, document);
      targets.push({ width, evidencePath: displayPath(evidencePath), ...target.counts, failures: targetFailureList.length });
      for (const failure of targetFailureList) failures.push(`${width}px: ${failure}`);
      console.log(
        `${width}px -> ${file} (overflow=${layout.overflow}, externalRequests=${externalRequests.length}, ` +
        `axe=${axeResult.violations.length} findings/${axeResult.incomplete.length} incomplete/${axeResult.passes.length} passes, ` +
        `failures=${targetFailureList.length})`,
      );
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    if (consoleServer) await consoleServer.close();
    rmSync(root, { recursive: true, force: true });
  }
  return { failures, targets };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { failures } = await runCapture();
    if (failures.length > 0) {
      for (const failure of failures) console.error(`FAIL ${failure}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`Lab console capture failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
