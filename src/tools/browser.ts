/**
 * Headless browser tool.
 *
 * Subcommands: goto, click, screenshot, content, close.
 *
 * Keeps a single Chromium instance + page alive across calls within the
 * process so subsequent actions land on the same DOM. The shell owns the
 * lifecycle: call the exported `closeBrowser()` at shutdown to release
 * the child process and delete the tmp user-data-dir.
 *
 * Playwright is loaded lazily so the module's import graph stays light:
 * if the runtime binary isn't installed, callers get a structured error
 * from `execute()` rather than a crash at import time. The `playwright`
 * package is resolvable in this workspace via pnpm — see the v1 browser
 * tool for the older `agent-browser` shell-out implementation this tool
 * supersedes.
 */

import { access } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Tool, ToolContext } from "./registry.js";
import {
  appendRecordingAction,
  contentLengthAndHash,
  createBrowserRecording,
  recordBrowserProof,
  RECORDING_SCHEMA_VERSION,
  type BrowserRecording,
} from "./browserProof.js";
import type { ToolResult } from "../kernel/types.js";

type Action = "goto" | "click" | "screenshot" | "content" | "close";

interface Input {
  action: Action;
  url?: string;
  selector?: string;
  text?: string;
  path?: string;
  fullPage?: boolean;
  timeoutMs?: number;
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
}

interface BrowserOutput {
  action: Action;
  url?: string;
  title?: string;
  path?: string;
}

// Minimal structural typing for the playwright bits we touch. This keeps
// typecheck clean whether or not @types/playwright is resolvable and
// avoids pulling the full Playwright type surface into the agent build.
interface PwLocator {
  first(): PwLocator;
  click(opts?: { timeout?: number }): Promise<void>;
  count(): Promise<number>;
}
interface PwPage {
  goto(
    url: string,
    opts?: { waitUntil?: string; timeout?: number },
  ): Promise<unknown>;
  title(): Promise<string>;
  url(): string;
  content(): Promise<string>;
  innerText(selector: string): Promise<string>;
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<Buffer>;
  locator(sel: string): PwLocator;
  getByText(text: string, opts?: { exact?: boolean }): PwLocator;
  click(sel: string, opts?: { timeout?: number }): Promise<void>;
  close(): Promise<void>;
}
interface PwBrowser {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
  isConnected?(): boolean;
}

const MAX_CONTENT_CHARS = 50_000;
const DEFAULT_TIMEOUT_MS = 30_000;
export const PLAYWRIGHT_REMEDIATION =
  "Install it with `npm install playwright && npx playwright install chromium`, then restart Dirgha.";
const SCREENSHOT_DIR = join(homedir(), ".dirgha", "screenshots");

let browser: PwBrowser | undefined;
let page: PwPage | undefined;
let playwrightMod:
  | { launch(opts: { headless: boolean; args?: string[] }): Promise<PwBrowser> }
  | undefined;

// Current browser recording (redacted action sequence). Starts lazily on the
// first successful action, is reset on session change or after `close`, and
// is snapshotted into proof manifests on screenshot/content/close. It never
// holds page bodies, cookies, or credentials — see browserProof.ts.
let currentRecording: BrowserRecording | undefined;
let currentRecordingSession: string | undefined;

/** Snapshot of the current recording (test/inspection helper, no side effects). */
export function getBrowserRecording(): BrowserRecording | undefined {
  return currentRecording;
}

/** Drop the current recording (test/shutdown helper). */
export function resetBrowserRecording(): void {
  currentRecording = undefined;
  currentRecordingSession = undefined;
}

function ensureRecording(sessionId: string): BrowserRecording {
  if (!currentRecording || currentRecordingSession !== sessionId) {
    currentRecording = createBrowserRecording();
    currentRecordingSession = sessionId;
  }
  return currentRecording;
}

async function loadPlaywright(): Promise<{
  launch(opts: { headless: boolean; args?: string[] }): Promise<PwBrowser>;
}> {
  if (playwrightMod) return playwrightMod;
  const pwModuleId = "playwright";
  const mod: any = await import(pwModuleId);
  playwrightMod = mod.chromium ?? mod.default?.chromium;
  if (!playwrightMod || typeof playwrightMod.launch !== "function") {
    throw new Error("playwright module shape unexpected (no chromium.launch)");
  }
  return playwrightMod;
}

