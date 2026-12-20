#!/usr/bin/env node
/**
 * THROWAWAY overflow probe for the desktop responsive evidence matrix.
 *
 * Why this file exists: `scripts/desktop-screenshots.mjs` starts its Vite
 * preview and its Playwright page inside `main()` and never exposes either, so
 * there is no way to ask the harness "is this scene overflowing horizontally?"
 * without editing the harness. Editing shared source is out of scope for this
 * lane, so this probe is a *copy* of the harness plumbing (Vite config, Chromium
 * discovery, scene registry, `prepareScene`, theme seeding — lines 39-294 and
 * 358-433 of scripts/desktop-screenshots.mjs) plus a measurement step. Nothing
 * here writes to the app; it only reads geometry.
 *
 * It answers one question per (scene, width, theme):
 *   document.documentElement.scrollWidth > window.innerWidth ?
 *
 * Usage (from desktop/):
 *   node evidence/responsive-matrix/_probe-overflow.mjs
 *
 * Writes evidence/responsive-matrix/overflow-probe.json and prints a summary.
 */

import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..", "..");
const OUT = resolve(import.meta.dirname);

const SCENES = [
  "onboarding",
  "chat-thread",
  "plan-review",
  "artifacts",
  "notifications",
  "settings-updates",
  "settings-search",
  "enterprise-control-plane",
  "enterprise-evidence",
];
const THEMES = ["light", "dark"];
const HEIGHTS = { 320: 800, 768: 1024, 1440: 900 };
const DESKTOP_SETTINGS_KEY = "dirgha.desktop.settings.v1";

// --- Chromium discovery: copied from the harness ------------------------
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
    process.env.DESKTOP_SCREENSHOT_CHROMIUM,
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
    ...cachedPlaywrightChromium(),
  ].filter(
    (candidate) => typeof candidate === "string" && existsSync(candidate),
  );
}

