import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  BrowserAction,
  BrowserBridge,
  BrowserConsoleEntry,
  BrowserConsoleLevel,
  BrowserPageInfo,
  BrowserScreenshot,
} from "./browserBridge";
import { bytesToBase64 } from "./browserBridge";
import type { BrowserRunArtifact } from "./browserArtifact";
import type { BrowserPreviewRendererProps } from "./BrowserUsePanel";
import { BrowserUsePanel, browserLayout } from "./BrowserUsePanel";

initI18n();

beforeEach(() => {
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  // Width tests set innerWidth; put jsdom's default back for the next file.
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1024,
  });
});

/** The eight PNG signature bytes: enough for a real `data:image/png` URL. */
const FIXTURE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const STEPS: BrowserAction[] = [
  { id: "step-1", kind: "click", label: "click #open", target: "#open" },
  { id: "step-2", kind: "type", label: "type into #name", target: "#name" },
  { id: "step-3", kind: "key", label: "press Enter", target: "#name" },
];

interface Gate {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

class FakeBridge implements BrowserBridge {
  loaded: string[] = [];
  performed: BrowserAction[] = [];
  agentControl: boolean[] = [];
  consoleLog: BrowserConsoleEntry[] = [];
  listeners = new Set<(entry: BrowserConsoleEntry) => void>();
  gates = new Map<string, Gate>();
  nextConsoleId = 1;
  pageTitle = "Local fixture";
  loadError: Error | null = null;
  screenshotError: Error | null = null;

  gate(actionId: string): Gate {
    const gate = deferred();
    this.gates.set(actionId, gate);
    return gate;
  }

  async load(url: string): Promise<BrowserPageInfo> {
    if (this.loadError) throw this.loadError;
    this.loaded.push(url);
    return { url, title: this.pageTitle };
  }

  async runStep(action: BrowserAction): Promise<void> {
    this.performed.push(action);
    await this.gates.get(action.id)?.promise;
  }

  async screenshot(): Promise<BrowserScreenshot> {
    if (this.screenshotError) throw this.screenshotError;
    return {
      mediaType: "image/png",
      data: FIXTURE_PNG,
      width: 320,
      height: 200,
    };
  }

  consoleEntries(): readonly BrowserConsoleEntry[] {
    return [...this.consoleLog];
  }

