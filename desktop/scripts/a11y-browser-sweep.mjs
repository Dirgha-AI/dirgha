#!/usr/bin/env node
/**
 * Real-browser axe-core sweep for the Desktop web shell and the real App
 * shell mounted by the screenshot harness (deterministic fake runtime).
 *
 * Writes a deterministic JSON artifact (no timestamps) to
 * desktop/evidence/a11y/axe-browser-report.json.
 *
 * Usage:
 *   cd desktop
 *   npm run build:web
 *   node scripts/a11y-browser-sweep.mjs
 *   node scripts/a11y-browser-sweep.mjs --widths=320,1440 --states=onboarding
 *   node scripts/a11y-browser-sweep.mjs --chromium=/path/to/chrome
 *
 * Requires a prior `npm run build:web` (dist/ + dist/web-build.json) and a
 * Chromium available to Playwright. Exits 1 on serious/critical violations,
 * non-contrast incomplete nodes such as invalid ARIA references, page errors
 * or failed states; the artifact is still written.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { countSemanticIncomplete } from "./a11y-semantic-incomplete.mjs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createServer, preview } from "vite";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const HEIGHTS = { 320: 800, 768: 1024, 1440: 900 };
const WIDTHS = [320, 768, 1440];
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const ALL_STATES = [
  "web-shell-no-backend",
  "onboarding",
  "chat-thread",
  "plan-review",
  "artifacts",
  "notifications",
  "settings-updates",
  "settings-search",
  "enterprise-control-plane",
  "enterprise-evidence",
  "command-palette",
];
const HARNESS_SCENES = new Set([
  "onboarding",
  "chat-thread",
  "plan-review",
  "artifacts",
  "notifications",
  "settings-updates",
  "settings-search",
  "enterprise-control-plane",
  "enterprise-evidence",
  "command-palette",
]);
const ANIMATION_FREE_CSS =
  "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";

function parseArgs(argv) {
  const options = {
    widths: [...WIDTHS],
    states: [...ALL_STATES],
    out: resolve(DESKTOP_ROOT, "evidence", "a11y", "axe-browser-report.json"),
    chromium: null,
  };
  for (const argument of argv) {
    if (argument.startsWith("--widths=")) {
      options.widths = argument
        .slice("--widths=".length)
        .split(",")
        .map((value) => Number(value.trim()))
        .filter((value) => value in HEIGHTS);
    } else if (argument.startsWith("--states=")) {
      options.states = argument
        .slice("--states=".length)
        .split(",")
        .map((value) => value.trim())
        .filter((value) => ALL_STATES.includes(value));
    } else if (argument.startsWith("--out=")) {
      options.out = resolve(argument.slice("--out=".length));
    } else if (argument.startsWith("--chromium=")) {
      options.chromium = argument.slice("--chromium=".length);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (options.widths.length === 0) throw new Error("No valid widths given.");
  if (options.states.length === 0) throw new Error("No valid states given.");
  return options;
}

function cachedPlaywrightChromium() {
  const caches = [
    join(homedir(), ".cache", "ms-playwright"),
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "ms-playwright")
      : null,
  ].filter((cache) => typeof cache === "string" && existsSync(cache));
  const candidates = [];
  for (const cache of caches) {
    for (const entry of readdirSync(cache).sort().reverse()) {
      if (entry.startsWith("chromium-")) {
        for (const folder of ["chrome-linux64", "chrome-linux", "chrome-win64"]) {
          candidates.push(
            join(
              cache,
              entry,
              folder,
              folder === "chrome-win64" ? "chrome.exe" : "chrome",
            ),
          );
        }
      }
      if (entry.startsWith("chromium_headless_shell-")) {
        for (const folder of [
          "chrome-headless-shell-linux64",
          "chrome-headless-shell-win64",
        ]) {
          candidates.push(
            join(
              cache,
              entry,
              folder,
              folder.endsWith("win64")
                ? "chrome-headless-shell.exe"
                : "chrome-headless-shell",
            ),
          );
        }
      }
    }
  }
  return candidates;
}

function executableCandidates() {
  return [
    process.env.A11Y_BROWSER_CHROMIUM,
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
    ...cachedPlaywrightChromium(),
  ].filter(
    (candidate) => typeof candidate === "string" && existsSync(candidate),
  );
}

async function launchChromium(explicitPath = null) {
  const attempts = [];
  const candidates = explicitPath
    ? [explicitPath]
    : [undefined, ...executableCandidates()];
  for (const executablePath of candidates) {
    try {
      return await chromium.launch({
        headless: true,
        args: ["--no-sandbox"],
        ...(executablePath ? { executablePath } : {}),
      });
    } catch (error) {
      attempts.push(
        `${executablePath ?? "playwright-default"}: ${error.message.split("\n")[0]}`,
      );
    }
  }
  throw new Error(
    `No Chromium could be launched:\n${attempts.join("\n")}`,
  );
}

function findAxe() {
  const candidates = [
    process.env.AXE_PATH,
    join(DESKTOP_ROOT, "node_modules", "axe-core", "axe.min.js"),
  ].filter(Boolean);
  const found = candidates.find((path) => existsSync(path));
  if (!found) {
    throw new Error(
      "axe-core is required for the browser sweep; run npm ci in desktop/ or set AXE_PATH",
    );
  }
  return found;
}

function axeVersion(axePath) {
  try {
    const pkg = JSON.parse(
      readFileSync(join(dirname(axePath), "..", "package.json"), "utf8"),
    );
    if (pkg.name === "axe-core" && typeof pkg.version === "string") {
      return pkg.version;
    }
  } catch {
    // fall through to the desktop devDependency pin
  }
  const pkg = JSON.parse(
    readFileSync(join(DESKTOP_ROOT, "package.json"), "utf8"),
  );
  return pkg.devDependencies?.["axe-core"] ?? "unknown";
}

async function openSettings(page, width) {
  if (width <= 720) {
    await page
      .getByRole("button", { name: "Projects and Sessions" })
      .click();
  }
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  return dialog;
}

async function openDestination(page, width, name) {
  if (width <= 720) {
    await page
      .getByRole("button", { name: "Projects and Sessions" })
      .click();
  }
  await page.getByRole("button", { name, exact: true }).click();
}

async function prepareScene(page, state, width) {
  if (state === "onboarding") {
    await page.getByText("Get to your first Turn").waitFor();
    await page
      .getByRole("heading", { name: /Connect a model or Ollama/ })
      .waitFor();
    return;
  }

  await page
    .getByRole("heading", { name: "Add desktop screenshot evidence" })
    .waitFor();
  // Wait for replayed history before interacting: the checklist effect also
  // settles on these signals, so the shell is in its steady state.
  await page
    .getByText(/Implemented the screenshot matrix/)
    .first()
    .waitFor();

  if (state === "chat-thread") return;

  if (state === "command-palette") {
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    await dialog.waitFor({ state: "visible" });
    return;
  }
  if (state === "plan-review") {
    await page
      .getByText(/Here is the plan I propose/)
      .first()
      .waitFor();
    const plan = page.locator('[data-plan-editor="true"]');
    await plan.waitFor();
    await plan.scrollIntoViewIfNeeded();
    return;
  }
  if (state === "artifacts") {
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("tab", { name: /artifacts/i }).click();
    const artifactButton = page.getByRole("button", {
      name: /verification-report\.html/,
    });
    await artifactButton.waitFor();
    await artifactButton.click();
    await page.locator('iframe[title="Rendered preview"]').waitFor();
    return;
  }
  if (state === "notifications") {
    const dialog = await openSettings(page, width);
    await dialog
      .getByRole("button", { name: "Notifications", exact: true })
      .click();
    await dialog.getByRole("heading", { name: "Notifications" }).waitFor();
    return;
  }
  if (state === "settings-updates") {
    const dialog = await openSettings(page, width);
    await dialog
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "General", exact: true })
      .click();
    await dialog
      .getByRole("heading", { name: "Application updates" })
      .waitFor();
    await dialog.getByRole("button", { name: "Check for updates" }).click();
    const install = dialog.getByRole("button", { name: "Install 2.2.4" });
    await install.waitFor();
    await install.scrollIntoViewIfNeeded();
    return;
  }
  if (state === "settings-search") {
    const dialog = await openSettings(page, width);
    const search = dialog.getByRole("combobox", {
      name: "Search settings",
    });
    await search.click();
    await search.fill("theme");
    await dialog
      .getByRole("listbox", { name: "Settings search results" })
      .waitFor();
    return;
  }
  if (state === "enterprise-control-plane") {
    await openDestination(page, width, "Control plane");
    await page
      .getByRole("heading", { name: "Control plane", exact: true })
      .waitFor();
    await page.getByText("No control plane connection yet").first().waitFor();
    return;
  }
  if (state === "enterprise-evidence") {
    await openDestination(page, width, "Evidence");
    await page
      .getByRole("heading", { name: "Evidence", exact: true })
      .waitFor();
    return;
  }
  throw new Error(`Unknown state: ${state}`);
}

async function prepareWebAccessRequired(page) {
  // Wait for the browser runtime's connection-lost notice (or the access
  // notice) so the shell is settled before axe reads the rendered DOM.
  await page
    .waitForFunction(
      () => {
        const text = document.body?.innerText ?? "";
        return (
          text.includes("Connection to Dirgha lost") ||
          text.includes("Browser access required")
        );
      },
      { timeout: 20000 },
    )
    .catch(() => {});
  await page.waitForTimeout(3500);
}

async function waitForStableText(page, quietMs = 1500, timeoutMs = 10000) {
  const started = Date.now();
  let previous = null;
  let stableSince = Date.now();
  while (Date.now() - started < timeoutMs) {
    const text = await page.evaluate(() => document.body?.innerText ?? "");
    if (text === previous) {
      if (Date.now() - stableSince >= quietMs) return;
    } else {
      previous = text;
      stableSince = Date.now();
    }
    await page.waitForTimeout(150);
  }
}

async function runAxe(page, axePath) {
  await page.addScriptTag({ path: axePath });
  return page.evaluate(async (tags) => {
    const result = await window.axe.run(document, {
      runOnly: { type: "tag", values: tags },
    });
    const normalize = (list) =>
      list
        .map((entry) => ({
          id: entry.id,
          impact: entry.impact ?? null,
          help: entry.help,
          nodes: entry.nodes
            .map((node) => ({
              target: node.target.map((part) =>
                typeof part === "string" ? part : JSON.stringify(part),
              ),
              html: node.html,
              failureSummary: node.failureSummary ?? null,
            }))
            .sort((a, b) =>
              a.target.join(" ").localeCompare(b.target.join(" ")),
            ),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    return {
      testEngine: result.testEngine,
      violations: normalize(result.violations),
      incomplete: normalize(result.incomplete),
      passes: result.passes.length,
      inapplicable: result.inapplicable.length,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      bodyText: (document.body?.innerText ?? "").slice(0, 200),
    };
  }, AXE_TAGS);
}

function countViolations(violations) {
  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0, total: 0 };
  for (const violation of violations) {
    const impact = violation.impact in counts ? violation.impact : "minor";
    counts[impact] += violation.nodes.length;
    counts.total += violation.nodes.length;
  }
  return counts;
}

function summarizeRun(state, target, viewport, raw) {
  const violations = countViolations(raw.violations);
  return {
    state,
    target,
    viewport,
    violations,
    seriousOrCritical: violations.critical + violations.serious,
    violationIds: raw.violations.map((violation) => violation.id),
    incompleteIds: raw.incomplete.map((entry) => entry.id),
    semanticIncomplete: countSemanticIncomplete(raw.incomplete),
    passes: raw.passes,
    incomplete: raw.incomplete.reduce(
      (sum, entry) => sum + entry.nodes.length,
      0,
    ),
    inapplicable: raw.inapplicable,
    horizontalOverflow: raw.overflow,
    details: raw.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      nodes: violation.nodes.map((node) => ({
        target: node.target,
        html: node.html,
        failureSummary: node.failureSummary,
      })),
    })),
    incompleteDetails: raw.incomplete.map((entry) => ({
      id: entry.id,
      impact: entry.impact,
      nodes: entry.nodes.map((node) => ({
        target: node.target,
        html: node.html,
        failureSummary: node.failureSummary,
      })),
    })),
  };
}

function addViolations(total, violations) {
  for (const key of ["critical", "serious", "moderate", "minor", "total"]) {
    total[key] += violations[key];
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const distIndex = join(DESKTOP_ROOT, "dist", "index.html");
  const buildMetaPath = join(DESKTOP_ROOT, "dist", "web-build.json");
  if (!existsSync(distIndex) || !existsSync(buildMetaPath)) {
    throw new Error(
      "Desktop web build is missing; run `npm run build:web` in desktop/ first",
    );
  }
  const buildMeta = JSON.parse(readFileSync(buildMetaPath, "utf8"));
  const axePath = findAxe();
  const browser = await launchChromium(options.chromium);
  const browserVersion = browser.version();
  const server = await createServer({
    root: DESKTOP_ROOT,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Vite harness server did not expose a TCP port");
  }
  const harnessBase = `http://127.0.0.1:${address.port}`;
  const previewServer = await preview({
    root: DESKTOP_ROOT,
    logLevel: "error",
    preview: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  const previewUrl = previewServer.resolvedUrls?.local?.[0];
  if (!previewUrl) {
    throw new Error("Vite preview server did not expose a local URL");
  }
  const previewBase = previewUrl.replace(/\/$/, "");

  const runs = [];
  const totals = { critical: 0, serious: 0, moderate: 0, minor: 0, total: 0 };
  let semanticIncomplete = 0;
  let failed = false;
  try {
    for (const width of options.widths) {
      const height = HEIGHTS_SAFE(width);
      for (const state of options.states) {
        const target =
          state === "web-shell-no-backend" ? "web-build" : "screenshot-harness";
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: 1,
          reducedMotion: "reduce",
        });
        const page = await context.newPage();
        const pageErrors = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        try {
          if (state === "web-shell-no-backend") {
            await page.goto(`${previewBase}/`, {
              waitUntil: "domcontentloaded",
            });
            await prepareWebAccessRequired(page);
          } else {
            await page.goto(
              `${harnessBase}/screenshot.html?screen=${state === "command-palette" ? "chat-thread" : state}`,
              { waitUntil: "domcontentloaded" },
            );
            await prepareScene(page, state, width);
          }
          await waitForStableText(page);
          await page.evaluate(() => document.fonts.ready);
          await page.addStyleTag({ content: ANIMATION_FREE_CSS });
          await page.waitForTimeout(100);
          const raw = await runAxe(page, axePath);
          const run = summarizeRun(state, target, width, raw);
          run.pageErrors = pageErrors;
          if (pageErrors.length > 0) failed = true;
          if (run.seriousOrCritical > 0 || run.semanticIncomplete > 0) failed = true;
          addViolations(totals, run.violations);
          semanticIncomplete += run.semanticIncomplete;
          runs.push(run);
          console.log(
            `[a11y-browser] ${width}px ${state}: ${run.violations.total} violations ` +
              `(${run.violations.critical}C/${run.violations.serious}S/${run.violations.moderate}M/${run.violations.minor}m), ` +
              `${run.passes} passes, ${run.incomplete} incomplete` +
              (run.violationIds.length ? ` [${run.violationIds.join(", ")}]` : ""),
          );
        } catch (error) {
          failed = true;
          const message = error instanceof Error ? error.message : String(error);
          runs.push({
            state,
            target,
            viewport: width,
            error: message.split("\n")[0],
            pageErrors,
          });
          console.log(`[a11y-browser] ${width}px ${state}: ERROR ${message.split("\n")[0]}`);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
    await server.close();
    await previewServer.close();
  }

  const seriousOrCritical = totals.critical + totals.serious;
  const artifact = {
    schema: "dirgha.desktop.a11y.axe-browser-report/1",
    generator: "desktop/scripts/a11y-browser-sweep.mjs",
    axeCoreVersion: axeVersion(axePath),
    browserVersion,
    targets: {
      webBuild: {
        path: "desktop/dist",
        version: buildMeta.version ?? null,
        buildId: buildMeta.buildId ?? null,
        protocolVersion: buildMeta.protocolVersion ?? null,
        note: "Built web shell served by vite preview without a backend; renders the real shell with the runtime connection-lost notice and the onboarding/empty state.",
      },
      screenshotHarness: {
        entry: "desktop/screenshot.html",
        source: "desktop/src/screenshot/harness.tsx",
        note: "Real desktop App shell mounted against the committed deterministic fake runtime (desktop/src/screenshot/fixtures.ts); fixture data only, no network or sidecar calls.",
      },
    },
    standard: {
      tags: AXE_TAGS,
      colorContrast: "enabled",
      disabledRules: [],
      animationPolicy:
        "Animations and transitions are disabled after the state settles so contrast is measured on the final paint.",
    },
    viewports: options.widths,
    states: options.states,
    runs,
    totals,
    seriousOrCritical,
    semanticIncomplete,
    artifactSha256: null,
  };
  // Deterministic digest over the run data (not including the digest field).
  const digest = createHash("sha256")
    .update(JSON.stringify({ ...artifact, artifactSha256: undefined }))
    .digest("hex");
  artifact.artifactSha256 = digest;
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  console.log(
    `[a11y-browser] wrote ${options.out} (${runs.length} runs, ` +
      `${totals.total} violations, ${seriousOrCritical} serious/critical, ` +
      `${semanticIncomplete} semantic incomplete)`,
  );
  if (failed) process.exitCode = 1;
}

function HEIGHTS_SAFE(width) {
  const height = HEIGHTS[width];
  if (!height) throw new Error(`No viewport height configured for ${width}px`);
  return height;
}

await main();
