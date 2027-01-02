#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeModelServer } from "./fake-model-server.mjs";
import { FRAME_DROP_GAP_MS, RESULT_SCHEMA, VIDEO_FPS, summarizeRun } from "./metrics.mjs";
import { runWorkflows } from "./workflows.mjs";

const PROBE_SOURCE = `(() => {
  const state = { latency: [], frameDrops: 0, dropGaps: [], maxFrameGap: 0, errors: [], rejections: [], firstReadyAt: null, measuring: false, lastFrame: 0 };
  window.__captureProbe = state;
  window.addEventListener("error", (event) => state.errors.push(String(event.message || (event.target && event.target.src) || "resource-error")), true);
  window.addEventListener("unhandledrejection", (event) => state.rejections.push(String((event.reason && event.reason.message) || event.reason)));
  const frame = (now) => {
    if (state.measuring && state.lastFrame) {
      const gap = now - state.lastFrame;
      if (gap > state.maxFrameGap) state.maxFrameGap = gap;
      if (gap > ${FRAME_DROP_GAP_MS}) { state.frameDrops += 1; state.dropGaps.push(Math.round(gap)); }
    }
    state.lastFrame = now;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const measure = (kind) => () => { const start = performance.now(); requestAnimationFrame(() => state.latency.push({ kind, ms: performance.now() - start })); };
  window.addEventListener("keydown", measure("key"), true);
  window.addEventListener("wheel", measure("wheel"), true);
  state.startFrames = () => { state.frameDrops = 0; state.dropGaps = []; state.maxFrameGap = 0; state.lastFrame = 0; state.measuring = true; };
  state.stopFrames = () => { state.measuring = false; };
  const ready = () => { if (state.firstReadyAt === null && document.body && /Get to your first chat/.test(document.body.innerText)) state.firstReadyAt = performance.now(); };
  new MutationObserver(ready).observe(document, { childList: true, subtree: true, characterData: true });
})();`;
const REAL = ["Desktop React App shell, CSS modules, i18n and state from desktop/src rendered in Chromium under Xvfb", "Playwright DOM interactions: clicks, keyboard typing, mouse wheel, command palette and downloads", "Local fake OpenAI-compatible endpoint on 127.0.0.1 for model catalog, model-switch probe and prompt turns", "ffmpeg x11grab capture of the Xvfb screen at 60 fps and Playwright step PNGs", "In-page input-to-paint latency (keydown/wheel to next animation frame) and requestAnimationFrame frame-drop monitor"];
const SIMULATED = ["Tauri native shell, IPC and OS window chrome are not built; the web client runs in Chromium", "app-server sidecar RPC is served by the harness-owned deterministic runtime (scenario.mjs), not Python app_server", "Model replies are deterministic echoes from the fake endpoint; no real model is called and cost is $0", "File drop is probed with a synthetic DragEvent; the attach-workspace-files control drives the shipped file-attach path", "Cold start measures web-client boot to the first onboarding screen, not native process or sidecar startup"];

function parseArgs(argv) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const options = { repoRoot, outDir: path.join(repoRoot, "artifacts", "desktop-capture"), display: ":99", width: 1440, height: 900, only: [], chromium: process.env.DIRGHA_CAPTURE_CHROMIUM ?? "/usr/bin/chromium" };
  const setters = { "--out=": (value) => { options.outDir = path.resolve(value); }, "--repo=": (value) => { options.repoRoot = path.resolve(value); }, "--display=": (value) => { options.display = value; }, "--width=": (value) => { options.width = Number(value); }, "--height=": (value) => { options.height = Number(value); }, "--only=": (value) => { options.only = value.split(",").map((item) => item.trim()).filter(Boolean); }, "--chromium=": (value) => { options.chromium = value; } };
  for (const argument of argv) {
    const match = Object.keys(setters).find((prefix) => argument.startsWith(prefix));
    if (!match) throw new Error(`Unknown argument: ${argument}`);
    setters[match](argument.slice(match.length));
  }
  return options;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function xSocketAlive(socket, timeoutMs = 500) {
  return new Promise((resolve) => {
    const probe = connect(socket);
    const finish = (alive) => { probe.destroy(); resolve(alive); };
    probe.setTimeout(timeoutMs, () => finish(false));
    probe.once("connect", () => finish(true));
    probe.once("error", () => finish(false));
  });
}

async function ensureXvfb(display, width, height, { spawnProcess = spawn, socketDir = "/tmp/.X11-unix", probe = xSocketAlive } = {}) {
  const socket = path.join(socketDir, `X${display.replace(/^:/, "").split(".")[0]}`);
  if (existsSync(socket)) {
    if (await probe(socket)) return { spawned: false, socket };
    rmSync(socket, { force: true });
  }
  const child = spawnProcess("Xvfb", [display, "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp"], { stdio: "ignore" });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(socket)) return { spawned: true, child, socket };
    if (child.exitCode !== null) throw new Error(`Xvfb exited early with code ${child.exitCode}`);
    await sleep(50);
  }
  child.kill("SIGKILL");
  throw new Error(`Xvfb did not create ${socket} in 5s`);
}

async function stopXvfb(xvfb) {
  if (!xvfb?.spawned || !xvfb.child) return;
  const { child, socket } = xvfb;
  if (child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    const stopped = await Promise.race([exited.then(() => true), sleep(2000).then(() => false)]);
    if (!stopped && child.exitCode === null) {
      child.kill("SIGKILL");
      await Promise.race([exited, sleep(1000)]);
    }
  }
  rmSync(socket, { force: true });
}

