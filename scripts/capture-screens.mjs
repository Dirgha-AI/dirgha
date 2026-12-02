#!/usr/bin/env node
/**
 * Capture product screenshots for docs, launch material and UI review.
 *
 * Usage:
 *   node scripts/capture-screens.mjs cli [--out <dir>]
 *   node scripts/capture-screens.mjs desktop [--out <dir>]
 *   node scripts/capture-screens.mjs all [--out <dir>]
 *
 * Why this exists rather than a shell one-liner:
 *
 * - The CLI's Ink views emit ANSI colour, so a screenshot has to be a rendering of the real
 *   byte stream, not a retyped approximation. Capturing through a shell that re-encodes stdout
 *   destroys both the escapes and non-ASCII text, so this script captures the raw buffer itself.
 * - The desktop UI is a Vite/React app inside a Tauri shell. The shell is a browser engine, so
 *   the same build rendered in Chrome is the real UI, not a mock-up. `npm run build:web` produces
 *   it and this script serves and captures it.
 *
 * It uses the Chrome already installed on the machine, so nothing is downloaded.
 */

import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const ESC = "\u001b";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

function findChrome() {
  const found = CHROME_CANDIDATES.find((path) => existsSync(path));
  if (!found) throw new Error("no Chrome found; set CHROME_PATH");
  return found;
}

/* ------------------------------------------------------------------ CLI ---- */

// Each entry is a real invocation. `status` and `stats` render through Ink and carry ANSI colour.
const CLI_SHOTS = [
  { name: "demo", title: "dirgha demo — zero-key proof", args: ["demo", "--color"] },
  { name: "status", title: "dirgha status", args: ["status"] },
  { name: "stats", title: "dirgha stats today", args: ["stats", "today"] },
  { name: "doctor", title: "dirgha doctor", args: ["doctor"] },
  { name: "scan-help", title: "dirgha scan --help", args: ["scan", "--help"] },
  { name: "policy-help", title: "dirgha policy --help", args: ["policy", "--help"] },
  { name: "help", title: "dirgha --help", args: ["--help"] },
];

