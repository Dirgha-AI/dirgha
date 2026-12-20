/**
 * Desktop DOM e2e journeys.
 *
 * This host has no browser or Electron/Tauri harness, so the "end to end"
 * layer here drives the real feature components in jsdom against fake
 * backends (a fake runtime, a fake update service, and a fake first-run
 * backend). The Playwright suites in desktop/e2e/ stay the browser/native
 * layer. Every scenario is named, and the suite asserts its own count.
 */

import type { ComponentProps } from "react";
import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../app/i18n";
import { RuntimeNotice } from "../components/RuntimeNotice";
import { ApprovalCard } from "../features/execution/ApprovalCard";
import { Composer } from "../features/execution/Composer";
import { OnboardingChecklist } from "../features/onboarding/OnboardingChecklist";
import {
  ONBOARDING_STATE_KEY,
  type OnboardingSignals,
  type OnboardingStepId,
  type OnboardingStorage,
  parseOnboardingState,
} from "../features/onboarding/onboardingChecklist.logic";
import { ArtifactPreview } from "../features/inspector/ArtifactPreview";
import { NotificationsSection } from "../features/settings/sections/NotificationsSection";
import { UpdatesCard } from "../features/settings/sections/UpdatesCard";
import type {
  Approval,
  Artifact,
  Project,
  Thread,
  Turn,
} from "../generated/app-server";
import type {
  BridgeError,
  ClientRuntime,
  DesktopUpdateProgress,
  SidecarStatus,
} from "../rpc/contracts";