function startFfmpeg({ display, width, height, output }) {
  const args = ["-y", "-f", "x11grab", "-draw_mouse", "1", "-video_size", `${width}x${height}`, "-framerate", String(VIDEO_FPS), "-i", `${display}.0+0,0`, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-threads", "4", "-loglevel", "info", output];
  const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  child.stderr.on("data", (chunk) => { log += chunk.toString(); });
  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 8000);
    child.once("exit", () => { clearTimeout(timer); resolve(); }); child.kill("SIGINT");
  });
  return { stop, log: () => log };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { repoRoot, outDir, display, width, height, chromium: chromiumPath } = options;
  if (!existsSync(path.join(repoRoot, "desktop", "node_modules", "vite"))) throw new Error("desktop/node_modules is missing; run `npm ci` in desktop/ first");
  const startedAt = new Date().toISOString();
  mkdirSync(outDir, { recursive: true });
  const require = createRequire(path.join(repoRoot, "desktop", "package.json"));
  const { createServer } = await import(pathToFileURL(require.resolve("vite")).href);
  const reactModule = await import(pathToFileURL(require.resolve("@vitejs/plugin-react")).href);
  const react = reactModule.default ?? reactModule;
  const playwrightModule = await import(pathToFileURL(require.resolve("playwright")).href);
  const { chromium } = playwrightModule.default ?? playwrightModule;
  const modules = path.join(repoRoot, "desktop", "node_modules");
  const alias = [[/^react$/, "react/index.js"], [/^react\/jsx-runtime$/, "react/jsx-runtime.js"], [/^react\/jsx-dev-runtime$/, "react/jsx-dev-runtime.js"], [/^react-dom$/, "react-dom/index.js"], [/^react-dom\/client$/, "react-dom/client.js"]].map(([find, file]) => ({ find, replacement: path.join(modules, file) }));
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "dirgha-desktop-capture-vite-"));
  let xvfb = null; let ffmpeg = null; let server = null; let browser = null; let fake = null; let summary = null;
  const errors = { console: [], pageErrors: [] };
  try {
    fake = await startFakeModelServer();
    xvfb = await ensureXvfb(display, width, height + 100);
    process.env.DISPLAY = display;
    server = await createServer({ root: repoRoot, configFile: false, cacheDir, logLevel: "error", plugins: [react()], define: { __WEB_BUILD_ID__: JSON.stringify("desktop-capture") }, resolve: { alias, dedupe: ["react", "react-dom"] }, server: { host: "127.0.0.1", port: 0, strictPort: false, fs: { strict: false }, watch: { ignored: ["**/node_modules/**", "**/artifacts/**"] } } });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Vite capture server did not expose a TCP port");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: false, ...(existsSync(chromiumPath) ? { executablePath: chromiumPath } : {}), args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--window-position=0,0", `--window-size=${width},${height}`] });
    const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true, deviceScaleFactor: 1 });
    await context.addInitScript(PROBE_SOURCE);
    const page = await context.newPage();
    page.on("console", (message) => { if (message.type() === "error") errors.console.push({ kind: "console", text: message.text(), location: message.location() }); });
    page.on("pageerror", (error) => errors.pageErrors.push(String(error?.message ?? error)));
    const videoStartedMs = Date.now();
    ffmpeg = startFfmpeg({ display, width, height: height + 100, output: path.join(outDir, "desktop-capture.mp4") });
    const workflows = await runWorkflows({ page, baseUrl, modelBase: fake.baseUrl, outDir, errors, only: options.only, videoStartedMs });
    await sleep(300);
    const durationMs = Date.now() - videoStartedMs;
    await ffmpeg.stop();
    const frameMatches = [...ffmpeg.log().matchAll(/frame=\s*(\d+)/g)];
    const frames = frameMatches.length ? Number(frameMatches[frameMatches.length - 1][1]) : 0;
    const expectedFrames = Math.round((durationMs / 1000) * VIDEO_FPS);
    summary = summarizeRun(workflows);
    const result = {
      schema: RESULT_SCHEMA, runId: `desktop-capture-${startedAt.replace(/[:.]/g, "-")}`, startedAt, finishedAt: new Date().toISOString(),
      environment: { host: os.hostname(), platform: process.platform, arch: process.arch, node: process.version, chromium: browser.version(), display, viewport: { width, height }, fakeModelBaseUrl: fake.baseUrl },
      capture: { video: { file: "desktop-capture.mp4", fps: VIDEO_FPS, width, height: height + 100, frames, expectedFrames, droppedFrames: Math.max(0, expectedFrames - frames), durationMs, codec: "libx264", preset: "ultrafast", crf: 28 }, screenshots: workflows.flatMap((workflow) => workflow.screenshots), real: REAL, simulated: SIMULATED },
      fakeModel: { baseUrl: fake.baseUrl, calls: fake.calls }, workflows, summary,
    };
    writeFileSync(path.join(outDir, "result.json"), JSON.stringify(result, null, 2));
    console.log(`[capture] ${summary.passed}/${summary.total} workflows passed; video ${frames}/${expectedFrames} frames; result ${path.join(outDir, "result.json")}`);
    if (summary.failed) console.log(`[capture] failed: ${summary.failedAssertions.join(", ")}`);
  } finally {
    if (ffmpeg) await ffmpeg.stop().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (fake) await fake.close().catch(() => {});
    await stopXvfb(xvfb).catch(() => {});
    rmSync(cacheDir, { recursive: true, force: true });
  }
  if (summary?.failed) process.exitCode = 1;
}
export { ensureXvfb, stopXvfb, xSocketAlive };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
