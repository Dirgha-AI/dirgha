/**
 * The contract between the browser-use panel and whatever renders the page.
 *
 * The desktop build implements it over its embedded webview; tests inject a
 * fake. Keeping it an interface means the panel's agent-control, console
 * capture and screenshot flows are exercised without Electron.
 */

export type BrowserConsoleLevel = "debug" | "info" | "warn" | "error";

export interface BrowserConsoleEntry {
  /** Bridge-owned, monotonic: the panel dedupes history and live events. */
  id: number;
  level: BrowserConsoleLevel;
  text: string;
  source: string | null;
  timestamp: string;
}

export type BrowserActionKind = "navigate" | "click" | "type" | "key" | "read";

export interface BrowserAction {
  id: string;
  kind: BrowserActionKind;
  /** One line the control banner shows, e.g. `click #submit`. */
  label: string;
  /** Selector or page detail the action addresses. */
  target: string;
}

export interface BrowserPageInfo {
  url: string;
  title: string;
}

export interface BrowserScreenshot {
  mediaType: "image/png";
  /** Raw PNG bytes; the artifact stores base64 plus this size. */
  data: Uint8Array;
  width: number;
  height: number;
}

export interface BrowserBridge {
  /** Point the preview at `url` and resolve once the page is ready. */
  load(url: string): Promise<BrowserPageInfo>;
  /** Run one agent action against the page. */
  runStep(action: BrowserAction): Promise<void>;
  /** Capture the visible page as PNG bytes. */
  screenshot(): Promise<BrowserScreenshot>;
  /** Console history emitted before the panel subscribed. */
  consoleEntries(): readonly BrowserConsoleEntry[];
  /** Live console stream; returns an unsubscribe function. */
  onConsole(listener: (entry: BrowserConsoleEntry) => void): () => void;
  /** Agent overlay / input lock in the page, when the bridge supports it. */
  setAgentControl?(active: boolean): void;
  /**
   * End the driving session entirely (engine task stop), when the bridge
   * has a real backend. Optional so the webbuild renderer stays valid.
   */
  stop?(): Promise<void>;
}

/** Base64 for raw bytes without pulling in a runtime dependency. */
export function bytesToBase64(data: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    chunks.push(
      String.fromCharCode(...data.subarray(offset, offset + chunkSize)),
    );
  }
  return btoa(chunks.join(""));
}
