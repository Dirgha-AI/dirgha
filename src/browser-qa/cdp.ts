/**
 * Minimal headless Chromium driver over the Chrome DevTools Protocol using
 * Node 22 built-ins (child_process + global fetch/WebSocket). No Playwright or
 * other runtime dependency is required.
 *
 * Lifecycle is strictly bounded: launch timeout, per-command timeout, and a
 * cleanup path that terminates the whole process group and removes the
 * temporary user-data directory so no orphan browser survives a run.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ConsoleEntry } from "./types.js";

/**
 * Well-known Chromium-family executable paths per host platform.
 *
 * Resolution must not be Linux-shaped: on macOS the stock GitHub runner ships
 * Chrome as an `.app` bundle, so a Linux-only list reports a perfectly usable
 * browser as "not found" and the run degrades to an honest-but-wrong
 * `unavailable`. Each entry is still gated on a real executable check.
 */
const LINUX_CHROMIUM_CANDIDATES = [
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
] as const;

const DARWIN_CHROMIUM_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/opt/homebrew/bin/chromium",
  "/opt/homebrew/bin/google-chrome",
  "/usr/local/bin/chromium",
  "/usr/local/bin/google-chrome",
] as const;

const WIN32_CHROMIUM_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Chromium\\Application\\chrome.exe",
] as const;

