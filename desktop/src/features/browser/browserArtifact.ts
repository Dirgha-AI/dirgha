import type {
  BrowserConsoleEntry,
  BrowserScreenshot,
} from "./browserBridge";
import { bytesToBase64 } from "./browserBridge";

/**
 * What a browser-use run leaves behind.
 *
 * The screenshot is stored inline as base64 (the panel is the only consumer
 * today) together with the metadata a reviewer needs to read it later: which
 * page, when, how big, how many agent steps ran, and the last console error.
 */
export interface BrowserRunArtifact {
  id: string;
  kind: "browser-run";
  url: string;
  title: string;
  createdAt: string;
  /** Null when the screenshot could not be captured; the log still saves. */
  mediaType: "image/png" | null;
  screenshotBase64: string | null;
  screenshotBytes: number;
  width: number | null;
  height: number | null;
  /** Why the screenshot is absent, when it is. */
  screenshotError: string | null;
  durationMs: number;
  stepsRun: number;
  console: BrowserConsoleEntry[];
  lastError: BrowserConsoleEntry | null;
  stopReason: "stopped" | "captured" | "failed";
}

/** The most recent error-level console entry, or null when none was seen. */
export function lastConsoleError(
  entries: readonly BrowserConsoleEntry[],
): BrowserConsoleEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].level === "error") return entries[index];
  }
  return null;
}

export interface BuildBrowserRunArtifactInput {
  id: string;
  url: string;
  title: string;
  createdAt: string;
  startedAt: number;
  endedAt: number;
  stepsRun: number;
  console: readonly BrowserConsoleEntry[];
  screenshot: BrowserScreenshot | null;
  screenshotError?: string | null;
  stopReason: BrowserRunArtifact["stopReason"];
}

export function buildBrowserRunArtifact(
  input: BuildBrowserRunArtifactInput,
): BrowserRunArtifact {
  const { screenshot } = input;
  return {
    id: input.id,
    kind: "browser-run",
    url: input.url,
    title: input.title,
    createdAt: input.createdAt,
    mediaType: screenshot ? screenshot.mediaType : null,
    screenshotBase64: screenshot ? bytesToBase64(screenshot.data) : null,
    screenshotBytes: screenshot ? screenshot.data.byteLength : 0,
    width: screenshot ? screenshot.width : null,
    height: screenshot ? screenshot.height : null,
    screenshotError: input.screenshotError ?? null,
    durationMs: Math.max(0, input.endedAt - input.startedAt),
    stepsRun: input.stepsRun,
    console: [...input.console],
    lastError: lastConsoleError(input.console),
    stopReason: input.stopReason,
  };
}
