import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { InteractiveDelivery } from "../../app/interactiveTurnRouter";
import type { Project, Thread, Turn } from "../../generated/app-server";
import type { ClientRuntime, SidecarStatus } from "../../rpc/contracts";
import { Composer } from "./Composer";
import type { ComposerCommand } from "./commands";

const tauriWebview = vi.hoisted(() => ({
  listeners: [] as Array<
    (event: { payload: { type: string; paths?: string[] } }) => void
  >,
  unlisten: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (
      callback: (event: {
        payload: { type: string; paths?: string[] };
      }) => void,
    ) => {
      tauriWebview.subscribe();
      tauriWebview.listeners.push(callback);
      return Promise.resolve(tauriWebview.unlisten);
    },
  }),
}));

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

// Every catalog the composer asks for is optional and self-hides on failure,
// so an offline runtime still renders the prompt itself.
const runtime = {
  request: vi.fn(async () => {
    throw new Error("offline in test");
  }),
  onNotification: vi.fn(async () => () => undefined),
} as unknown as ClientRuntime;

const project = {
  id: "project-1",
  canonicalPath: "/repo",
  displayName: "Repo",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  lastOpenedAt: "2026-12-01T00:00:00Z",
} as Project;

const thread = {
  id: "thread-1",
  projectId: "project-1",
  parentThreadId: null,
  title: "Session",
  mode: "code",
  status: "idle",
  model: null,
  connectionId: null,
  reasoningEffort: null,
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: "/repo",
  worktreePath: null,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  archivedAt: null,
} as Thread;

const executingTurn = {
  id: "turn-1",
  threadId: "thread-1",
  ordinal: 1,
  prompt: "Build it",
  status: "running",
  stopReason: null,
  errorCode: null,
  errorMessage: null,
  startedAt: "2026-12-01T00:00:00Z",
  completedAt: null,
} as Turn;

function renderComposer(
  executing: Turn | null,
  overrides: {
    runtime?: ClientRuntime;
    onCommand?: (command: ComposerCommand) => Promise<boolean>;
    onSend?: (
      prompt: string,
      skillIds?: string[],
      messageId?: string,
    ) => Promise<InteractiveDelivery | null>;
    editable?: boolean;
    canExecute?: boolean;
    busy?: boolean;
    disabledReason?: string | null;
    runtimePhase?: SidecarStatus["phase"];
    onRestartRuntime?: () => void;
    restartLabel?: string;
  } = {},
) {
  const onCommand = overrides.onCommand ?? vi.fn(async () => true);
  const onSend = overrides.onSend ?? vi.fn(async () => null);
  render(
    <Composer
      editable={overrides.editable ?? true}
      canExecute={overrides.canExecute ?? true}
      busy={overrides.busy ?? false}
      conversationStarted={false}
      executingTurn={executing}
      queuedTurns={[]}
      runtime={overrides.runtime ?? runtime}
      project={project}
      thread={thread}
      settings={null}
      goal={null}
      goalOutcome={null}
      goalTurns={[]}
      disabledReason={overrides.disabledReason ?? null}
      runtimePhase={overrides.runtimePhase}
      onRestartRuntime={overrides.onRestartRuntime}
      restartLabel={overrides.restartLabel}
      transcriptMode="normal"
      onTranscriptModeChange={vi.fn()}
      onModelChange={vi.fn()}
      onAccessPresetChange={vi.fn(async () => true)}
      onSetGoal={vi.fn(async () => true)}
      onPauseGoal={vi.fn(async () => undefined)}
      onResumeGoal={vi.fn(async () => undefined)}
      onContinueGoal={vi.fn(async () => undefined)}
      onClearGoal={vi.fn(async () => undefined)}
      onSelectGoalEvidence={vi.fn()}
      onPickContextFiles={vi.fn(async () => [])}
      onCommand={onCommand}
      onSend={onSend}
      steerSupported
      onInterrupt={vi.fn()}
      launchIntent={null}
      onLaunchIntentConsumed={vi.fn()}
    />,
  );
  return { onCommand, onSend };
}