async function ensureBrowser(): Promise<PwPage> {
  if (page && browser?.isConnected?.() !== false) return page;
  let chromium: {
    launch(opts: { headless: boolean; args?: string[] }): Promise<PwBrowser>;
  };
  try {
    chromium = await loadPlaywright();
  } catch (err) {
    throw new Error(
      `Playwright is not installed. ${PLAYWRIGHT_REMEDIATION} Underlying: ${(err as Error).message}`,
    );
  }

  const args: string[] = ["--disable-dev-shm-usage"];
  // Always disable sandbox when running as root (servers, CI, containers).
  // The file-existence check is insufficient — the file can exist with value
  // 0 (disabled) on systems where user namespaces aren't enabled.
  const runningAsRoot = process.getuid?.() === 0;
  const unshareFile = await access("/proc/sys/kernel/unprivileged_userns_clone")
    .then(async () => {
      const { readFile } = await import("node:fs/promises");
      const val = (await readFile("/proc/sys/kernel/unprivileged_userns_clone", "utf8")).trim();
      return val === "1";
    })
    .catch(() => false);
  if (runningAsRoot || !unshareFile) {
    args.push("--no-sandbox");
  }

  browser = await chromium.launch({
    headless: true,
    args,
  });
  page = await browser.newPage();
  return page;
}