/** Chromium executable candidates for a host platform (default: this host). */
export function chromiumCandidatesForPlatform(
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  if (platform === "darwin") return DARWIN_CHROMIUM_CANDIDATES;
  if (platform === "win32") return WIN32_CHROMIUM_CANDIDATES;
  return LINUX_CHROMIUM_CANDIDATES;
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 45_000;
const LAUNCH_TIMEOUT_ENV = "DIRGHA_BROWSER_QA_LAUNCH_TIMEOUT_MS";
const COMMAND_TIMEOUT_MS = 15_000;
const NAVIGATION_TIMEOUT_MS = 15_000;

/**
 * Budget for headless Chromium to expose its DevTools port. Busy CI runners
 * take noticeably longer than a warm laptop, so the default leaves headroom
 * and `DIRGHA_BROWSER_QA_LAUNCH_TIMEOUT_MS` overrides it per environment.
 */
export function chromiumLaunchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number.parseInt(env[LAUNCH_TIMEOUT_ENV] ?? "", 10);
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_LAUNCH_TIMEOUT_MS;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isRealExecutable(path: string): boolean {
  if (!isExecutable(path)) return false;
  try {
    const fd = openSync(path, "r");
    const head = Buffer.alloc(2);
    const bytes = readSync(fd, head, 0, 2, 0);
    closeSync(fd);
    // Skip shell-script wrappers that detach a different browser profile.
    return !(bytes === 2 && head.toString("utf8") === "#!");
  } catch {
    return false;
  }
}

/** Layouts a Playwright browser build uses, per host platform. */
function playwrightLayouts(platform: NodeJS.Platform): { chromium: string[]; headlessShell: string[] } {
  if (platform === "darwin") {
    return {
      chromium: [
        join("chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"),
        join("chrome-mac-x64", "Chromium.app", "Contents", "MacOS", "Chromium"),
        join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      ],
      headlessShell: [
        join("chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
        join("chrome-headless-shell-mac-x64", "chrome-headless-shell"),
      ],
    };
  }
  if (platform === "win32") {
    return {
      chromium: [join("chrome-win64", "chrome.exe"), join("chrome-win", "chrome.exe")],
      headlessShell: [join("chrome-headless-shell-win64", "chrome-headless-shell.exe")],
    };
  }
  return {
    chromium: [join("chrome-linux64", "chrome"), join("chrome-linux", "chrome")],
    headlessShell: [
      join("chrome-headless-shell-linux64", "chrome-headless-shell"),
      join("chrome-headless-shell-linux", "chrome-headless-shell"),
    ],
  };
}

export function playwrightChromiumCandidates(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots = new Set<string>();
  const configured = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (configured) roots.add(configured);
  roots.add(join(homedir(), ".cache", "ms-playwright"));
  roots.add("/root/.cache/ms-playwright");
  roots.add(join(homedir(), "Library", "Caches", "ms-playwright"));
  const layouts = playwrightLayouts(platform);
  const found: string[] = [];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    entries.sort().reverse();
    for (const entry of entries) {
      if (/^chromium-\d+$/.test(entry)) {
        for (const layout of layouts.chromium) found.push(join(root, entry, layout));
      } else if (/^chromium_headless_shell-\d+$/.test(entry)) {
        for (const layout of layouts.headlessShell) found.push(join(root, entry, layout));
      }
    }
  }
  return found;
}

/** Resolve a Chromium executable, or undefined when none is available. */
export function findChromium(
  env: NodeJS.ProcessEnv = process.env,
  explicitPath?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (explicitPath !== undefined) {
    return isExecutable(explicitPath) ? explicitPath : undefined;
  }
  const override = env.DIRGHA_CHROMIUM_PATH?.trim();
  if (override) {
    return isExecutable(override) ? override : undefined;
  }
  for (const candidate of playwrightChromiumCandidates(env, platform)) {
    if (isRealExecutable(candidate)) return candidate;
  }
  for (const candidate of chromiumCandidatesForPlatform(platform)) {
    if (isRealExecutable(candidate)) return candidate;
  }
  return undefined;
}

interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  removeEventListener?(type: string, listener: (event: { data?: unknown }) => void): void;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

type EventHandler = (params: Record<string, unknown>) => void;

export class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private closed = false;

  constructor(private readonly ws: WebSocketLike) {
    ws.addEventListener("message", (event) => {
      this.onMessage(event.data);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const [id, call] of this.pending) {
        clearTimeout(call.timer);
        call.reject(new Error("browser-qa: CDP socket closed"));
        this.pending.delete(id);
      }
    });
  }

  private onMessage(raw: unknown): void {
    const text = typeof raw === "string" ? raw : String(raw);
    let message: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) {
        call.reject(new Error(`browser-qa: CDP error: ${message.error.message ?? "unknown"}`));
      } else {
        call.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method === "string") {
      const set = this.handlers.get(message.method);
      if (!set) return;
      for (const handler of set) {
        try {
          handler(message.params ?? {});
        } catch {
          /* listener errors never break the protocol loop */
        }
      }
    }
  }

  on(method: string, handler: EventHandler): void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = COMMAND_TIMEOUT_MS,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("browser-qa: CDP socket closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`browser-qa: CDP timeout after ${timeoutMs}ms for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

export interface BrowserHandle {
  session: CdpSession;
  child: ChildProcess;
  userDataDir: string;
  executable: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(value);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

function killTree(child: ChildProcessLike, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* fall back to direct child kill */
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* already gone */
  }
}

type ChildProcessLike = Pick<ChildProcess, "pid" | "kill">;

export interface DevToolsTarget {
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

/**
 * Choose the page target to drive. Prefer the blank page we launched with:
 * stock Chrome on macOS can also list an internal WebUI tab (chrome://newtab,
 * chrome://welcome) first, and navigating that target over CDP hangs.
 */
export function pickPageTarget(
  targets: readonly DevToolsTarget[],
): DevToolsTarget | undefined {
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const isWebUi = (t: DevToolsTarget) =>
    /^(chrome|chrome-untrusted|devtools|edge|brave):/i.test(t.url ?? "");
  return (
    pages.find((t) => t.url === "about:blank") ??
    pages.find((t) => !isWebUi(t)) ??
    pages[0]
  );
}

export interface LaunchOptions {
  executable: string;
  timeoutMs?: number;
}

/**
 * Chromium flags for the headless driver. On macOS Chrome reaches for the
 * login Keychain on startup (safe storage); in a headless CI session that
 * prompt has no one to answer it, the browser process serves basic CDP
 * domains and then hangs on renderer commands. `--use-mock-keychain` (the
 * flag Playwright passes on darwin) keeps startup off the real keychain.
 */
export function chromiumLaunchArgs(
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    ...(platform === "darwin"
      ? ["--use-mock-keychain", "--password-store=basic"]
      : []),
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];
}

export async function launchChromium(options: LaunchOptions): Promise<BrowserHandle> {
  const userDataDir = await mkdtemp(join(tmpdir(), "dirgha-bqa-chrome-"));
  const args = chromiumLaunchArgs(userDataDir);
  const child = spawn(options.executable, args, {
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 8000) stderr += chunk.toString("utf8");
  });

  const cleanupFailed = async (): Promise<void> => {
    killTree(child, "SIGTERM");
    if (!(await waitForExit(child, 1500))) {
      killTree(child, "SIGKILL");
      await waitForExit(child, 500);
    }
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  };

  const launchTimeout = options.timeoutMs ?? chromiumLaunchTimeoutMs();
  const deadline = Date.now() + launchTimeout;
  const portFile = join(userDataDir, "DevToolsActivePort");
  let port: number | undefined;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await cleanupFailed();
      throw new Error(
        `browser-qa: chromium exited before ready (${child.exitCode}): ${stderr.trim().slice(0, 400)}`,
      );
    }
    try {
      const raw = await readFile(portFile, "utf8");
      const first = raw.split(/\r?\n/)[0]?.trim();
      const parsed = Number.parseInt(first ?? "", 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        port = parsed;
        break;
      }
    } catch {
      /* port file not written yet */
    }
    await sleep(50);
  }
  if (port === undefined) {
    await cleanupFailed();
    throw new Error("browser-qa: chromium did not expose a DevTools port in time");
  }

  let wsUrl: string | undefined;
  while (Date.now() < deadline && !wsUrl) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as DevToolsTarget[];
        const page = pickPageTarget(targets);
        if (page?.webSocketDebuggerUrl) wsUrl = page.webSocketDebuggerUrl;
      }
    } catch {
      /* endpoint not ready yet */
    }
    if (!wsUrl) await sleep(50);
  }
  if (!wsUrl) {
    await cleanupFailed();
    throw new Error("browser-qa: chromium page target was not available");
  }

  const WebSocketCtor = (
    globalThis as unknown as { WebSocket?: new (url: string) => WebSocketLike }
  ).WebSocket;
  if (!WebSocketCtor) {
    await cleanupFailed();
    throw new Error("browser-qa: this Node runtime has no built-in WebSocket");
  }
  let ws: WebSocketLike;
  try {
    ws = new WebSocketCtor(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("browser-qa: CDP websocket open timeout")),
        5000,
      );
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("browser-qa: CDP websocket error"));
      });
    });
  } catch (err) {
    await cleanupFailed();
    throw err;
  }

  return {
    session: new CdpSession(ws),
    child,
    userDataDir,
    executable: options.executable,
  };
}