beforeAll(() => {
  initI18n();
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const scenarioNames: string[] = [];

/** Register a named e2e scenario and keep it in the count. */
function scenario(name: string, run: () => void | Promise<void>): void {
  scenarioNames.push(name);
  it(name, run);
}

function memoryStorage(initial: Record<string, string> = {}): OnboardingStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

/* ------------------------------------------------------------------ */
/* Fake backends                                                       */
/* ------------------------------------------------------------------ */

class FakeFirstRunBackend {
  providerKey: string | null = null;
  workspace: string | null = null;
  readonly turns: string[] = [];

  configureProvider(key: string): void {
    this.providerKey = key;
  }

  openWorkspace(path: string): void {
    this.workspace = path;
  }

  sendTurn(prompt: string): void {
    if (!this.providerKey) throw new Error("no provider configured");
    if (!this.workspace) throw new Error("no workspace open");
    this.turns.push(prompt);
  }
}

function FirstRunJourney({
  backend,
  storage,
}: {
  backend: FakeFirstRunBackend;
  storage: OnboardingStorage;
}) {
  const [signals, setSignals] = useState<OnboardingSignals>({});
  const [composing, setComposing] = useState(false);
  const mark = (step: OnboardingStepId) =>
    setSignals((previous) => ({ ...previous, [step]: true }));

  return (
    <div>
      <OnboardingChecklist
        storage={storage}
        signals={signals}
        onConfigureProvider={() => {
          backend.configureProvider("sk-test");
          mark("provider-key");
        }}
        onChooseWorkspace={() => {
          backend.openWorkspace("/repo");
          mark("workspace");
        }}
        onComposeFirstMessage={() => setComposing(true)}
      />
      {composing ? (
        <Composer
          {...composerProps({
            onSend: async (prompt) => {
              backend.sendTurn(prompt);
              mark("first-message");
              return "started";
            },
          })}
        />
      ) : null}
    </div>
  );
}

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

const runningTurn = {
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

const offlineRuntime = {
  request: vi.fn(async () => {
    throw new Error("offline in test");
  }),
  onNotification: vi.fn(async () => () => undefined),
} as unknown as ClientRuntime;

function composerProps(
  overrides: Partial<ComponentProps<typeof Composer>> = {},
): ComponentProps<typeof Composer> {
  return {
    editable: true,
    canExecute: true,
    busy: false,
    conversationStarted: false,
    executingTurn: null,
    queuedTurns: [],
    runtime: offlineRuntime,
    project,
    thread,
    settings: null,
    goal: null,
    goalOutcome: null,
    goalTurns: [],
    disabledReason: null,
    transcriptMode: "normal",
    onTranscriptModeChange: vi.fn(),
    onModelChange: vi.fn(),
    onAccessPresetChange: vi.fn(async () => true),
    onSetGoal: vi.fn(async () => true),
    onPauseGoal: vi.fn(async () => undefined),
    onResumeGoal: vi.fn(async () => undefined),
    onContinueGoal: vi.fn(async () => undefined),
    onClearGoal: vi.fn(async () => undefined),
    onSelectGoalEvidence: vi.fn(),
    onPickContextFiles: vi.fn(async () => []),
    onCommand: vi.fn(async () => true),
    onSend: vi.fn(async () => null),
    steerSupported: true,
    onInterrupt: vi.fn(),
    launchIntent: null,
    onLaunchIntentConsumed: vi.fn(),
    ...overrides,
  };
}

function approval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "apr-1",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    category: "command",
    status: "pending",
    request: {
      toolName: "bash",
      arguments: { command: "rm -rf build" },
      reason: "Running a command needs your approval.",
      sessionScope: {
        keys: ["cmd:rm -rf build"],
        target: "`rm -rf build`",
        label: "Always allow `rm -rf build` this session",
      },
    },
    decision: null,
    requestedAt: "2026-12-01T00:00:00Z",
    resolvedAt: null,
    ...overrides,
  };
}

function artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    threadId: "thread-1",
    turnId: "turn-1",
    workflowRunId: null,
    kind: "report",
    name: "result.html",
    mediaType: "text/html",
    storagePath: "runs/result.html",
    byteSize: 42,
    metadata: {},
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

const readyStatus: SidecarStatus = {
  phase: "ready",
  message: null,
  launchSource: "test",
  serverInfo: null,
};

const crashedStatus: SidecarStatus = {
  phase: "crashed",
  message: "The App Server exited unexpectedly.",
  errorCode: "CONNECTION_LOST",
  launchSource: "test",
  serverInfo: null,
};

function updateRuntime(options: {
  updates?: boolean;
  check?: () => Promise<{
    currentVersion: string;
    version: string;
    date: string | null;
    body: string | null;
  } | null>;
  install?: (listener: (progress: DesktopUpdateProgress) => void) => Promise<void>;
}): ClientRuntime {
  return {
    host: {
      kind: "desktop",
      nativeOpen: true,
      updates: options.updates ?? true,
    },
    checkForUpdate: vi.fn(options.check ?? (async () => null)),
    installUpdate: vi.fn(options.install ?? (async () => undefined)),
  } as unknown as ClientRuntime;
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */

describe("desktop e2e journeys", () => {
  /* Onboarding */
  scenario("onboarding: a fresh profile starts at zero of three", () => {
    render(<OnboardingChecklist storage={memoryStorage()} />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
    expect(screen.getByText("0 of 3")).toBeTruthy();
  });

  scenario("onboarding: progress survives a restart", () => {
    const storage = memoryStorage();
    const first = render(
      <OnboardingChecklist storage={storage} signals={{ "provider-key": true }} />,
    );
    expect(screen.getByText("1 of 3")).toBeTruthy();
    first.unmount();
    render(<OnboardingChecklist storage={storage} />);
    expect(screen.getByText("1 of 3")).toBeTruthy();
  });

  scenario("onboarding: skip is persisted and stays dismissed", () => {
    const storage = memoryStorage();
    const first = render(<OnboardingChecklist storage={storage} />);
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(first.container.firstChild).toBeNull();
    first.unmount();
    const second = render(<OnboardingChecklist storage={storage} />);
    expect(second.container.firstChild).toBeNull();
  });

  scenario("onboarding: corrupt stored progress falls back to a fresh checklist", () => {
    const storage = memoryStorage({ [ONBOARDING_STATE_KEY]: "{broken" });
    render(<OnboardingChecklist storage={storage} />);
    expect(screen.getByText("0 of 3")).toBeTruthy();
  });

  scenario(
    "onboarding: fresh profile reaches its first Turn and the checklist retires",
    async () => {
      const backend = new FakeFirstRunBackend();
      const storage = memoryStorage();
      const first = render(
        <FirstRunJourney backend={backend} storage={storage} />,
      );

      fireEvent.click(
        screen.getByRole("button", {
          name: "Configure provider: Connect a model provider",
        }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Open folder: Open a workspace" }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: "Write a message: Send your first message",
        }),
      );

      fireEvent.change(screen.getByLabelText("Task instruction"), {
        target: { value: "Hello from a fresh profile" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Run turn" }));

      await waitFor(() =>
        expect(backend.turns).toEqual(["Hello from a fresh profile"]),
      );
      expect(backend.providerKey).toBe("sk-test");
      expect(backend.workspace).toBe("/repo");
      await waitFor(() =>
        expect(screen.queryByRole("progressbar")).toBeNull(),
      );
      expect(
        parseOnboardingState(storage.data.get(ONBOARDING_STATE_KEY) ?? null)
          .completed,
      ).toEqual(["provider-key", "workspace", "first-message"]);

      first.unmount();
      const second = render(
        <OnboardingChecklist storage={storage} />,
      );
      expect(second.container.firstChild).toBeNull();
    },
  );

  /* Chat */
  scenario("chat: a prompt is delivered once to the backend", async () => {
    const onSend = vi.fn(async () => "started" as const);
    render(<Composer {...composerProps({ onSend })} />);
    fireEvent.change(screen.getByLabelText("Task instruction"), {
      target: { value: "Fix the failing test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run turn" }));
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith("Fix the failing test", []),
    );
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  scenario("chat: a running Turn switches to guidance and queueing", async () => {
    const onSend = vi.fn(async () => "steered" as const);
    render(<Composer {...composerProps({ executingTurn: runningTurn, onSend })} />);
    fireEvent.change(screen.getByLabelText("Task instruction"), {
      target: { value: "Also cover the edge case" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Queue next" }));
    // Queuing is optimistic and local: the message appears in the pending
    // list at once and nothing is delivered while the Turn runs.
    expect(await screen.findByText("Also cover the edge case")).toBeTruthy();
    expect(
      screen.getByRole("list", { name: "Queued messages" }),
    ).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });

  scenario("chat: a queued message offers steer into the running Turn", () => {
    render(<Composer {...composerProps({ executingTurn: runningTurn })} />);
    fireEvent.change(screen.getByLabelText("Task instruction"), {
      target: { value: "Prefer the smaller fix" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Queue next" }));
    expect(
      screen.getByRole("list", { name: "Queued messages" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Steer message 1 into the running Turn",
      }),
    ).toBeTruthy();
    // Delivery itself is covered by the queue hook tests, which can drive the
    // Turn's end without this journey harness.
  });

  scenario("chat: Stop turn interrupts the running Turn", () => {
    const onInterrupt = vi.fn();
    render(
      <Composer
        {...composerProps({ executingTurn: runningTurn, onInterrupt })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop turn" }));
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  scenario("chat: an unsent draft survives a remount", () => {
    const first = render(<Composer {...composerProps()} />);
    fireEvent.change(screen.getByLabelText("Task instruction"), {
      target: { value: "half-written thought" },
    });
    first.unmount();
    render(<Composer {...composerProps()} />);
    expect(
      (screen.getByLabelText("Task instruction") as HTMLTextAreaElement).value,
    ).toBe("half-written thought");
  });

  /* Approvals */
  scenario("approvals: Allow once responds with approved_once", () => {
    const onRespond = vi.fn();
    render(<ApprovalCard approval={approval()} busy={false} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(onRespond).toHaveBeenCalledWith("apr-1", "approved_once");
  });

  scenario("approvals: Deny responds with denied", () => {
    const onRespond = vi.fn();
    render(<ApprovalCard approval={approval()} busy={false} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onRespond).toHaveBeenCalledWith("apr-1", "denied");
  });

  scenario("approvals: the session action names its exact scope", () => {
    const onRespond = vi.fn();
    render(<ApprovalCard approval={approval()} busy={false} onRespond={onRespond} />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Always allow `rm -rf build` this Session",
      }),
    );
    expect(onRespond).toHaveBeenCalledWith("apr-1", "approved_session");
  });

  scenario("approvals: a busy card cannot decide twice", () => {
    const onRespond = vi.fn();
    render(<ApprovalCard approval={approval()} busy onRespond={onRespond} />);
    for (const button of screen.getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });

  scenario("approvals: a resolved card shows the outcome and no actions", () => {
    render(
      <ApprovalCard
        approval={approval({ status: "denied", decision: null })}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Denied");
    expect(screen.queryByRole("button")).toBeNull();
  });

  /* Settings */
  scenario("settings: a notification preference persists across a remount", () => {
    const first = render(<NotificationsSection />);
    fireEvent.click(screen.getByLabelText(/Approval requests/));
    first.unmount();
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty(
      "checked",
      false,
    );
  });

  scenario("settings: corrupt notification preferences fall back to defaults", () => {
    window.localStorage.setItem("dirgha.notificationPrefs.v1", "{not json");
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty(
      "checked",
      true,
    );
  });

  /* Artifacts */
  scenario("artifacts: HTML renders in a sandboxed iframe", async () => {
    const preview = artifact();
    const runtime = {
      request: vi.fn(async () => ({
        artifact: preview,
        content: "<h1>Report</h1>",
        truncated: false,
        directory: false,
        nextOffset: null,
      })),
    } as unknown as ClientRuntime;
    render(<ArtifactPreview runtime={runtime} artifact={preview} />);
    const frame = await screen.findByTitle("Rendered preview");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  });

  scenario("artifacts: text falls back to the source view", async () => {
    const preview = artifact({ name: "notes.txt", mediaType: "text/plain" });
    const runtime = {
      request: vi.fn(async () => ({
        artifact: preview,
        content: "# Notes",
        truncated: false,
        directory: false,
        nextOffset: null,
      })),
    } as unknown as ClientRuntime;
    render(<ArtifactPreview runtime={runtime} artifact={preview} />);
    expect(await screen.findByText("# Notes")).toBeTruthy();
    expect(screen.queryByTitle("Rendered preview")).toBeNull();
  });

  scenario("artifacts: a read failure is shown, not hidden", async () => {
    const preview = artifact();
    const runtime = {
      request: vi.fn(async () => {
        throw new Error("artifact store unavailable");
      }),
    } as unknown as ClientRuntime;
    render(<ArtifactPreview runtime={runtime} artifact={preview} />);
    expect(await screen.findByText("artifact store unavailable")).toBeTruthy();
  });

  /* Updates */
  scenario("updates: checking offers a release but installs nothing yet", async () => {
    const installUpdate = vi.fn(async () => undefined);
    const runtime = updateRuntime({
      check: async () => ({
        currentVersion: "2.1.3",
        version: "2.2.0",
        date: null,
        body: "Release notes",
      }),
      install: installUpdate,
    });
    render(<UpdatesCard runtime={runtime} />);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText(/Dirgha 2.2.0 is available/)).toBeTruthy();
    expect(installUpdate).not.toHaveBeenCalled();
  });

  scenario("updates: installation runs only after the user clicks Install", async () => {
    const installUpdate = vi.fn(async (listener: (progress: DesktopUpdateProgress) => void) => {
      listener({ phase: "started", downloadedBytes: 0, totalBytes: 100 });
      listener({ phase: "progress", downloadedBytes: 40, totalBytes: 100 });
      listener({ phase: "finished", downloadedBytes: 100, totalBytes: 100 });
    });
    const runtime = updateRuntime({
      check: async () => ({
        currentVersion: "2.1.3",
        version: "2.2.0",
        date: null,
        body: null,
      }),
      install: installUpdate,
    });
    render(<UpdatesCard runtime={runtime} />);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Install 2.2.0" }));
    await waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));
    expect(screen.getAllByText(/Installing/).length).toBeGreaterThan(0);
  });

  scenario("updates: an offline check says so instead of up to date", async () => {
    const runtime = updateRuntime({
      check: async () => {
        throw Object.assign(new Error("connection lost"), {
          code: "CONNECTION_LOST",
        });
      },
    });
    render(<UpdatesCard runtime={runtime} />);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(
      await screen.findByText(/The update service is unreachable/),
    ).toBeTruthy();
    expect(screen.queryByText(/up to date/)).toBeNull();
  });

  scenario("updates: an unconfigured channel is named honestly", async () => {
    const runtime = updateRuntime({
      check: async () => {
        throw Object.assign(new Error("no endpoints"), {
          code: "UPDATER_NOT_CONFIGURED",
        });
      },
    });
    render(<UpdatesCard runtime={runtime} />);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(
      await screen.findByText(
        "This build does not configure a signed update channel.",
      ),
    ).toBeTruthy();
  });

  /* Notifications and recovery */
  scenario("notifications: a crashed runtime announces itself and can restart", () => {
    const onRestart = vi.fn();
    render(
      <RuntimeNotice
        runtime={crashedStatus}
        error={null}
        busy={false}
        onRestart={onRestart}
        onDismissError={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /restart/i }));
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  scenario("notifications: a runtime error can be dismissed", () => {
    const error: BridgeError = {
      code: "RPC_ERROR",
      message: "Something failed",
      retryable: true,
    };
    const onDismissError = vi.fn();
    render(
      <RuntimeNotice
        runtime={readyStatus}
        error={error}
        busy={false}
        onRestart={vi.fn()}
        onDismissError={onDismissError}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  scenario("recovery: a healthy runtime shows no notice", () => {
    const { container } = render(
      <RuntimeNotice
        runtime={readyStatus}
        error={null}
        busy={false}
        onRestart={vi.fn()}
        onDismissError={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  scenario("recovery: restart is disabled while a restart is in flight", () => {
    render(
      <RuntimeNotice
        runtime={crashedStatus}
        error={null}
        busy
        onRestart={vi.fn()}
        onDismissError={vi.fn()}
      />,
    );
    expect(
      (screen.getByRole("button", { name: /restart/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("registers at least 20 named scenarios", () => {
    expect(scenarioNames.length).toBeGreaterThanOrEqual(20);
    expect(new Set(scenarioNames).size).toBe(scenarioNames.length);
  });
});
