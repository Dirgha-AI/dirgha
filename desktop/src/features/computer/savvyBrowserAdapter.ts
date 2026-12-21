/**
 * Savvy adapter for the browser panel's injectable `BrowserBridge`.
 *
 * When a Savvy task client is available, the D11 panel drives it instead of
 * the webbuild iframe backend: `runStep` starts a browser-targeted task on
 * first use and injects each step label, `screenshot` maps engine captures
 * into PNG bytes, and engine events become the panel's console log. Event
 * sync is pull-based (after every action) — no hidden background timer.
 */

import type {
  BrowserAction,
  BrowserBridge,
  BrowserConsoleEntry,
  BrowserConsoleLevel,
  BrowserPageInfo,
  BrowserScreenshot,
} from "../browser/browserBridge";
import type { SavvyTaskClient, TaskEvent } from "./savvyClient";
import { messageOf } from "./savvyClient";
import { redactSensitiveText } from "./redact";

const CONSOLE_LIMIT = 200;

function consoleLevel(level: TaskEvent["level"]): BrowserConsoleLevel {
  return level;
}

export class SavvyBrowserBridge implements BrowserBridge {
  private url = "";
  private currentTaskId: string | null = null;
  private lastSeq = 0;
  private nextConsoleId = 1;
  private readonly consoleLog: BrowserConsoleEntry[] = [];
  private readonly listeners = new Set<(entry: BrowserConsoleEntry) => void>();

  constructor(private readonly client: SavvyTaskClient) {}

  get taskId(): string | null {
    return this.currentTaskId;
  }

  async load(url: string): Promise<BrowserPageInfo> {
    const health = await this.client.health();
    if (!health.available) {
      throw new Error(
        `Dirgha Computer Use engine unavailable: ${health.reason ?? "unknown reason"}`,
      );
    }
    this.url = url;
    return { url, title: "Dirgha Computer Use" };
  }

  private async ensureTask(): Promise<string> {
    if (this.currentTaskId) return this.currentTaskId;
    const snapshot = await this.client.startTask({
      intent: `Drive the browser page at ${this.url}`,
      target: "browser",
    });
    this.currentTaskId = snapshot.taskId;
    return snapshot.taskId;
  }

  async runStep(action: BrowserAction): Promise<void> {
    const taskId = await this.ensureTask();
    await this.client.inject({ taskId, text: action.label });
    await this.syncEvents();
  }

  async screenshot(): Promise<BrowserScreenshot> {
    if (!this.currentTaskId) {
      throw new Error("No Dirgha Computer Use task is running yet");
    }
    const shots = await this.client.screenshots(this.currentTaskId);
    const latest = shots[shots.length - 1];
    if (!latest) {
      throw new Error("No screenshot is available from the Dirgha Computer Use engine yet");
    }
    if (latest.mediaType !== "image/png") {
      throw new Error(
        `The Dirgha Computer Use engine returned ${latest.mediaType}; the browser artifact expects image/png`,
      );
    }
    await this.syncEvents();
    return {
      mediaType: "image/png",
      data: new Uint8Array(latest.data),
      width: latest.width,
      height: latest.height,
    };
  }

  consoleEntries(): readonly BrowserConsoleEntry[] {
    return [...this.consoleLog];
  }

  onConsole(listener: (entry: BrowserConsoleEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setAgentControl(active: boolean): void {
    if (active || !this.currentTaskId) return;
    const taskId = this.currentTaskId;
    void this.client
      .pause(taskId)
      .then(() => this.syncEvents())
      .catch(() => {
        // The panel surfaces errors from the next explicit action.
      });
  }

  async stop(): Promise<void> {
    if (!this.currentTaskId) return;
    await this.client.stop(this.currentTaskId);
    await this.syncEvents();
  }

  /** Pull new engine events into the console log. */
  async syncEvents(): Promise<void> {
    if (!this.currentTaskId) return;
    let events: TaskEvent[];
    try {
      events = await this.client.events(this.currentTaskId, {
        after: this.lastSeq,
      });
    } catch (cause) {
      this.push({
        level: "error",
        text: `event sync failed: ${redactSensitiveText(messageOf(cause))}`,
        source: "savvy",
        timestamp: "",
      });
      return;
    }
    for (const event of events) {
      if (event.seq > this.lastSeq) this.lastSeq = event.seq;
      this.push({
        level: consoleLevel(event.level),
        text: redactSensitiveText(event.message),
        source: event.kind,
        timestamp: event.at ?? "",
      });
    }
  }

  private push(entry: {
    level: BrowserConsoleLevel;
    text: string;
    source: string;
    timestamp: string;
  }): void {
    const full: BrowserConsoleEntry = {
      id: this.nextConsoleId,
      level: entry.level,
      text: entry.text,
      source: entry.source,
      timestamp: entry.timestamp,
    };
    this.nextConsoleId += 1;
    this.consoleLog.push(full);
    if (this.consoleLog.length > CONSOLE_LIMIT) {
      this.consoleLog.splice(0, this.consoleLog.length - CONSOLE_LIMIT);
    }
    for (const listener of this.listeners) listener(full);
  }
}

export function createSavvyBrowserBridge(
  client: SavvyTaskClient,
): SavvyBrowserBridge {
  return new SavvyBrowserBridge(client);
}