function truncate(text: string, max = MAX_CONTENT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[truncated: ${text.length - max} more chars]`;
}

function ok(data: BrowserOutput, content: string): ToolResult<BrowserOutput> {
  return { content, data, isError: false };
}

function fail(content: string): ToolResult<BrowserOutput> {
  return { content, isError: true };
}

async function doGoto(input: Input): Promise<ToolResult<BrowserOutput>> {
  if (!input.url) return fail("url required for goto");
  const p = await ensureBrowser();
  await p.goto(input.url, {
    waitUntil: input.waitUntil ?? "domcontentloaded",
    timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  const title = await p.title().catch(() => "");
  return ok(
    { action: "goto", url: p.url(), title },
    `navigated to ${p.url()}\ntitle: ${title || "(none)"}`,
  );
}

async function doClick(input: Input): Promise<ToolResult<BrowserOutput>> {
  if (!input.selector && !input.text) {
    return fail("click requires selector or text");
  }
  const p = await ensureBrowser();
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (input.selector) {
    await p.click(input.selector, { timeout });
    return ok({ action: "click" }, `clicked selector: ${input.selector}`);
  }

  // Text-based click — pick the first match to avoid ambiguity.
  const locator = p.getByText(input.text as string).first();
  const count = await locator.count().catch(() => 0);
  if (count === 0) return fail(`no element contains text: ${input.text}`);
  await locator.click({ timeout });
  return ok({ action: "click" }, `clicked text: ${input.text}`);
}

async function doScreenshot(input: Input): Promise<ToolResult<BrowserOutput>> {
  const p = await ensureBrowser();
  const outPath = input.path ?? join(SCREENSHOT_DIR, `shot-${Date.now()}.png`);
  await mkdir(SCREENSHOT_DIR, { recursive: true }).catch(() => undefined);
  await p.screenshot({ path: outPath, fullPage: input.fullPage ?? false });
  return ok(
    { action: "screenshot", path: outPath },
    `screenshot saved: ${outPath}`,
  );
}

async function doContent(_input: Input): Promise<ToolResult<BrowserOutput>> {
  const p = await ensureBrowser();
  const text = await p.innerText("body").catch(async () => {
    // Fallback to raw HTML stripped of tags if body isn't available yet.
    const html = await p.content();
    return html
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  });
  const url = p.url();
  const title = await p.title().catch(() => "");
  const body = truncate(text);
  return ok(
    { action: "content", url, title },
    `url: ${url}\ntitle: ${title}\n\n${body}`,
  );
}

async function doClose(): Promise<ToolResult<BrowserOutput>> {
  await closeBrowser();
  return ok({ action: "close" }, "browser closed");
}

/**
 * Shut down the browser instance and reset module state. Safe to call
 * repeatedly; a no-op when no browser is running. The shell should call
 * this from its exit handler so headless Chromium doesn't leak across
 * process lifetimes.
 */
export async function closeBrowser(): Promise<void> {
  const b = browser;
  browser = undefined;
  page = undefined;
  if (!b) return;
  await b.close().catch(() => undefined);
}

export const browserTool: Tool = {
  name: "browser",
  dependencies: [
    {
      module: "playwright",
      label: "Playwright",
      remediation: PLAYWRIGHT_REMEDIATION,
    },
  ],
  description:
    "Control a headless Chromium browser. Actions: goto (url), click (selector or text), screenshot (path), content (returns page text), close. One page is kept alive across calls.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["goto", "click", "screenshot", "content", "close"],
      },
      url: { type: "string", description: "Target URL for goto." },
      selector: { type: "string", description: "CSS selector for click." },
      text: { type: "string", description: "Visible text for click fallback." },
      path: { type: "string", description: "Output path for screenshot." },
      fullPage: { type: "boolean", description: "Whole-page screenshot." },
      timeoutMs: { type: "integer", minimum: 1000 },
      waitUntil: {
        type: "string",
        enum: ["load", "domcontentloaded", "networkidle"],
      },
    },
    required: ["action"],
  },
  timeoutMs: 120_000,
  requiresApproval: (raw: unknown): boolean => {
    const input = raw as Input;
    // Approve network-touching or filesystem-writing actions. `content`
    // and `close` reuse the already-approved page so they don't.
    return input.action === "goto" || input.action === "screenshot";
  },
  async execute(
    rawInput: unknown,
    ctx: ToolContext,
  ): Promise<ToolResult<BrowserOutput>> {
    const input = rawInput as Input;
    if (!input || typeof input.action !== "string") {
      return fail("action required");
    }

    // Probe playwright availability before attempting any action.
    try {
      await loadPlaywright();
    } catch {
      return fail(
        `Browser tool unavailable: Playwright is not installed. ${PLAYWRIGHT_REMEDIATION}`,
      );
    }

    try {
      let result: ToolResult<BrowserOutput>;
      switch (input.action) {
        case "goto":
          result = await doGoto(input);
          break;
        case "click":
          result = await doClick(input);
          break;
        case "screenshot":
          result = await doScreenshot(input);
          break;
        case "content":
          result = await doContent(input);
          break;
        case "close":
          result = await doClose();
          break;
        default:
          return fail(
            `unknown action: ${String((input as { action: unknown }).action)}`,
          );
      }
      // Record the redacted action (goto/click/screenshot/content/close)
      // in the current recording. Recording is best-effort and never
      // changes the action's return shape. Click `text` is never stored;
      // content is stored as length + hash only.
      const sessionId = ctx.sessionId || "unknown";
      if (!result.isError) {
        const recording = ensureRecording(sessionId);
        const output = result.data;
        let recordUrl: string | undefined;
        if (input.action === "goto") {
          recordUrl = output?.url ?? input.url;
        } else if (input.action === "content") {
          recordUrl = output?.url;
        }
        let recordSelector: string | undefined;
        if (input.action === "click" && typeof input.selector === "string") {
          recordSelector = input.selector;
        }
        if (input.action === "content") {
          const separatorIndex = result.content.indexOf("\n\n");
          const body =
            separatorIndex === -1
              ? result.content
              : result.content.slice(separatorIndex + 2);
          const shape = contentLengthAndHash(body);
          appendRecordingAction(recording, {
            action: input.action,
            url: recordUrl,
            contentLength: shape.contentLength,
            contentHash: shape.contentHash,
          });
        } else {
          appendRecordingAction(recording, {
            action: input.action,
            url: recordUrl,
            selector: recordSelector,
          });
        }
      }
      // Proof manifests are best-effort: a failure to record one must
      // never fail the browser action itself. Screenshot/content proofs
      // keep their existing shape plus the recording snapshot; `close`
      // also writes a final proof so the full sequence survives.
      if (
        !result.isError &&
        (input.action === "screenshot" ||
          input.action === "content" ||
          input.action === "close")
      ) {
        const output = result.data;
        try {
          await recordBrowserProof({
            sessionId,
            action: output?.action ?? input.action,
            url: output?.url ?? "",
            title: output?.title ?? "",
            path: output?.path ?? "",
            contentPreview:
              input.action === "content"
                ? result.content.slice(0, 1_000)
                : undefined,
            recordingId: currentRecording?.recordingId,
            recordingVersion: RECORDING_SCHEMA_VERSION,
            actions: currentRecording
              ? currentRecording.actions.map((a) => ({ ...a }))
              : undefined,
          });
        } catch (err) {
          ctx.log?.(
            "warn",
            `browser proof recording failed: ${(err as Error).message}`,
          );
        }
      }
      // `close` ends the recording; the next action starts a fresh one.
      if (!result.isError && input.action === "close") {
        resetBrowserRecording();
      }
      return result;
    } catch (err) {
      return fail(`browser ${input.action} failed: ${(err as Error).message}`);
    }
  },
};

export default browserTool;