/** True while any process remains in the child's process group. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!groupAlive(pid)) return true;
    await sleep(50);
  }
  return !groupAlive(pid);
}

export async function closeChromium(handle: BrowserHandle | undefined): Promise<void> {
  if (!handle) return;
  try {
    handle.session.close();
  } catch {
    /* ignore */
  }
  const pid = handle.child.pid;
  const grouped = process.platform !== "win32" && typeof pid === "number" && pid > 0;
  killTree(handle.child, "SIGTERM");
  const mainExited = await waitForExit(handle.child, 1500);
  // Helper processes (renderer/GPU/network) can outlive the browser process
  // on macOS; wait for the whole detached group, then force-kill it.
  const groupExited = grouped ? await waitForGroupExit(pid, 1500) : true;
  if (!mainExited || !groupExited) {
    killTree(handle.child, "SIGKILL");
    await waitForExit(handle.child, 500);
    if (grouped) await waitForGroupExit(pid, 800);
  }
  await rm(handle.userDataDir, { recursive: true, force: true }).catch(() => {});
}

function describeConsoleArgs(args: unknown): string {
  if (!Array.isArray(args)) return "";
  return args
    .map((arg) => {
      if (!arg || typeof arg !== "object") return String(arg ?? "");
      const rec = arg as { value?: unknown; description?: string; type?: string };
      if (rec.value !== undefined) return String(rec.value);
      if (typeof rec.description === "string") return rec.description;
      return String(rec.type ?? "");
    })
    .join(" ");
}