  onConsole(listener: (entry: BrowserConsoleEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setAgentControl(active: boolean): void {
    this.agentControl.push(active);
  }

  emit(
    level: BrowserConsoleLevel,
    text: string,
    source: string | null = null,
  ): BrowserConsoleEntry {
    const entry: BrowserConsoleEntry = {
      id: this.nextConsoleId,
      level,
      text,
      source,
      timestamp: "2026-12-19T12:00:00.000Z",
    };
    this.nextConsoleId += 1;
    this.consoleLog.push(entry);
    for (const listener of this.listeners) listener(entry);
    return entry;
  }
}

function renderPreview({ url, agentDriving }: BrowserPreviewRendererProps) {
  return (
    <div data-testid="preview-page" data-agent-driving={agentDriving}>
      {url}
    </div>
  );
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  fireEvent(window, new Event("resize"));
}

function openPreview(url = "http://localhost:3000/") {
  fireEvent.change(screen.getByLabelText("Preview address"), {
    target: { value: url },
  });
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
}

describe("browserLayout", () => {
  it("switches at the two inspector breakpoints", () => {
    expect(browserLayout(360)).toBe("narrow");
    expect(browserLayout(639)).toBe("narrow");
    expect(browserLayout(640)).toBe("medium");
    expect(browserLayout(1079)).toBe("medium");
    expect(browserLayout(1080)).toBe("wide");
    expect(browserLayout(1920)).toBe("wide");
  });
});

describe("BrowserUsePanel origins", () => {
  it("refuses a non-localhost origin and says why", () => {
    const bridge = new FakeBridge();
    render(
      <BrowserUsePanel
        bridge={bridge}
        renderer={renderPreview}
        initialUrl="https://example.com/"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(screen.getByRole("alert").textContent).toContain(
      "Blocked https://example.com",
    );
    expect(screen.getByRole("alert").textContent).toContain("allowlisted");
    expect(bridge.loaded).toHaveLength(0);
    expect(screen.queryByTestId("preview-page")).toBeNull();
  });

  it("opens localhost and an explicitly allowlisted origin", async () => {
    const bridge = new FakeBridge();
    const { unmount } = render(
      <BrowserUsePanel bridge={bridge} renderer={renderPreview} />,
    );
    openPreview("http://localhost:3000/");
    await screen.findByTestId("preview-page");
    expect(bridge.loaded).toEqual(["http://localhost:3000/"]);

    unmount();
    render(
      <BrowserUsePanel
        bridge={bridge}
        renderer={renderPreview}
        allowlist={["staging.example.test"]}
        initialUrl="https://staging.example.test/"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() =>
      expect(bridge.loaded).toContain("https://staging.example.test/"),
    );
  });

  it("keeps the preview usable without a bridge and says what is missing", async () => {
    render(<BrowserUsePanel renderer={renderPreview} />);
    openPreview();
    await screen.findByTestId("preview-page");
    expect(
      screen.getByText(/browser bridge is not connected/i),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Run agent" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

describe("BrowserUsePanel agent control", () => {
  it("Stop halts the remaining steps and leaves the page loaded", async () => {
    const bridge = new FakeBridge();
    const gate = bridge.gate("step-1");
    render(
      <BrowserUsePanel
        bridge={bridge}
        renderer={renderPreview}
        steps={STEPS}
      />,
    );
    openPreview();
    await screen.findByTestId("preview-page");

    fireEvent.click(screen.getByRole("button", { name: "Run agent" }));
    await waitFor(() => expect(bridge.performed).toHaveLength(1));
    expect(screen.getByText(/Step 1 of 3: click #open/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await act(async () => {
      gate.resolve();
    });

    expect(bridge.performed).toHaveLength(1);
    expect(
      screen.getByText("Agent stopped. The page is still loaded."),
    ).toBeTruthy();
    // The page stays: the preview still renders the loaded target.
    expect(screen.getByTestId("preview-page").textContent).toBe(
      "http://localhost:3000/",
    );
    await screen.findByRole("img", { name: /Screenshot of/ });
  });

  it("Take over pauses the agent until the user resumes", async () => {
    const bridge = new FakeBridge();
    const gate = bridge.gate("step-1");
    render(
      <BrowserUsePanel
        bridge={bridge}
        renderer={renderPreview}
        steps={STEPS}
      />,
    );
    openPreview();
    await screen.findByTestId("preview-page");

    fireEvent.click(screen.getByRole("button", { name: "Run agent" }));
    await waitFor(() => expect(bridge.performed).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));

    expect(screen.getByText("Agent paused")).toBeTruthy();
    expect(screen.getByText("You have control of the page.")).toBeTruthy();
    await act(async () => {
      gate.resolve();
    });
    expect(bridge.performed).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Resume agent" }));
    await waitFor(() => expect(bridge.performed).toHaveLength(3));
    await screen.findByText("Agent finished its steps.");
    expect(bridge.agentControl).toEqual([true, false, true]);
  });
});

describe("BrowserUsePanel console and artifacts", () => {
  it("captures a console error and attaches it to the artifact saved on stop", async () => {
    const bridge = new FakeBridge();
    const gate = bridge.gate("step-1");
    const saved: BrowserRunArtifact[] = [];
    render(
      <BrowserUsePanel
        bridge={bridge}
        renderer={renderPreview}
        steps={STEPS}
        onArtifact={(artifact) => saved.push(artifact)}
      />,
    );
    openPreview();
    await screen.findByTestId("preview-page");
    act(() => {
      bridge.emit("info", "page ready");
      bridge.emit("error", "Uncaught TypeError: boom", "app.js:12");
    });

    expect(screen.getByText("Uncaught TypeError: boom")).toBeTruthy();
    expect(screen.getByText("app.js:12 · 2026-12-19T12:00:00.000Z")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Run agent" }));
    await waitFor(() => expect(bridge.performed).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await act(async () => {
      gate.resolve();
    });

    const image = (await screen.findByRole("img", {
      name: /Screenshot of http:\/\/localhost:3000\//,
    })) as HTMLImageElement;
    expect(image.src).toBe(
      `data:image/png;base64,${bytesToBase64(FIXTURE_PNG)}`,
    );
    expect(screen.getByText(`${FIXTURE_PNG.byteLength} B · 320×200`)).toBeTruthy();
    expect(
      screen.getByText("Last error: Uncaught TypeError: boom"),
    ).toBeTruthy();
    expect(saved).toHaveLength(1);
    expect(saved[0].stopReason).toBe("stopped");
    expect(saved[0].lastError?.text).toBe("Uncaught TypeError: boom");
    expect(saved[0].stepsRun).toBe(1);
    expect(saved[0].screenshotBytes).toBe(FIXTURE_PNG.byteLength);
  });

  it("saves a screenshot artifact on demand", async () => {
    const bridge = new FakeBridge();
    render(<BrowserUsePanel bridge={bridge} renderer={renderPreview} />);
    openPreview();
    await screen.findByTestId("preview-page");

    fireEvent.click(screen.getByRole("button", { name: "Capture screenshot" }));

    const image = (await screen.findByRole("img", {
      name: /Screenshot of/,
    })) as HTMLImageElement;
    expect(image.src).toBe(
      `data:image/png;base64,${bytesToBase64(FIXTURE_PNG)}`,
    );
    expect(screen.getByText("captured")).toBeTruthy();
  });

  it("saves the log but says the screenshot failed", async () => {
    const bridge = new FakeBridge();
    bridge.screenshotError = new Error("capture timed out");
    render(<BrowserUsePanel bridge={bridge} renderer={renderPreview} />);
    openPreview();
    await screen.findByTestId("preview-page");

    fireEvent.click(screen.getByRole("button", { name: "Capture screenshot" }));

    await screen.findByText("Screenshot unavailable: capture timed out");
    expect(screen.queryByRole("img", { name: /Screenshot of/ })).toBeNull();
  });
});

describe("BrowserUsePanel at three widths", () => {
  it.each([
    [480, "narrow"],
    [800, "medium"],
    [1280, "wide"],
  ] as const)(
    "keeps the preview, console and artifacts in the DOM at %ipx (%s)",
    async (width, expected) => {
      setViewportWidth(width);
      const bridge = new FakeBridge();
      render(
        <BrowserUsePanel
          bridge={bridge}
          renderer={renderPreview}
          steps={STEPS}
        />,
      );

      const panel = screen.getByText("Embedded preview").closest("[data-layout]");
      expect(panel?.getAttribute("data-layout")).toBe(expected);

      openPreview();
      await screen.findByTestId("preview-page");
      expect(screen.getByRole("region", { name: "Page console" })).toBeTruthy();
      expect(
        screen.getByRole("region", { name: "Browser artifacts" }),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Run agent" })).toBeTruthy();
      expect(
        screen.getByRole("textbox", { name: "Preview address" }),
      ).toBeTruthy();
    },
  );
});