async function launchChromium() {
  const attempts = [];
  for (const executablePath of [undefined, ...executableCandidates()]) {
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
  return { skipped: attempts };
}

// --- Scene preparation: copied verbatim from the harness -----------------
async function openSettings(page, width) {
  if (width <= 720) {
    await page.getByRole("button", { name: "Projects and Sessions" }).click();
  }
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  return dialog;
}

async function openDestination(page, width, name) {
  if (width <= 720) {
    await page.getByRole("button", { name: "Projects and Sessions" }).click();
  }
  await page.getByRole("button", { name, exact: true }).click();
}

async function prepareScene(page, scene, width) {
  if (scene === "onboarding") {
    await page.getByText("Get to your first Turn").waitFor();
    await page
      .getByRole("heading", { name: /Connect a model or Ollama/ })
      .waitFor();
    return;
  }

  await page
    .getByRole("heading", { name: "Add desktop screenshot evidence" })
    .waitFor();
  await page
    .getByText(/Implemented the screenshot matrix/)
    .first()
    .waitFor();

  if (scene === "chat-thread") {
    return;
  }
  if (scene === "plan-review") {
    await page
      .getByText(/Here is the plan I propose/)
      .first()
      .waitFor();
    const plan = page.locator('[data-plan-editor="true"]');
    await plan.waitFor();
    await plan.scrollIntoViewIfNeeded();
    return;
  }
  if (scene === "artifacts") {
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
  if (scene === "notifications") {
    const dialog = await openSettings(page, width);
    await dialog
      .getByRole("button", { name: "Notifications", exact: true })
      .click();
    await dialog.getByRole("heading", { name: "Notifications" }).waitFor();
    return;
  }
  if (scene === "settings-updates") {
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
  if (scene === "settings-search") {
    const dialog = await openSettings(page, width);
    const search = dialog.getByRole("combobox", { name: "Search settings" });
    await search.click();
    await search.fill("theme");
    await dialog
      .getByRole("listbox", { name: "Settings search results" })
      .waitFor();
    return;
  }
  if (scene === "enterprise-control-plane") {
    await openDestination(page, width, "Control plane");
    await page
      .getByRole("heading", { name: "Control plane", exact: true })
      .waitFor();
    await page.getByText("No control plane connection yet").first().waitFor();
    return;
  }
  if (scene === "enterprise-evidence") {
    await openDestination(page, width, "Evidence");
    await page.getByRole("heading", { name: "Evidence", exact: true }).waitFor();
    return;
  }
  throw new Error(`Unknown scene: ${scene}`);
}

// --- Measurement ---------------------------------------------------------
/**
 * Runs in the page. Horizontal overflow is judged on the document scrolling
 * element (what the user would scroll sideways), then the specific offending
 * boxes are collected so a finding is actionable rather than just a number.
 */
function measureInPage() {
  const de = document.documentElement;
  const body = document.body;
  const innerWidth = window.innerWidth;
  const innerHeight = window.innerHeight;
  const offenders = [];
  const all = document.querySelectorAll("*");
  for (const element of all) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const overflowRight = Math.round(rect.right - innerWidth);
    const overflowLeft = Math.round(-rect.left);
    if (overflowRight <= 1 && overflowLeft <= 1) continue;
    const tag = element.tagName.toLowerCase();
    const role = element.getAttribute("role");
    const id = element.getAttribute("id");
    const cls =
      typeof element.className === "string"
        ? element.className.trim().split(/\s+/).slice(0, 3).join(".")
        : "";
    const label =
      element.getAttribute("aria-label") ||
      (element.getAttribute("title") ?? "");
    const text = (element.textContent ?? "").trim().replace(/\s+/g, " ");
    offenders.push({
      selector:
        tag +
        (id ? `#${id}` : "") +
        (cls ? `.${cls}` : "") +
        (role ? `[role=${role}]` : ""),
      label: label.slice(0, 80),
      text: text.slice(0, 80),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      width: Math.round(rect.width),
      overflowRight: Math.max(0, overflowRight),
      overflowLeft: Math.max(0, overflowLeft),
    });
  }
  offenders.sort(
    (a, b) =>
      Math.max(b.overflowRight, b.overflowLeft) -
      Math.max(a.overflowRight, a.overflowLeft),
  );
  return {
    innerWidth,
    innerHeight,
    documentScrollWidth: de.scrollWidth,
    documentClientWidth: de.clientWidth,
    bodyScrollWidth: body ? body.scrollWidth : null,
    documentScrollHeight: de.scrollHeight,
    overflowing: de.scrollWidth > innerWidth,
    overflowPx: Math.max(0, de.scrollWidth - innerWidth),
    // How many elements stick out of the viewport box, and the worst few.
    offendingElementCount: offenders.length,
    offenders: offenders.slice(0, 8),
  };
}

async function main() {
  const browser = await launchChromium();
  if (browser.skipped) {
    console.log(
      "[overflow-probe] SKIP: Chromium unavailable on this host; nothing measured.",
    );
    for (const attempt of browser.skipped) console.log(`  tried ${attempt}`);
    writeFileSync(
      join(OUT, "overflow-probe.json"),
      JSON.stringify({ status: "skipped", reasons: browser.skipped }, null, 2),
    );
    return;
  }

  const server = await createServer({
    root: DESKTOP_ROOT,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Vite probe server did not expose a TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const rows = [];
  const failures = [];
  try {
    for (const width of [320, 768, 1440]) {
      const height = HEIGHTS[width];
      for (const theme of THEMES) {
        for (const scene of SCENES) {
          const context = await browser.newContext({
            viewport: { width, height },
            deviceScaleFactor: 1,
            reducedMotion: "reduce",
            colorScheme: theme,
          });
          await context.addInitScript(
            ({ key, themeName }) => {
              try {
                window.localStorage.setItem(
                  key,
                  JSON.stringify({
                    version: 1,
                    values: { "appearance.theme": themeName },
                  }),
                );
              } catch {
                // Private mode / quota: the probe keeps the default theme.
              }
            },
            { key: DESKTOP_SETTINGS_KEY, themeName: theme },
          );
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          try {
            await page.goto(`${baseUrl}/screenshot.html?screen=${scene}`, {
              waitUntil: "domcontentloaded",
            });
            await prepareScene(page, scene, width);
            await page.evaluate(() => document.fonts.ready);
            await page.addStyleTag({
              content:
                "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}",
            });
            // Measure at the same scroll position the screenshot uses.
            await page.evaluate(() => {
              window.scrollTo(0, 0);
              document.documentElement.scrollLeft = 0;
              document.documentElement.scrollTop = 0;
            });
            const result = await page.evaluate(measureInPage);
            rows.push({ scene, width, height, theme, ...result });
            const flag = result.overflowing
              ? `OVERFLOW +${result.overflowPx}px`
              : "ok";
            console.log(
              `[overflow-probe] ${String(width).padStart(4)}px ${theme.padEnd(5)} ${scene.padEnd(26)} scrollWidth=${result.documentScrollWidth} vs innerWidth=${result.innerWidth} -> ${flag}`,
            );
          } catch (error) {
            failures.push({
              scene,
              width,
              theme,
              error: error.message.split("\n")[0],
            });
            console.log(
              `[overflow-probe] ${width}px ${theme} ${scene} FAILED: ${error.message.split("\n")[0]}`,
            );
          } finally {
            await context.close();
          }
          if (errors.length > 0) {
            console.log(
              `[overflow-probe] note: page errors on ${scene}@${width}/${theme}: ${errors[0]}`,
            );
          }
        }
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }

  const offenders = rows.filter((row) => row.overflowing);
  writeFileSync(
    join(OUT, "overflow-probe.json"),
    JSON.stringify(
      {
        status: "measured",
        method:
          "document.documentElement.scrollWidth > window.innerWidth, sampled after the harness scene preparation, fonts.ready and the harness motion-disabling style tag, at the harness viewport for each width.",
        viewports: HEIGHTS,
        measured: rows.length,
        failed: failures,
        overflowCount: offenders.length,
        rows,
      },
      null,
      2,
    ),
  );
  console.log(
    `[overflow-probe] measured ${rows.length} scene/width/theme combinations, ${offenders.length} horizontally overflowing, ${failures.length} failures.`,
  );
}

await main();
