#!/usr/bin/env node
/**
 * Capture the Lab console at 320, 768 and 1440 px and run a serious/critical
 * axe sweep when axe-core is available on the machine.
 *
 * Usage:
 *   npx tsc -p packages/lab-console/tsconfig.json
 *   node scripts/capture-lab-console-screens.mjs [--out docs/lab/screenshots]
 *
 * Uses the repository's Playwright dev dependency and an already-installed
 * Chromium; it never downloads a browser.
 */

import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const { createConsoleServer } = await import(
  join(REPO, "packages", "lab-console", "dist", "packages", "lab-console", "src", "index.js")
);
const { CampaignEvidence } = await import(
  join(REPO, "packages", "lab-console", "dist", "packages", "lab-evidence", "src", "index.js")
);

const HMAC_KEY = "capture-lab-console-hmac-key";
const WIDTHS = [320, 768, 1440];

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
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

function findAxe() {
  const candidates = [
    process.env.AXE_PATH,
    join(REPO, "node_modules", "axe-core", "axe.min.js"),
    "/usr/lib/node_modules/lighthouse/node_modules/axe-core/axe.min.js",
  ].filter(Boolean);
  try {
    const require = createRequire(import.meta.url);
    candidates.unshift(require.resolve("axe-core/axe.min.js"));
  } catch {
    // axe-core is optional; the script reports that the sweep was skipped.
  }
  return candidates.find((path) => existsSync(path)) ?? null;
}

function writeJson(root, relativePath, value) {
  const target = join(root, ...relativePath.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(value, null, 2), "utf8");
}

function fixtureRoot() {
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
  writeJson(root, "evidence/signed.json", signed);
  writeJson(root, "evidence/unsigned.json", unsigned);
  writeJson(root, "evidence/tampered.json", tampered);
  return root;
}

async function main() {
  const outFlag = process.argv.indexOf("--out");
  const outDir = outFlag !== -1 ? resolve(process.argv[outFlag + 1]) : join(REPO, "docs", "lab", "screenshots");
  mkdirSync(outDir, { recursive: true });

  const root = fixtureRoot();
  const consoleServer = await createConsoleServer({ root, verificationKeys: { hmacKey: HMAC_KEY } });
  const axePath = findAxe();
  const browser = await chromium.launch({ executablePath: findChrome(), args: ["--no-sandbox"] });
  let failed = false;
  try {
    for (const width of WIDTHS) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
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
      });
      await page.click('button[aria-label="View report for evidence/signed.json"]');
      await page.waitForFunction(() => document.getElementById("report-badge")?.getAttribute("data-badge-status") === "verified");
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      const file = join(outDir, `lab-console-${width}.png`);
      await page.screenshot({ path: file, fullPage: true });

      let axeSummary = "axe skipped (axe-core not found)";
      if (axePath) {
        await page.addScriptTag({ path: axePath });
        const results = await page.evaluate(async () => {
          const result = await window.axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          });
          return result.violations.map((violation) => ({
            id: violation.id,
            impact: violation.impact,
            nodes: violation.nodes.length,
          }));
        });
        const serious = results.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
        axeSummary = `axe violations: ${results.length} total, ${serious.length} serious/critical` +
          (serious.length ? ` ${JSON.stringify(serious)}` : "");
        if (serious.length > 0) failed = true;
      }
      if (overflow) failed = true;
      if (externalRequests.length > 0) failed = true;
      console.log(`${width}px -> ${file} (overflow=${overflow}, externalRequests=${externalRequests.length}, ${axeSummary})`);
      await page.close();
    }
  } finally {
    await browser.close();
    await consoleServer.close();
    rmSync(root, { recursive: true, force: true });
  }
  if (failed) process.exitCode = 1;
}

await main();