function levelForConsoleType(type: string): ConsoleEntry["level"] {
  if (type === "error" || type === "assert") return "error";
  if (type === "warning" || type === "warn") return "warning";
  if (type === "info") return "info";
  return "log";
}

/**
 * A thin page helper around a CDP session. Captures console messages, page
 * exceptions and browser log errors as they arrive.
 */
export class CdpPage {
  readonly consoleEntries: ConsoleEntry[] = [];
  private readonly now: () => Date;

  constructor(
    private readonly session: CdpSession,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.wireEvents();
  }

  private wireEvents(): void {
    this.session.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params.type ?? "log");
      const text = describeConsoleArgs(params.args);
      this.consoleEntries.push({
        kind: "console",
        level: levelForConsoleType(type),
        text,
        at: this.now().toISOString(),
      });
    });
    this.session.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails as
        | {
            text?: string;
            exception?: { description?: string; className?: string };
            url?: string;
            lineNumber?: number;
          }
        | undefined;
      const text =
        details?.exception?.description ??
        details?.text ??
        details?.exception?.className ??
        "uncaught exception";
      this.consoleEntries.push({
        kind: "pageerror",
        level: "error",
        text,
        at: this.now().toISOString(),
      });
    });
    this.session.on("Log.entryAdded", (params) => {
      const entry = params.entry as
        | { source?: string; level?: string; text?: string; url?: string }
        | undefined;
      if (!entry || typeof entry.text !== "string") return;
      const level =
        entry.level === "error" ? "error" : entry.level === "warning" ? "warning" : "info";
      if (level === "info") return;
      this.consoleEntries.push({
        kind: "log",
        level,
        text: entry.url ? `${entry.text} (${entry.url})` : entry.text,
        at: this.now().toISOString(),
      });
    });
  }

  async enable(): Promise<void> {
    await this.session.send("Page.enable");
    await this.session.send("Runtime.enable");
    await this.session.send("Log.enable");
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const result = await this.session.send<{
      result?: { value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        "evaluation failed";
      throw new Error(detail);
    }
    return result.result?.value as T;
  }

  async navigate(url: string, timeoutMs: number = NAVIGATION_TIMEOUT_MS): Promise<void> {
    const res = await this.session.send<{ errorText?: string }>("Page.navigate", { url });
    if (res.errorText) throw new Error(`navigation failed: ${res.errorText}`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate<string>("document.readyState");
        if (state === "complete") {
          await sleep(50);
          return;
        }
      } catch {
        /* execution context may be swapping during navigation */
      }
      await sleep(50);
    }
    throw new Error(`navigation timed out after ${timeoutMs}ms`);
  }

  async click(selector: string): Promise<{ ok: boolean; error?: string }> {
    return this.evaluate<{ ok: boolean; error?: string }>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, error: "selector_not_found" };
        if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
        if (typeof el.click === "function") el.click();
        else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        return { ok: true };
      })()`,
    );
  }

  async type(
    selector: string,
    text: string,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.evaluate<{ ok: boolean; error?: string }>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, error: "selector_not_found" };
        if (typeof el.focus === "function") el.focus();
        el.value = ${JSON.stringify(text)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true };
      })()`,
    );
  }

  async textOf(selector: string): Promise<string | null> {
    return this.evaluate<string | null>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        return String(el.textContent ?? "").trim();
      })()`,
    );
  }

  async domSnapshot(): Promise<string> {
    return this.evaluate<string>("document.documentElement ? document.documentElement.outerHTML : ''");
  }

  async screenshot(): Promise<Buffer> {
    const res = await this.session.send<{ data?: string }>("Page.captureScreenshot", {
      format: "png",
    });
    if (!res.data) throw new Error("browser-qa: screenshot returned no data");
    return Buffer.from(res.data, "base64");
  }

  async currentUrl(): Promise<string> {
    return this.evaluate<string>("location.href");
  }
}

export async function _sleepForTests(ms: number): Promise<void> {
  await sleep(ms);
}