describe("Composer placeholder", () => {
  it("teaches / commands and @ file mentions while idle", () => {
    renderComposer(null);
    const prompt = screen.getByPlaceholderText(/Type \/ for commands/);
    expect(prompt.getAttribute("placeholder")).toBe(
      "Ask Dirgha to build, inspect, or verify… Type / for commands, @ to mention a file",
    );
  });

  it("keeps teaching / and @ while a Turn is running", () => {
    renderComposer(executingTurn);
    const prompt = screen.getByPlaceholderText(/Type \/ for commands/);
    expect(prompt.getAttribute("placeholder")).toBe(
      "Send guidance or corrections to the active Turn… Type / for commands, @ to mention a file",
    );
  });

  it("opens the command menu for the / the placeholder promises", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText("Task instruction");
    fireEvent.change(prompt, { target: { value: "/" } });
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeTruthy();
    expect(screen.getByText("/new")).toBeTruthy();
  });
});

describe("Composer slash command keyboard navigation", () => {
  it("moves the active option with ArrowDown and ArrowUp", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText(
      "Task instruction",
    ) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "/" } });
    const listbox = screen.getByRole("listbox", { name: "Commands" });
    const options = screen.getAllByRole("option");
    expect(options.length).toBeGreaterThan(1);
    expect(prompt.getAttribute("aria-controls")).toBe(listbox.id);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(options[1]?.getAttribute("aria-selected")).toBe("false");
    expect(prompt.getAttribute("aria-activedescendant")).toBe(options[0]?.id);

    fireEvent.keyDown(prompt, { key: "ArrowDown" });
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    expect(options[0]?.getAttribute("aria-selected")).toBe("false");
    expect(prompt.getAttribute("aria-activedescendant")).toBe(options[1]?.id);

    fireEvent.keyDown(prompt, { key: "ArrowUp" });
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(prompt.getAttribute("aria-activedescendant")).toBe(options[0]?.id);

    // ArrowUp at the top stays on the first option.
    fireEvent.keyDown(prompt, { key: "ArrowUp" });
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(prompt.getAttribute("aria-activedescendant")).toBe(options[0]?.id);
  });

  it("selects the active option with Enter, then submits on the next Enter", async () => {
    const { onCommand, onSend } = renderComposer(null);
    const prompt = screen.getByLabelText(
      "Task instruction",
    ) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "/" } });
    fireEvent.keyDown(prompt, { key: "ArrowDown" });
    const options = screen.getAllByRole("option");
    expect(options[1]?.textContent).toContain("/paper");

    fireEvent.keyDown(prompt, { key: "Enter" });
    expect(prompt.value).toBe("/paper");
    expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull();
    expect(prompt.getAttribute("aria-activedescendant")).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(prompt, { key: "Enter" });
    await waitFor(() =>
      expect(onCommand).toHaveBeenCalledWith({ type: "paper" }),
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it("closes the menu with Escape without sending or running a command", () => {
    const { onCommand, onSend } = renderComposer(null);
    const prompt = screen.getByLabelText(
      "Task instruction",
    ) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "/" } });
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeTruthy();

    fireEvent.keyDown(prompt, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull();
    expect(prompt.value).toBe("/");
    expect(prompt.getAttribute("aria-activedescendant")).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();

    // Editing the prompt again brings the matching suggestions back.
    fireEvent.change(prompt, { target: { value: "/n" } });
    const escapedMenu = screen.getByRole("listbox", { name: "Commands" });
    const escapedOptions = within(escapedMenu).getAllByRole("option");
    expect(escapedOptions).toHaveLength(1);
    expect(escapedOptions[0]?.textContent).toContain("/new");
  });

  it("completes the active command with Tab and closes the menu", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText(
      "Task instruction",
    ) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "/rev" } });
    const menu = screen.getByRole("listbox", { name: "Commands" });
    const options = within(menu).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("/review");

    fireEvent.keyDown(prompt, { key: "Tab" });
    expect(prompt.value).toBe("/review");
    expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull();
  });

  it("still selects a command on click", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText(
      "Task instruction",
    ) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "/" } });
    fireEvent.click(screen.getByRole("option", { name: /\/new/ }));
    expect(prompt.value).toBe("/new");
    expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull();
  });
});

