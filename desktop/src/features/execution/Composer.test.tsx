import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Project, Thread, Turn } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { Composer } from "./Composer";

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

function renderComposer(executing: Turn | null) {
  return render(
    <Composer
      editable
      canExecute
      busy={false}
      conversationStarted={false}
      executingTurn={executing}
      queuedTurns={[]}
      runtime={runtime}
      project={project}
      thread={thread}
      settings={null}
      goal={null}
      goalOutcome={null}
      goalTurns={[]}
      disabledReason={null}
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
      onCommand={vi.fn(async () => true)}
      onSend={vi.fn(async () => null)}
      onQueue={vi.fn(async () => true)}
      onInterrupt={vi.fn()}
      launchIntent={null}
      onLaunchIntentConsumed={vi.fn()}
    />,
  );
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
