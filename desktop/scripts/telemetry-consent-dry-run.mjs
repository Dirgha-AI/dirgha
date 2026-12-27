#!/usr/bin/env node
/**
 * Recorded dry run for the first-run telemetry consent dialog at the window
 * sizes the desktop shell actually opens at: the 1440×900 default, 1152×720
 * (the same window at 125% scaling), 1024×640, the 360×680 minimum and a
 * 360×560 stress height.
 *
 * It renders the real TelemetryConsentPrompt in Chromium through a temporary
 * Vite root (the desktop source is copied; only the client is memory
 * storage), then asserts the properties a user depends on:
 *   - the dialog fits the viewport and stays compact (<= 560px tall);
 *   - the title, the disclosure and both answers are on screen on open;
 *   - the dialog does not auto-scroll (scrollTop 0) and nothing overflows
 *     horizontally;
 *   - opening the disclosure scrolls only the body; the footer stays pinned
 *     and both answers stay hit-testable;
 *   - a raw mouse click on "Keep usage data off" records opted-out;
 *   - Enter on the default focus keeps data off; Tab reaches opt-in and
 *     Enter opts in; Escape keeps data off; Shift+Tab reaches the summary
 *     and Enter opens the disclosure.
 *
 * Usage:
 *   node scripts/telemetry-consent-dry-run.mjs [--out=artifacts/telemetry-consent-dry-run]
 * DIRGHA_CHROME_PATH overrides the Chromium binary.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..");
const repo = path.resolve(desktop, "..");

function parseArgs(argv) {
  const options = {
    out: path.join(repo, "artifacts", "telemetry-consent-dry-run"),
  };
  for (const argument of argv) {
    if (argument.startsWith("--out=")) {
      options.out = path.resolve(argument.slice("--out=".length));
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const sourceRequire = createRequire(path.join(desktop, "package.json"));
const { createServer } = await import(
  pathToFileURL(sourceRequire.resolve("vite")).href
);
const playwright = await import(
  pathToFileURL(sourceRequire.resolve("playwright")).href
);
const { chromium } = playwright.default ?? playwright;

const chromeCandidates = [
  process.env.DIRGHA_CHROME_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
].filter(Boolean);
const chrome = chromeCandidates.find((candidate) => existsSync(candidate));
assert(chrome, "No Chromium binary found; set DIRGHA_CHROME_PATH");

const VIEWPORTS = [
  { width: 1440, height: 900, label: "default 1440×900" },
  { width: 1152, height: 720, label: "125% scaling 1152×720" },
  { width: 1024, height: 640, label: "small 1024×640" },
  { width: 360, height: 680, label: "minimum 360×680" },
  { width: 360, height: 560, label: "stress 360×560" },
];

const HARNESS_ENTRY = `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initI18n } from "../app/i18n";
import { TelemetryConsentPrompt } from "../features/telemetry/TelemetryConsentPrompt";
import { createTelemetryClient } from "../features/telemetry/telemetryClient";
import "../styles/fonts.css";
import "../styles/tokens.css";

initI18n();
const data = new Map<string, string>();
const storage = {
  getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => void data.set(key, value),
};
const client = createTelemetryClient({ storage, transport: async () => false });
(window as unknown as { __telemetry: typeof client }).__telemetry = client;
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <main style={{ padding: 24, color: "var(--text-primary)" }}>
      <h1>Dirgha</h1>
      <p>Background app content behind the first-run consent dialog.</p>
    </main>
    <TelemetryConsentPrompt client={client} />
  </StrictMode>,
);
`;

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Telemetry consent dry run</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/__dryrun__/telemetryConsent.tsx"></script>
  </body>
</html>
`;

const runtimeRoot = await mkdtemp(path.join(tmpdir(), "dirgha-telemetry-dry-run-"));
const staging = path.join(runtimeRoot, "staging");
let server;
let browser;
const report = {
  generatedAt: new Date().toISOString(),
  browser: null,
  viewports: [],
  checks: [],
  passed: 0,
  failed: 0,
};

function check(scope, name, ok, detail) {
  report.checks.push({ scope, name, ok: Boolean(ok), detail });
  if (ok) report.passed += 1;
  else report.failed += 1;
}

try {
  await cp(path.join(desktop, "src"), path.join(runtimeRoot, "src"), {
    recursive: true,
  });
  if (existsSync(path.join(desktop, "public"))) {
    await cp(path.join(desktop, "public"), path.join(runtimeRoot, "public"), {
      recursive: true,
    });
  }
  for (const file of ["tsconfig.json", "package.json", "package-lock.json"]) {
    await cp(path.join(desktop, file), path.join(runtimeRoot, file));
  }
  await symlink(
    path.join(desktop, "node_modules"),
    path.join(runtimeRoot, "node_modules"),
    "dir",
  );
  await mkdir(path.join(runtimeRoot, "src", "__dryrun__"), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, "src", "__dryrun__", "telemetryConsent.tsx"),
    HARNESS_ENTRY,
  );
  await writeFile(
    path.join(runtimeRoot, "telemetry-harness.html"),
    HARNESS_HTML,
  );

  server = await createServer({
    root: runtimeRoot,
    cacheDir: path.join(runtimeRoot, ".vite-cache"),
    configFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: true, watch: null },
  });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const url = `${origin}/telemetry-harness.html`;

  browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ["--no-sandbox"],
  });
  report.browser = browser.version();

  await mkdir(staging, { recursive: true });

  for (const viewport of VIEWPORTS) {
    const scope = `${viewport.width}x${viewport.height}`;
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    const open = async () => {
      await page.goto(url, { waitUntil: "networkidle" });
      await page.waitForSelector("[role=alertdialog]", { timeout: 15000 });
      await page.waitForTimeout(250);
    };
    const measure = () =>
      page.evaluate(() => {
        const dialog = document.querySelector("[role=alertdialog]");
        const rect = dialog.getBoundingClientRect();
        const body = document.querySelector(
          "[data-testid=telemetry-consent-body]",
        );
        const button = (id) => {
          const element = document.querySelector(`[data-testid=${id}]`);
          const box = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          );
          return {
            x: Math.round(box.x),
            y: Math.round(box.y),
            w: Math.round(box.width),
            h: Math.round(box.height),
            bottom: Math.round(box.bottom),
            right: Math.round(box.right),
            inViewport:
              box.top >= 0 &&
              box.bottom <= innerHeight &&
              box.left >= 0 &&
              box.right <= innerWidth,
            hitIsButton: hit === element || element.contains(hit),
          };
        };
        const title = dialog.querySelector("h2").getBoundingClientRect();
        const details = dialog.querySelector("details");
        return {
          viewport: { w: innerWidth, h: innerHeight },
          dialog: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
            bottom: Math.round(rect.bottom),
            right: Math.round(rect.right),
            inViewport:
              rect.top >= 0 &&
              rect.bottom <= innerHeight &&
              rect.left >= 0 &&
              rect.right <= innerWidth,
            scrollTop: Math.round(dialog.scrollTop),
            scrollHeight: dialog.scrollHeight,
            clientHeight: dialog.clientHeight,
          },
          title: {
            y: Math.round(title.y),
            bottom: Math.round(title.bottom),
            inViewport: title.top >= 0 && title.bottom <= innerHeight,
          },
          body: {
            scrollTop: Math.round(body.scrollTop),
            scrollHeight: body.scrollHeight,
            clientHeight: body.clientHeight,
            overflowY: getComputedStyle(body).overflowY,
          },
          detailsOpen: details.open,
          summary: details.querySelector("summary").textContent,
          active:
            document.activeElement?.getAttribute("data-testid") ||
            document.activeElement?.tagName,
          keepOff: button("telemetry-keep-off"),
          optIn: button("telemetry-opt-in"),
          docOverflowX: document.documentElement.scrollWidth > innerWidth,
        };
      });
    const state = () =>
      page.evaluate(() => ({
        open: Boolean(document.querySelector("[role=alertdialog]")),
        consent: window.__telemetry.consent().status,
        enabled: window.__telemetry.enabled(),
      }));

    await open();
    const closed = await measure();
    await page.screenshot({
      path: path.join(staging, `telemetry-consent-${scope}-closed.png`),
    });

    check(scope, "dialog fits the viewport", closed.dialog.inViewport, closed.dialog);
    check(
      scope,
      "dialog stays compact (<= 560px tall)",
      closed.dialog.h <= 560,
      { height: closed.dialog.h },
    );
    check(scope, "title is on screen on open", closed.title.inViewport, closed.title);
    check(
      scope,
      "dialog does not auto-scroll on open",
      closed.dialog.scrollTop === 0,
      { scrollTop: closed.dialog.scrollTop },
    );
    check(
      scope,
      "no horizontal document overflow",
      closed.docOverflowX === false,
      { docOverflowX: closed.docOverflowX },
    );
    check(
      scope,
      "keep-off is on screen and hit-testable",
      closed.keepOff.inViewport && closed.keepOff.hitIsButton,
      closed.keepOff,
    );
    check(
      scope,
      "opt-in is on screen and hit-testable",
      closed.optIn.inViewport && closed.optIn.hitIsButton,
      closed.optIn,
    );
    check(
      scope,
      "event list starts behind a closed disclosure",
      closed.detailsOpen === false &&
        closed.summary === "See the 4 events and what is never sent",
      { detailsOpen: closed.detailsOpen, summary: closed.summary },
    );
    check(
      scope,
      "keep-off holds focus on open",
      closed.active === "telemetry-keep-off",
      { active: closed.active },
    );

    await page.click("summary");
    await page.waitForTimeout(200);
    const opened = await measure();
    await page.screenshot({
      path: path.join(staging, `telemetry-consent-${scope}-open.png`),
    });
    check(scope, "disclosure opens the event list", opened.detailsOpen === true, {
      detailsOpen: opened.detailsOpen,
    });
    check(
      scope,
      "opened dialog still fits the viewport",
      opened.dialog.inViewport && opened.dialog.h <= 560,
      opened.dialog,
    );
    check(
      scope,
      "only the body scrolls when the list is open",
      opened.body.overflowY === "auto" &&
        opened.body.scrollHeight > opened.body.clientHeight &&
        opened.dialog.scrollTop === 0,
      { body: opened.body, dialogScrollTop: opened.dialog.scrollTop },
    );
    check(
      scope,
      "title stays on screen with the list open",
      opened.title.inViewport,
      opened.title,
    );
    check(
      scope,
      "both answers stay pinned and hit-testable with the list open",
      opened.keepOff.inViewport &&
        opened.keepOff.hitIsButton &&
        opened.optIn.inViewport &&
        opened.optIn.hitIsButton,
      { keepOff: opened.keepOff, optIn: opened.optIn },
    );
    await page.click("summary");
    await page.waitForTimeout(150);

    const keep = closed.keepOff;
    await page.mouse.click(keep.x + keep.w / 2, keep.y + keep.h / 2);
    await page.waitForTimeout(200);
    const mouseKeepOff = await state();
    check(
      scope,
      "raw mouse click on keep-off records opted-out and closes",
      mouseKeepOff.open === false &&
        mouseKeepOff.consent === "opted-out" &&
        mouseKeepOff.enabled === false,
      mouseKeepOff,
    );

    await open();
    const enterFocus = await page.evaluate(
      () => document.activeElement?.getAttribute("data-testid"),
    );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
    const enterKeepOff = await state();
    check(
      scope,
      "Enter on the default focus keeps data off",
      enterFocus === "telemetry-keep-off" &&
        enterKeepOff.open === false &&
        enterKeepOff.consent === "opted-out" &&
        enterKeepOff.enabled === false,
      { enterFocus, ...enterKeepOff },
    );

    await open();
    await page.keyboard.press("Tab");
    const tabFocus = await page.evaluate(
      () => document.activeElement?.getAttribute("data-testid"),
    );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
    const tabEnterOptIn = await state();
    check(
      scope,
      "Tab reaches opt-in and Enter opts in",
      tabFocus === "telemetry-opt-in" &&
        tabEnterOptIn.open === false &&
        tabEnterOptIn.consent === "opted-in" &&
        tabEnterOptIn.enabled === true,
      { tabFocus, ...tabEnterOptIn },
    );

    await open();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    const escape = await state();
    check(
      scope,
      "Escape keeps data off and closes",
      escape.open === false &&
        escape.consent === "opted-out" &&
        escape.enabled === false,
      escape,
    );

    await open();
    await page.keyboard.press("Shift+Tab");
    const shiftTabFocus = await page.evaluate(
      () =>
        `${document.activeElement?.tagName}:${(
          document.activeElement?.textContent ?? ""
        ).slice(0, 34)}`,
    );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
    const keyboardDetailsOpen = await page.evaluate(
      () => document.querySelector("details").open,
    );
    check(
      scope,
      "Shift+Tab reaches the disclosure and Enter opens it",
      shiftTabFocus.startsWith("SUMMARY:See the 4 events") &&
        keyboardDetailsOpen === true,
      { shiftTabFocus, keyboardDetailsOpen },
    );

    check(scope, "no page errors", pageErrors.length === 0, pageErrors);

    report.viewports.push({
      scope,
      label: viewport.label,
      closed,
      opened,
      mouseKeepOff,
      enterFocus,
      enterKeepOff,
      tabFocus,
      tabEnterOptIn,
      escape,
      shiftTabFocus,
      keyboardDetailsOpen,
    });
    await context.close();
  }
} finally {
  if (browser) await browser.close();
  if (server) await server.close();
  await mkdir(options.out, { recursive: true });
  await cp(staging, options.out, { recursive: true }).catch(() => {});
  await writeFile(
    path.join(options.out, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await rm(runtimeRoot, { recursive: true, force: true });
}

console.log(
  `telemetry consent dry run: ${report.passed} passed, ${report.failed} failed — ${path.relative(repo, options.out)}/report.json`,
);
if (report.failed > 0) {
  for (const failed of report.checks.filter((entry) => !entry.ok)) {
    console.error(`FAIL ${failed.scope}: ${failed.name} ${JSON.stringify(failed.detail)}`);
  }
  process.exit(1);
}
