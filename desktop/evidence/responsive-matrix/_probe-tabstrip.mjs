#!/usr/bin/env node
/**
 * THROWAWAY targeted probe: why do the `artifacts` tab buttons sit outside the
 * viewport at every width?
 *
 * The full overflow probe shows `document.documentElement.scrollWidth === innerWidth`
 * (no page-level horizontal scroll) yet five `button[role=tab]` boxes end up to the
 * right of the viewport at 320, 768 and 1440. Two explanations are possible and they
 * are not the same finding:
 *
 *   a) the tab strip sits in a container with `overflow-x: auto|scroll`, so the tabs
 *      are reachable by scrolling that strip -> expected behaviour for many tabs;
 *   b) an ancestor clips (`overflow-x: hidden`) or nothing scrolls, so the last tabs
 *      are unreachable/clipped -> a real defect.
 *
 * This walks the tab's ancestor chain and reports each ancestor's `overflow-x`,
 * `scrollWidth` vs `clientWidth`, and the strip's own geometry, so the answer comes
 * from the DOM rather than from a guess.
 *
 * Usage (from desktop/): node evidence/responsive-matrix/_probe-tabstrip.mjs
 */

import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..", "..");
const OUT = resolve(import.meta.dirname);
const HEIGHTS = { 320: 800, 768: 1024, 1440: 900 };
const DESKTOP_SETTINGS_KEY = "dirgha.desktop.settings.v1";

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
    }
  }
  return candidates;
}

async function launchChromium() {
  const attempts = [];
  for (const executablePath of [undefined, ...cachedPlaywrightChromium()]) {
    try {
      return await chromium.launch({
        headless: true,
        args: ["--no-sandbox"],
        ...(executablePath ? { executablePath } : {}),
      });
    } catch (error) {
      attempts.push(`${executablePath ?? "default"}: ${error.message.split("\n")[0]}`);
    }
  }
  return { skipped: attempts };
}

function describe(element) {
  const tag = element.tagName.toLowerCase();
  const id = element.getAttribute("id");
  const cls =
    typeof element.className === "string"
      ? element.className.trim().split(/\s+/).slice(0, 2).join(".")
      : "";
  const role = element.getAttribute("role");
  return tag + (id ? `#${id}` : "") + (cls ? `.${cls}` : "") + (role ? `[role=${role}]` : "");
}

function inspectInPage() {
  // Defined inside the page function: page.evaluate only serialises this
  // function, so it cannot reach Node-scope helpers.
  const describe = (element) => {
    const tag = element.tagName.toLowerCase();
    const id = element.getAttribute("id");
    const cls =
      typeof element.className === "string"
        ? element.className.trim().split(/\s+/).slice(0, 2).join(".")
        : "";
    const role = element.getAttribute("role");
    return (
      tag + (id ? `#${id}` : "") + (cls ? `.${cls}` : "") + (role ? `[role=${role}]` : "")
    );
  };
  const tabs = [...document.querySelectorAll('button[role="tab"]')];
  const gitTab = tabs.find((tab) => (tab.textContent ?? "").trim() === "git") ?? tabs.at(-1);
  if (!gitTab) return { found: false };

  const chain = [];
  let node = gitTab.parentElement;
  while (node && node !== document.documentElement) {
    const style = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    chain.push({
      selector: describe(node),
      overflowX: style.overflowX,
      scrollable: /auto|scroll/.test(style.overflowX),
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
      scrollsHorizontally: node.scrollWidth > node.clientWidth + 1,
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      width: Math.round(rect.width),
    });
    node = node.parentElement;
  }

  // Is any tab actually reachable? Scroll the nearest scrollable ancestor fully
  // right and see whether the last tab lands inside the viewport.
  const nearest = chain.find((entry) => entry.scrollable);
  let reachable = null;
  let reachability = "no scrollable ancestor";
  if (nearest) {
    let scrollNode = gitTab.parentElement;
    while (scrollNode && !/auto|scroll/.test(getComputedStyle(scrollNode).overflowX)) {
      scrollNode = scrollNode.parentElement;
    }
    if (scrollNode) {
      scrollNode.scrollLeft = scrollNode.scrollWidth;
      const rect = gitTab.getBoundingClientRect();
      reachable =
        rect.left >= 0 && rect.right <= window.innerWidth + 1;
      reachability = reachable
        ? "reachable by scrolling the strip"
        : "still outside the viewport after scrolling fully right";
    }
  }

  return {
    found: true,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    tabCount: tabs.length,
    tabLabels: tabs.map((tab) => (tab.textContent ?? "").trim().slice(0, 24)),
    gitTab: (() => {
      const rect = gitTab.getBoundingClientRect();
      return {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        overflowRight: Math.max(0, Math.round(rect.right - window.innerWidth)),
      };
    })(),
    reachable,
    reachability,
    nearestScrollableAncestor: nearest?.selector ?? null,
    ancestors: chain,
    documentScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  };
}

async function main() {
  const browser = await launchChromium();
  if (browser.skipped) {
    console.log("[tabstrip-probe] SKIP: Chromium unavailable.");
    writeFileSync(
      join(OUT, "tabstrip-probe.json"),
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
  const results = [];

  try {
    for (const width of [320, 768, 1440]) {
      const height = HEIGHTS[width];
      const context = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
        colorScheme: "light",
      });
      await context.addInitScript(
        ({ key, themeName }) => {
          window.localStorage.setItem(
            key,
            JSON.stringify({ version: 1, values: { "appearance.theme": themeName } }),
          );
        },
        { key: DESKTOP_SETTINGS_KEY, themeName: "light" },
      );
      const page = await context.newPage();
      await page.goto(`${baseUrl}/screenshot.html?screen=artifacts`, {
        waitUntil: "domcontentloaded",
      });
      // Same preparation as the harness for the artifacts scene.
      await page
        .getByRole("heading", { name: "Add desktop screenshot evidence" })
        .waitFor();
      await page.getByText(/Implemented the screenshot matrix/).first().waitFor();
      await page.getByRole("button", { name: "Review", exact: true }).click();
      await page.getByRole("tab", { name: /artifacts/i }).click();
      const artifactButton = page.getByRole("button", {
        name: /verification-report\.html/,
      });
      await artifactButton.waitFor();
      await artifactButton.click();
      await page.locator('iframe[title="Rendered preview"]').waitFor();
      await page.evaluate(() => document.fonts.ready);

      const result = await page.evaluate(inspectInPage);
      results.push({ width, height, ...result });
      console.log(
        `[tabstrip-probe] ${width}px: git tab +${result.gitTab?.overflowRight ?? "?"}px, scrollable ancestor=${result.nearestScrollableAncestor}, ${result.reachability}`,
      );
      await context.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }

  writeFileSync(
    join(OUT, "tabstrip-probe.json"),
    JSON.stringify(
      {
        status: "measured",
        question:
          "Are the off-screen `artifacts` tab buttons clipped/unreachable, or inside a horizontally scrollable strip?",
        method:
          "Walk the 'git' tab's ancestor chain reading computed overflow-x and scrollWidth/clientWidth, then scroll the nearest scrollable ancestor fully right and re-measure the tab's viewport box.",
        scene: "artifacts",
        theme: "light",
        results,
      },
      null,
      2,
    ),
  );
  console.log(`[tabstrip-probe] wrote ${join(OUT, "tabstrip-probe.json")}`);
}

await main();