function runCli(args) {
  const result = spawnSync(process.execPath, [join(REPO, "bin", "dirgha.mjs"), ...args], {
    cwd: REPO,
    env: { ...process.env, FORCE_COLOR: "1", TERM: "xterm-256color" },
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const stdout = result.stdout.toString("utf8");
  const stderr = result.stderr.toString("utf8");
  // Node's own warnings are not the product's output; keep only what the CLI itself says on stderr.
  const notice = stderr
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/ExperimentalWarning|DeprecationWarning|trace-warnings|^\(node:/.test(line))
    .join("\n");
  return { stdout, notice, code: result.status };
}

const FG = {
  30: "#3b4048", 31: "#e06c75", 32: "#98c379", 33: "#e5c07b",
  34: "#61afef", 35: "#c678dd", 36: "#56b6c2", 37: "#dcdfe4",
  90: "#5c6370", 91: "#ff7b86", 92: "#b5e890", 93: "#ffd68a",
  94: "#82c4ff", 95: "#e094f0", 96: "#79d4df", 97: "#ffffff",
};
const BG = {
  40: "#1b1f27", 41: "#5c2b31", 42: "#33461f", 43: "#4d4023",
  44: "#20374f", 45: "#432c4d", 46: "#1f3f45", 47: "#3b4048",
};

/** 256-colour index -> rgb(), for the 38;5;n / 48;5;n forms. */
function xterm256(n) {
  if (n < 16) return FG[30 + n] ?? "#dcdfe4";
  if (n < 232) {
    const c = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    const r = steps[Math.floor(c / 36)];
    const g = steps[Math.floor((c % 36) / 6)];
    const b = steps[c % 6];
    return `rgb(${r},${g},${b})`;
  }
  const v = 8 + (n - 232) * 10;
  return `rgb(${v},${v},${v})`;
}

/** Render a raw terminal byte stream (with SGR escapes) as HTML. */
function ansiToHtml(text) {
  let html = "";
  let buffer = "";
  let style = {};

  const flush = () => {
    if (!buffer) return;
    const css = [];
    if (style.fg) css.push(`color:${style.fg}`);
    if (style.bg) css.push(`background:${style.bg}`);
    if (style.bold) css.push("font-weight:600");
    if (style.dim) css.push("opacity:.62");
    if (style.underline) css.push("text-decoration:underline");
    const escaped = buffer.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    html += css.length ? `<span style="${css.join(";")}">${escaped}</span>` : escaped;
    buffer = "";
  };

  const applySgr = (params) => {
    for (let k = 0; k < params.length; k++) {
      const n = params[k];
      if (n === 0) style = {};
      else if (n === 1) style.bold = true;
      else if (n === 2) style.dim = true;
      else if (n === 4) style.underline = true;
      else if (n === 22) { style.bold = false; style.dim = false; }
      else if (n === 24) style.underline = false;
      else if (n >= 30 && n <= 37) style.fg = FG[n];
      else if (n >= 90 && n <= 97) style.fg = FG[n];
      else if (n === 39) style.fg = undefined;
      else if (n >= 40 && n <= 47) style.bg = BG[n];
      else if (n === 49) style.bg = undefined;
      else if (n === 38 || n === 48) {
        const key = n === 38 ? "fg" : "bg";
        if (params[k + 1] === 5) { style[key] = xterm256(params[k + 2]); k += 2; }
        else if (params[k + 1] === 2) { style[key] = `rgb(${params[k + 2]},${params[k + 3]},${params[k + 4]})`; k += 4; }
      }
    }
  };

  for (let i = 0; i < text.length; i++) {
    if (text[i] === ESC && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length && !/[A-Za-z]/.test(text[j])) j++;
      const final = text[j];
      const params = text.slice(i + 2, j).split(";").filter((s) => s !== "").map(Number);
      if (final === "m") { flush(); applySgr(params); }
      i = j; // any other escape (cursor, erase) is dropped
      continue;
    }
    buffer += text[i];
  }
  flush();
  return html;
}

function escapeHtml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A terminal window frame around already-rendered terminal HTML. */
function frameHtml({ title, body, notice = "" }) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 44px; background: #0b0d12; font-family: ui-sans-serif, system-ui, sans-serif; }
  .window { max-width: 1180px; margin: 0 auto; border-radius: 12px; overflow: hidden;
            background: #12151c; border: 1px solid #232833;
            box-shadow: 0 28px 70px rgba(0,0,0,.55); }
  .bar { display: flex; align-items: center; gap: 8px; padding: 12px 16px; background: #171b23;
         border-bottom: 1px solid #232833; }
  .dot { width: 12px; height: 12px; border-radius: 50%; }
  .dot.r { background: #ff5f57; } .dot.y { background: #febc2e; } .dot.g { background: #28c840; }
  .title { margin-left: 10px; font-size: 13px; color: #8b95a7; letter-spacing: .01em; }
  pre { margin: 0; padding: 22px 24px; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
        font-size: 13.5px; line-height: 1.62; color: #dcdfe4; white-space: pre-wrap;
        word-break: break-word; tab-size: 2; }
  .notice { margin: 0; padding: 10px 24px; border-top: 1px solid #232833; color: #8b95a7;
            font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
</style></head>
<body>
  <div class="window">
    <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
      <span class="title">${escapeHtml(title)}</span></div>
    <pre>${body}</pre>
    ${notice ? `<div class="notice">${escapeHtml(notice.trim())}</div>` : ""}
  </div>
</body></html>`;
}

async function captureCli(outDir, browser) {
  mkdirSync(outDir, { recursive: true });
  const results = [];
  for (const shot of CLI_SHOTS) {
    const { stdout, notice, code } = runCli(shot.args);
    if (!stdout.trim()) {
      results.push(`${shot.name}: SKIPPED (no output, exit ${code})`);
      continue;
    }
    const html = frameHtml({ title: shot.title, body: ansiToHtml(stdout), notice });
    const htmlPath = join(outDir, `${shot.name}.html`);
    writeFileSync(htmlPath, html);
    const page = await browser.newPage({ viewport: { width: 1240, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(`file://${htmlPath.replace(/\\/g, "/")}`);
    // Crop to the terminal window, so the frame is tight rather than padded to the viewport.
    await page.locator(".window").screenshot({ path: join(outDir, `${shot.name}.png`) });
    await page.close();
    const bytes = statSync(join(outDir, `${shot.name}.png`)).size;
    results.push(`${shot.name}.png  ${(bytes / 1024).toFixed(0)} KB  (exit ${code})`);
  }
  return results;
}

/* -------------------------------------------------------------- desktop ---- */

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm",
  ".ico": "image/x-icon", ".map": "application/json" };

async function captureDesktop(outDir, browser) {
  const dist = join(REPO, "desktop", "dist");
  if (!existsSync(dist)) {
    return ["SKIPPED: desktop/dist is missing. Build it with: (cd desktop && npm run build:web)"];
  }
  mkdirSync(outDir, { recursive: true });

  // A tiny static server, with a single-page fallback to index.html.
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let file = join(dist, decodeURIComponent(url.pathname));
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(dist, "index.html");
    try {
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}`;

  const results = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(outDir, "desktop-default.png") });
  results.push(`desktop-default.png  ${(statSync(join(outDir, "desktop-default.png")).size / 1024).toFixed(0)} KB`);

  // Report what is on screen, so the next pass knows what it is looking at.
  const text = (await page.locator("body").innerText().catch(() => "")).trim();
  results.push(`  visible text (first 400 chars): ${JSON.stringify(text.slice(0, 400))}`);
  const buttons = await page.locator("button, [role=button], a").allInnerTexts().catch(() => []);
  results.push(`  clickable labels: ${JSON.stringify(buttons.filter(Boolean).slice(0, 30))}`);

  await page.close();
  await new Promise((ok) => server.close(ok));
  return results;
}

/* ------------------------------------------------------------------ main ---- */

async function main() {
  const mode = process.argv[2] ?? "all";
  const outFlag = process.argv.indexOf("--out");
  const outRoot = outFlag !== -1 ? resolve(process.argv[outFlag + 1]) : join(REPO, "screenshots");

  const browser = await chromium.launch({ executablePath: findChrome() });
  const report = [];
  try {
    if (mode === "cli" || mode === "all") {
      report.push(`CLI -> ${join(outRoot, "cli")}`);
      report.push(...(await captureCli(join(outRoot, "cli"), browser)));
    }
    if (mode === "desktop" || mode === "all") {
      report.push(`DESKTOP -> ${join(outRoot, "desktop")}`);
      report.push(...(await captureDesktop(join(outRoot, "desktop"), browser)));
    }
  } finally {
    await browser.close();
  }
  console.log(report.join("\n"));
}

main().catch((error) => { console.error(error); process.exit(1); });