describe("Composer disabled state", () => {
  it("looks disabled and stops inviting typing when the composer cannot send", () => {
    renderComposer(null, {
      editable: false,
      disabledReason: "Waiting for the local App Server.",
    });
    const prompt = screen.getByLabelText("Task instruction") as HTMLTextAreaElement;
    expect(prompt.disabled).toBe(true);
    expect(prompt.getAttribute("placeholder")).toBe("Waiting for the local App Server.");
    expect(prompt.closest("[data-disabled]")).not.toBeNull();
    expect(prompt.getAttribute("placeholder")).not.toMatch(/Type \/ for commands/);
  });

  it("keeps the invitation and has no disabled marker while editable", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText("Task instruction");
    expect(prompt.getAttribute("placeholder")).toMatch(/Type \/ for commands/);
    expect(prompt.closest("[data-disabled]")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows an actionable restart control and disables pickers when the App Server is offline", () => {
    const onRestartRuntime = vi.fn();
    renderComposer(null, {
      editable: false,
      canExecute: false,
      disabledReason: "Local service is offline — restart it to continue.",
      runtimePhase: "crashed",
      onRestartRuntime,
    });
    const prompt = screen.getByLabelText("Task instruction") as HTMLTextAreaElement;
    expect(prompt.disabled).toBe(true);
    expect(prompt.closest("[data-disabled]")).not.toBeNull();
    const accessSelect = screen.getByLabelText(
      "New submissions access",
    ) as HTMLSelectElement;
    expect(accessSelect.disabled).toBe(true);
    const sendButton = screen.getByRole("button", { name: "Run turn" }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    const status = screen.getByRole("status");
    expect(status.getAttribute("data-runtime-phase")).toBe("crashed");
    expect(status.textContent).toContain(
      "Local service is offline — restart it to continue.",
    );
    const restart = screen.getByRole("button", { name: "Restart service" });
    fireEvent.click(restart);
    expect(onRestartRuntime).toHaveBeenCalledTimes(1);
  });

  it("shows connecting status without a restart button while the App Server is starting", () => {
    const onRestartRuntime = vi.fn();
    renderComposer(null, {
      editable: false,
      canExecute: false,
      disabledReason: "Waiting for the local App Server.",
      runtimePhase: "starting",
      onRestartRuntime,
    });
    const status = screen.getByRole("status");
    expect(status.getAttribute("data-runtime-phase")).toBe("starting");
    expect(status.textContent).toContain("Waiting for the local App Server.");
    expect(screen.queryByRole("button", { name: "Restart service" })).toBeNull();
  });
});

describe("Composer voice input", () => {
  const dictationRuntime = {
    request: vi.fn(async (method: string) => {
      if (method === "dictation/status") {
        return { available: true, model: "parakeet", maxAudioSeconds: 120 };
      }
      throw new Error("offline in test");
    }),
    onNotification: vi.fn(async () => () => undefined),
  } as unknown as ClientRuntime;

  it("shows the mic state and toggles hands-free listening", async () => {
    renderComposer(null, { runtime: dictationRuntime });
    const mic = await screen.findByRole("button", {
      name: "Start voice input",
    });
    expect(mic.getAttribute("data-state")).toBe("idle");
    const handsFree = screen.getByRole("button", {
      name: "Hands-free listening",
    });
    expect(handsFree.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(handsFree);
    expect(handsFree.getAttribute("aria-pressed")).toBe("true");
  });
});

function dispatchDrag(target: Element, type: string, dataTransfer?: unknown) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  if (dataTransfer !== undefined) {
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  }
  fireEvent(target, event);
  return event;
}

describe("Composer file drop", () => {
  beforeEach(() => localStorage.clear());

  it("attaches dropped files into the same chip list as the attach control", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText("Task instruction");
    const target = prompt.closest("div")!;
    const file = new File(["dropped"], "dropped.txt", { type: "text/plain" });
    const transfer = {
      items: [{ kind: "file", type: "text/plain", getAsFile: () => file }],
      files: [file],
    };
    expect(dispatchDrag(target, "dragover", transfer).defaultPrevented).toBe(
      true,
    );
    expect(dispatchDrag(target, "drop", transfer).defaultPrevented).toBe(true);
    expect(
      screen.getByLabelText("Attached context files").textContent,
    ).toContain("dropped.txt");
  });

  it("submits dropped attachments through the existing workspace context prompt", async () => {
    const onSend = vi.fn(async () => null);
    renderComposer(null, { onSend });
    const prompt = screen.getByLabelText("Task instruction");
    const target = prompt.closest("div")!;
    const files = [
      new File(["a"], "one.txt", { type: "text/plain" }),
      new File(["b"], "two.md", { type: "text/markdown" }),
    ];
    dispatchDrag(target, "drop", {
      items: files.map((file) => ({
        kind: "file",
        type: file.type,
        getAsFile: () => file,
      })),
      files,
    });
    const chip = screen.getByLabelText("Attached context files").textContent;
    expect(chip).toContain("one.txt");
    expect(chip).toContain("two.md");
    fireEvent.change(prompt, { target: { value: "summarize both" } });
    fireEvent.keyDown(prompt, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const sent = (onSend.mock.calls[0] as unknown[])[0] as string;
    expect(sent).toBe(
      "summarize both\n\nAttached workspace context:\n- one.txt\n- two.md",
    );
  });

  it("leaves text drags to the browser instead of treating them as attachments", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText("Task instruction");
    const target = prompt.closest("div")!;
    const textTransfer = { items: [{ kind: "string", type: "text/plain" }] };
    expect(dispatchDrag(target, "dragover", textTransfer).defaultPrevented).toBe(
      false,
    );
    expect(dispatchDrag(target, "drop", textTransfer).defaultPrevented).toBe(
      false,
    );
    expect(screen.queryByLabelText("Attached context files")).toBeNull();
    expect(
      screen.queryByText(
        "Only files inside this Session workspace can be attached.",
      ),
    ).toBeNull();
  });

  it("rejects files outside the workspace with the existing workspace error", () => {
    renderComposer(null);
    const prompt = screen.getByLabelText("Task instruction");
    const target = prompt.closest("div")!;
    const outside = new File(["x"], "outside.txt", { type: "text/plain" });
    Object.defineProperty(outside, "path", { value: "/etc/outside.txt" });
    const transfer = {
      items: [{ kind: "file", type: "text/plain", getAsFile: () => outside }],
      files: [outside],
    };
    expect(dispatchDrag(target, "drop", transfer).defaultPrevented).toBe(true);
    expect(screen.queryByLabelText("Attached context files")).toBeNull();
    expect(
      screen.getByText(
        "Only files inside this Session workspace can be attached.",
      ),
    ).not.toBeNull();
  });

  it("claims file drags while busy or disabled so the browser cannot navigate away", () => {
    renderComposer(executingTurn, { busy: true });
    let prompt = screen.getByLabelText("Task instruction");
    let target = prompt.closest("div")!;
    let file = new File(["x"], "busy.txt", { type: "text/plain" });
    let transfer = {
      items: [{ kind: "file", type: "text/plain", getAsFile: () => file }],
      files: [file],
    };
    expect(dispatchDrag(target, "dragenter", transfer).defaultPrevented).toBe(
      true,
    );
    expect(dispatchDrag(target, "dragover", transfer).defaultPrevented).toBe(
      true,
    );
    expect(dispatchDrag(target, "drop", transfer).defaultPrevented).toBe(true);
    expect(screen.queryByLabelText("Attached context files")).toBeNull();
    cleanup();

    renderComposer(null, { editable: false });
    prompt = screen.getByLabelText("Task instruction");
    target = prompt.closest("div")!;
    file = new File(["x"], "disabled.txt", { type: "text/plain" });
    transfer = {
      items: [{ kind: "file", type: "text/plain", getAsFile: () => file }],
      files: [file],
    };
    expect(dispatchDrag(target, "dragover", transfer).defaultPrevented).toBe(
      true,
    );
    expect(dispatchDrag(target, "drop", transfer).defaultPrevented).toBe(true);
    expect(screen.queryByLabelText("Attached context files")).toBeNull();
  });
});

