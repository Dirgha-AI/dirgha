#!/usr/bin/env node
/**
 * Rendered desktop screenshot matrix.
 *
 * Mounts the real desktop <App> through the Vite screenshot harness with a
 * deterministic fake runtime, drives the shell in headless Chromium via
 * Playwright, and writes PNGs at 320x800, 768x1024 and 1440x900.
 *
 * Themes are forced through the real appearance store (the same localStorage
 * envelope the app reads at startup), so a light/dark capture shows exactly
 * what a user choosing that theme sees.
 *
 * Usage:
 *   node scripts/desktop-screenshots.mjs
 *   node scripts/desktop-screenshots.mjs --widths=320,1440 --scenes=onboarding
 *   node scripts/desktop-screenshots.mjs --out=../docs/validation/screenshots/desktop
 *   node scripts/desktop-screenshots.mjs --chromium=/path/to/chrome
 *   node scripts/desktop-screenshots.mjs --themes=light,dark --flat \
 *     --label=shell --scenes=chat-thread --out=evidence/screenshots
 *
 * If Chromium is not installed the script exits 0 with a clear SKIP message
 * instead of pretending screenshots were captured.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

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
const MAX_BYTES = 200 * 1024;
/** The localStorage envelope `src/app/settings/store.ts` owns. */
const DESKTOP_SETTINGS_KEY = "dirgha.desktop.settings.v1";

function parseArgs(argv) {
  const options = {
    widths: [320, 768, 1440],
    scenes: [...SCENES],
    // null means "leave the theme alone" (the app's own default).
    themes: [null],
    out: resolve(
      import.meta.dirname,
      "../../docs/validation/screenshots/desktop",
    ),
    chromium: null,
    // Flat, theme-suffixed filenames instead of <width>/<scene>.png.
    flat: false,
    label: null,
  };
  for (const argument of argv) {
    if (argument.startsWith("--widths=")) {
      options.widths = argument
        .slice("--widths=".length)
        .split(",")
        .map((value) => Number(value.trim()))
        .filter((value) => value in HEIGHTS);
    } else if (argument.startsWith("--scenes=")) {
      options.scenes = argument
        .slice("--scenes=".length)
        .split(",")
        .map((value) => value.trim())
        .filter((value) => SCENES.includes(value));
    } else if (argument.startsWith("--themes=")) {
      options.themes = argument
        .slice("--themes=".length)
        .split(",")
        .map((value) => value.trim())
        .filter((value) => THEMES.includes(value));
    } else if (argument === "--flat") {
      options.flat = true;
    } else if (argument.startsWith("--label=")) {
      options.label = argument.slice("--label=".length).trim() || null;
    } else if (argument.startsWith("--out=")) {
      options.out = resolve(argument.slice("--out=".length));
    } else if (argument.startsWith("--chromium=")) {
      options.chromium = argument.slice("--chromium=".length);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (options.widths.length === 0) throw new Error("No valid widths given.");
  if (options.scenes.length === 0) throw new Error("No valid scenes given.");
  if (options.themes.length === 0) throw new Error("No valid themes given.");
  return options;
}

function cachedPlaywrightChromium() {
  // Playwright's browser cache is ~/.cache/ms-playwright on Linux and
  // %LOCALAPPDATA%\ms-playwright on Windows; check both so the script works
  // regardless of which host runs it.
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
            join(cache, entry, folder, folder === "chrome-win64" ? "chrome.exe" : "chrome"),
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
  return { skipped: attempts };
}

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
  // Wait for replayed history before interacting: the checklist effect also
  // settles on these signals, so the shell is in its steady state.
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
    // Scope to the section rail: "General" also names the breadcrumb link, so
    // an unscoped locator is a strict-mode collision.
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
    await page
      .getByRole("heading", { name: "Evidence", exact: true })
      .waitFor();
    return;
  }
  throw new Error(`Unknown scene: ${scene}`);
}

function optimizePng(file) {
  let size = statSync(file).size;
  if (size <= MAX_BYTES) return size;
  const script = `import sys
from PIL import Image
path = sys.argv[1]
img = Image.open(path)
img.save(path, optimize=True)
if __import__('os').path.getsize(path) > ${MAX_BYTES}:
    img.convert('P', palette=Image.ADAPTIVE, colors=256).save(path, optimize=True)
`;
  // `python3` on POSIX, `python` on Windows.
  let result = spawnSync("python3", ["-c", script, file], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    result = spawnSync("python", ["-c", script, file], { encoding: "utf8" });
  }
  if (result.error || result.status !== 0) {
    console.warn(
      `[desktop-screenshots] PNG optimizer skipped: ${(result.stderr ?? result.error?.message ?? "").trim()}`,
    );
  }
  size = statSync(file).size;
  return size;
}

