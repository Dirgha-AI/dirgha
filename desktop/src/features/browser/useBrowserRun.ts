import { useCallback, useEffect, useRef, useState } from "react";

import type {
  BrowserAction,
  BrowserBridge,
  BrowserConsoleEntry,
  BrowserScreenshot,
} from "./browserBridge";
import type { BrowserRunArtifact } from "./browserArtifact";
import { buildBrowserRunArtifact } from "./browserArtifact";
import { checkPreviewOrigin } from "./previewOrigin";

export type BrowserRunPhase =
  | "idle"
  | "loading"
  | "ready"
  | "agent"
  | "paused"
  | "stopped"
  | "done"
  | "blocked"
  | "error";

/** Console backlog kept per run; older lines are dropped, newest kept. */
export const BROWSER_CONSOLE_LIMIT = 200;

export interface BrowserRunOptions {
  bridge?: BrowserBridge;
  /** Agent actions queued for this run; in the product they come from the turn. */
  steps?: readonly BrowserAction[];
  /** Extra origins allowed beyond loopback. */
  allowlist?: readonly string[];
  initialUrl?: string;
  onArtifact?: (artifact: BrowserRunArtifact) => void;
  now?: () => Date;
}

export interface BrowserRunController {
  phase: BrowserRunPhase;
  /** The page currently rendered, or "" before the first successful open. */
  url: string;
  title: string;
  draftUrl: string;
  blockedMessage: string | null;
  errorMessage: string | null;
  /** Index of the step in flight, or -1. */
  stepIndex: number;
  steps: readonly BrowserAction[];
  stepsRun: number;
  console: BrowserConsoleEntry[];
  artifacts: BrowserRunArtifact[];
  bridgeReady: boolean;
  setDraftUrl(value: string): void;
  open(): Promise<void>;
  startAgent(): void;
  takeOver(): void;
  resumeAgent(): void;
  stop(): Promise<void>;
  capture(): Promise<void>;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Drives one browser-use session: the preview target, the agent step loop,
 * console capture and the artifacts saved on stop or on demand.
 *
 * The loop checks the phase before every step, so Stop and Take over both
 * halt it at the next boundary; the page itself is never unloaded by either.
 */
export function useBrowserRun(options: BrowserRunOptions): BrowserRunController {
  const {
    bridge,
    steps = [],
    allowlist = [],
    initialUrl = "",
    onArtifact,
    now = () => new Date(),
  } = options;

  const [phase, setPhase] = useState<BrowserRunPhase>("idle");
  const [draftUrl, setDraftUrl] = useState(initialUrl);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [consoleEntries, setConsoleEntries] = useState<BrowserConsoleEntry[]>(
    [],
  );
  const [artifacts, setArtifacts] = useState<BrowserRunArtifact[]>([]);
  const [stepIndex, setStepIndex] = useState(-1);
  const [stepsRun, setStepsRun] = useState(0);

  const phaseRef = useRef<BrowserRunPhase>("idle");
  const urlRef = useRef("");
  const titleRef = useRef("");
  const consoleRef = useRef<BrowserConsoleEntry[]>([]);
  const stepIndexRef = useRef(-1);
  const stepsRunRef = useRef(0);
  const startedAtRef = useRef(0);
  const artifactCountRef = useRef(0);

  const setPhaseBoth = useCallback((next: BrowserRunPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const setTarget = useCallback((nextUrl: string, nextTitle: string) => {
    urlRef.current = nextUrl;
    titleRef.current = nextTitle;
    setUrl(nextUrl);
    setTitle(nextTitle);
  }, []);

  // Console: seed with the bridge's history, then follow live events. Ids are
  // bridge-owned, so a message that arrives twice (history + live) lands once.
  useEffect(() => {
    if (!bridge) return;
    const seen = new Set(consoleRef.current.map((entry) => entry.id));
    const merged = [...consoleRef.current];
    for (const entry of bridge.consoleEntries()) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      merged.push(entry);
    }
    consoleRef.current = merged.slice(-BROWSER_CONSOLE_LIMIT);
    setConsoleEntries(consoleRef.current);
    const unsubscribe = bridge.onConsole((entry) => {
      if (seen.has(entry.id)) return;
      seen.add(entry.id);
      consoleRef.current = [...consoleRef.current, entry].slice(
        -BROWSER_CONSOLE_LIMIT,
      );
      setConsoleEntries(consoleRef.current);
    });
    return unsubscribe;
  }, [bridge]);

  // Leaving the panel ends any run and releases the page; the artifact is
  // deliberately not saved here, because unmount is not a user decision.
  useEffect(
    () => () => {
      phaseRef.current = "idle";
      bridge?.setAgentControl?.(false);
    },
    [bridge],
  );

  const saveArtifact = useCallback(
    async (stopReason: BrowserRunArtifact["stopReason"]) => {
      const capturedAt = now();
      let screenshot: BrowserScreenshot | null = null;
      let screenshotError: string | null = null;
      if (bridge && urlRef.current) {
        try {
          screenshot = await bridge.screenshot();
        } catch (cause) {
          screenshotError = messageOf(cause);
        }
      }
      artifactCountRef.current += 1;
      const endedAt = capturedAt.getTime();
      const artifact = buildBrowserRunArtifact({
        id: `browser-run-${artifactCountRef.current}`,
        url: urlRef.current,
        title: titleRef.current,
        createdAt: capturedAt.toISOString(),
        startedAt: startedAtRef.current || endedAt,
        endedAt,
        stepsRun: stepsRunRef.current,
        console: consoleRef.current,
        screenshot,
        screenshotError,
        stopReason,
      });
      setArtifacts((previous) => [artifact, ...previous]);
      onArtifact?.(artifact);
    },
    [bridge, now, onArtifact],
  );

  const open = useCallback(async () => {
    const check = checkPreviewOrigin(draftUrl, allowlist);
    if (!check.allowed) {
      setBlockedMessage(check.message);
      setTarget("", "");
      setPhaseBoth("blocked");
      return;
    }
    setBlockedMessage(null);
    setErrorMessage(null);
    if (phaseRef.current === "agent" || phaseRef.current === "paused") {
      // Opening another page ends the agent's hold on the old one.
      bridge?.setAgentControl?.(false);
    }
    setPhaseBoth("loading");
    startedAtRef.current = now().getTime();
    if (!bridge) {
      // Preview-only: the renderer can show the page, but there is nothing
      // to drive, capture or read console from.
      setTarget(check.url, "");
      setPhaseBoth("ready");
      return;
    }
    try {
      const page = await bridge.load(check.url);
      setTarget(page.url || check.url, page.title);
      setPhaseBoth("ready");
    } catch (cause) {
      setTarget(check.url, "");
      setErrorMessage(messageOf(cause));
      setPhaseBoth("error");
    }
  }, [allowlist, bridge, draftUrl, now, setPhaseBoth, setTarget]);

  const runRemaining = useCallback(async () => {
    if (!bridge) return;
    for (
      let index = stepIndexRef.current + 1;
      index < steps.length;
      index += 1
    ) {
      if (phaseRef.current !== "agent") return;
      stepIndexRef.current = index;
      setStepIndex(index);
      // Counted when dispatched, not when settled: Stop must not wait for
      // the in-flight action, and the artifact should still say it ran.
      stepsRunRef.current += 1;
      setStepsRun(stepsRunRef.current);
      try {
        await bridge.runStep(steps[index]);
      } catch (cause) {
        setErrorMessage(
          `Step ${index + 1} (${steps[index].label}) failed: ${messageOf(cause)}`,
        );
        setPhaseBoth("ready");
        return;
      }
      // Stop or Take over may have landed while the step was in flight; the
      // loop ends here at the boundary either way.
      if (phaseRef.current !== "agent") return;
    }
    if (phaseRef.current === "agent") setPhaseBoth("done");
  }, [bridge, setPhaseBoth, steps]);

  const startAgent = useCallback(() => {
    if (!bridge || steps.length === 0) return;
    if (!["ready", "stopped", "done"].includes(phaseRef.current)) return;
    stepIndexRef.current = -1;
    stepsRunRef.current = 0;
    setStepIndex(-1);
    setStepsRun(0);
    startedAtRef.current = now().getTime();
    setErrorMessage(null);
    bridge.setAgentControl?.(true);
    setPhaseBoth("agent");
    void runRemaining();
  }, [bridge, now, runRemaining, setPhaseBoth, steps.length]);

  const takeOver = useCallback(() => {
    if (phaseRef.current !== "agent") return;
    bridge?.setAgentControl?.(false);
    setPhaseBoth("paused");
  }, [bridge, setPhaseBoth]);

  const resumeAgent = useCallback(() => {
    if (phaseRef.current !== "paused") return;
    bridge?.setAgentControl?.(true);
    setPhaseBoth("agent");
    void runRemaining();
  }, [bridge, runRemaining, setPhaseBoth]);

  const stop = useCallback(async () => {
    if (phaseRef.current !== "agent" && phaseRef.current !== "paused") {
      return;
    }
    bridge?.setAgentControl?.(false);
    // The phase flips first so the loop cannot start another step while the
    // screenshot is being captured; the page stays exactly where it is.
    setPhaseBoth("stopped");
    // A Savvy-backed bridge stops its engine task here; the webbuild
    // renderer has no backend, so the optional call is a no-op there.
    try {
      await bridge?.stop?.();
    } catch (cause) {
      setErrorMessage(`Stop failed: ${messageOf(cause)}`);
    }
    await saveArtifact("stopped");
  }, [bridge, saveArtifact, setPhaseBoth]);

  const capture = useCallback(async () => {
    if (!bridge || !urlRef.current) return;
    if (phaseRef.current === "loading" || phaseRef.current === "blocked") return;
    await saveArtifact("captured");
  }, [bridge, saveArtifact]);

  return {
    phase,
    url,
    title,
    draftUrl,
    blockedMessage,
    errorMessage,
    stepIndex,
    steps,
    stepsRun,
    console: consoleEntries,
    artifacts,
    bridgeReady: Boolean(bridge),
    setDraftUrl,
    open,
    startAgent,
    takeOver,
    resumeAgent,
    stop,
    capture,
  };
}