describe("Composer Tauri drag-drop bridge", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    tauriWebview.listeners.length = 0;
    tauriWebview.unlisten.mockClear();
    tauriWebview.subscribe.mockClear();
  });

  it("maps native Tauri drop paths onto the attachment list and unsubscribes on unmount", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    renderComposer(null);
    await waitFor(() =>
      expect(tauriWebview.subscribe).toHaveBeenCalledTimes(1),
    );
    const listener = tauriWebview.listeners[0];
    listener({ payload: { type: "enter", paths: ["/repo/ignored.txt"] } });
    listener({ payload: { type: "over", paths: ["/repo/ignored.txt"] } });
    listener({ payload: { type: "leave" } });
    expect(screen.queryByLabelText("Attached context files")).toBeNull();
    listener({
      payload: { type: "drop", paths: ["/repo/native.txt", "/etc/passwd"] },
    });
    await waitFor(() =>
      expect(
        screen.getByLabelText("Attached context files").textContent,
      ).toContain("native.txt"),
    );
    const chip = screen.getByLabelText("Attached context files").textContent;
    expect(chip).not.toContain("passwd");
    expect(
      screen.getByText(
        "Only files inside this Session workspace can be attached.",
      ),
    ).not.toBeNull();
    cleanup();
    expect(tauriWebview.unlisten).toHaveBeenCalledTimes(1);
  });

  it("does not subscribe outside the Tauri host", async () => {
    renderComposer(null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tauriWebview.subscribe).not.toHaveBeenCalled();
  });
});