function writeIndex(outDir, captures) {
  const byScene = new Map();
  for (const capture of captures) {
    const entries = byScene.get(capture.scene) ?? [];
    entries.push(capture);
    byScene.set(capture.scene, entries);
  }
  const lines = [
    "# Desktop rendered screenshot matrix",
    "",
    "Generated by `desktop/scripts/desktop-screenshots.mjs` with the real",
    "desktop `<App>` mounted against deterministic fake backends in headless",
    "Chromium. Regenerate from the repository root with:",
    "",
    "```bash",
    "cd desktop && node scripts/desktop-screenshots.mjs",
    "```",
    "",
    "| Screen | Theme | Width | Viewport | PNG | Bytes |",
    "|---|---|---:|---|---|---:|",
  ];
  for (const [scene, entries] of byScene) {
    for (const entry of entries) {
      lines.push(
        `| ${scene} | ${entry.theme ?? "system"} | ${entry.width} | ${entry.width}x${entry.height} | [${entry.name}](${entry.name}) | ${entry.bytes} |`,
      );
    }
  }
  lines.push(
    "",
    "The harness renders the real shell and styles; the data is fixture-only.",
    "See `docs/desktop/VISUAL-EVIDENCE.md` for the screen-by-screen honesty note.",
    "",
  );
  writeFileSync(join(outDir, "INDEX.md"), lines.join("\n"));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const desktopRoot = resolve(import.meta.dirname, "..");
  const browser = await launchChromium(options.chromium);
  if (browser.skipped) {
    console.log(
      "[desktop-screenshots] SKIP: Chromium is not available on this host; no PNGs were written.",
    );
    for (const attempt of browser.skipped) console.log(`  tried ${attempt}`);
    return;
  }
  mkdirSync(options.out, { recursive: true });

  const server = await createServer({
    root: desktopRoot,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Vite screenshot server did not expose a TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const captures = [];
  const pageErrors = [];

  try {
    for (const width of options.widths) {
      const height = HEIGHTS[width];
      if (!options.flat) {
        mkdirSync(join(options.out, String(width)), { recursive: true });
      }
      for (const theme of options.themes) {
        for (const scene of options.scenes) {
          const context = await browser.newContext({
            viewport: { width, height },
            deviceScaleFactor: 1,
            reducedMotion: "reduce",
            ...(theme ? { colorScheme: theme } : {}),
          });
          if (theme) {
            // Seed the real appearance store before app modules load, so the
            // capture shows the same theme a user choosing it would see.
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
                  // Private mode / quota: the capture keeps the default theme.
                }
              },
              { key: DESKTOP_SETTINGS_KEY, themeName: theme },
            );
          }
          const page = await context.newPage();
          page.on("pageerror", (error) =>
            pageErrors.push(
              `${scene}@${width}${theme ? `/${theme}` : ""}: ${error.message}`,
            ),
          );
          await page.goto(`${baseUrl}/screenshot.html?screen=${scene}`, {
            waitUntil: "domcontentloaded",
          });
          await prepareScene(page, scene, width);
          await page.evaluate(() => document.fonts.ready);
          await page.addStyleTag({
            content:
              "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}",
          });
          const name = options.flat
            ? `${options.label ?? scene}-${width}${theme ? `-${theme}` : ""}.png`
            : `${width}/${scene}.png`;
          const file = join(options.out, ...name.split("/"));
          await page.screenshot({ path: file, type: "png", fullPage: false });
          const bytes = optimizePng(file);
          const header = readFileSync(file);
          if (header.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
            throw new Error(`Not a PNG: ${file}`);
          }
          if (header.subarray(12, 16).toString("ascii") !== "IHDR") {
            throw new Error(`PNG has no IHDR header: ${file}`);
          }
          const actualWidth = header.readUInt32BE(16);
          const actualHeight = header.readUInt32BE(20);
          if (actualWidth !== width || actualHeight !== height) {
            throw new Error(
              `Wrong PNG dimensions for ${file}: ${actualWidth}x${actualHeight}, expected ${width}x${height}`,
            );
          }
          captures.push({
            scene,
            theme,
            width,
            height,
            name,
            file,
            bytes,
          });
          console.log(
            `[desktop-screenshots] ${width}x${height}${theme ? ` ${theme}` : ""} ${scene} -> ${file} (${Math.round(bytes / 1024)} KB)`,
          );
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }

  if (pageErrors.length > 0) {
    throw new Error(
      `Page errors during screenshots:\n${pageErrors.join("\n")}`,
    );
  }
  writeIndex(options.out, captures);
  console.log(
    `[desktop-screenshots] wrote ${captures.length} screenshots to ${options.out}`,
  );
}

await main();
