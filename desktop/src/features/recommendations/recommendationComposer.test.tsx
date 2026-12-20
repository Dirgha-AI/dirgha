import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Project, Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { Composer } from "../execution/Composer";
import type { Recommendation } from "./types";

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

const cards: Recommendation[] = [
  {
    id: "turn-1:add-tests",
    kind: "add-tests",
    title: "Add tests",
    prompt: "Add focused tests that cover the changes you just made.",
  },
  {
    id: "turn-1:open-file",
    kind: "open-file",
    title: "Open changed file",
    prompt: "Open `src/a.ts` and walk me through the change there.",
    path: "src/a.ts",
  },
];

function renderComposer({
  recommendations = cards,
  busy = false,
  onAcceptRecommendation = vi.fn(),
  onDismissRecommendation = vi.fn(),
}: {
  recommendations?: Recommendation[];
  busy?: boolean;
  onAcceptRecommendation?: (recommendation: Recommendation) => void;
  onDismissRecommendation?: (recommendation: Recommendation) => void;
} = {}) {
  const onSend = vi.fn(async () => null);
  render(
    <Composer
      editable
      canExecute
      busy={busy}
      conversationStarted
      executingTurn={null}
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
      onSend={onSend}
      onQueue={vi.fn(async () => true)}
      onInterrupt={vi.fn()}
      launchIntent={null}
      onLaunchIntentConsumed={vi.fn()}
      recommendations={recommendations}
      onAcceptRecommendation={onAcceptRecommendation}
      onDismissRecommendation={onDismissRecommendation}
    />,
  );
  return { onSend, onAcceptRecommendation, onDismissRecommendation };
}

beforeAll(() => {
  initI18n();
  __setLocaleForTests("en");
});

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
});

// The composer mounts every catalog hook, so a loaded CI host needs room.
const COMPOSER_TIMEOUT = 30_000;

describe("follow-up cards in the composer", () => {
  it("inserts an accepted prompt into the draft and never sends it", () => {
    const { onSend, onAcceptRecommendation } = renderComposer();
    const prompt = screen.getByLabelText("Task instruction");

    fireEvent.click(
      screen.getByRole("button", { name: "Use suggestion: Add tests" }),
    );

    expect((prompt as HTMLTextAreaElement).value).toBe(cards[0].prompt);
    expect(onSend).not.toHaveBeenCalled();
    expect(onAcceptRecommendation).toHaveBeenCalledWith(cards[0]);
    // Focus follows the accepted prompt, so typing can continue at once.
    expect(document.activeElement).toBe(prompt);
  }, COMPOSER_TIMEOUT);

  it("appends beside a draft the reader already typed", () => {
    renderComposer();
    const prompt = screen.getByLabelText("Task instruction") as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "Keep the API " } });
    prompt.focus();
    prompt.setSelectionRange(prompt.value.length, prompt.value.length);

    fireEvent.click(
      screen.getByRole("button", { name: "Use suggestion: Add tests" }),
    );
    expect(prompt.value).toBe(`Keep the API ${cards[0].prompt}`);
  }, COMPOSER_TIMEOUT);

  it("dismisses a card without touching the draft", () => {
    const { onDismissRecommendation, onAcceptRecommendation } = renderComposer();
    const prompt = screen.getByLabelText("Task instruction") as HTMLTextAreaElement;

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss suggestion: Add tests" }),
    );
    expect(onDismissRecommendation).toHaveBeenCalledWith(cards[0]);
    expect(onAcceptRecommendation).not.toHaveBeenCalled();
    expect(prompt.value).toBe("");
  }, COMPOSER_TIMEOUT);

  it("keeps the composer usable with cards on screen", () => {
    renderComposer({ busy: false });
    const prompt = screen.getByLabelText("Task instruction") as HTMLTextAreaElement;
    prompt.focus();
    fireEvent.change(prompt, { target: { value: "Reply while cards show" } });
    expect(document.activeElement).toBe(prompt);
    expect(prompt.value).toBe("Reply while cards show");
  }, COMPOSER_TIMEOUT);

  it("shows no cards while the agent streams", () => {
    renderComposer({ busy: true });
    expect(
      screen.queryByRole("group", { name: "Suggested next steps" }),
    ).toBeNull();
    expect(screen.getByLabelText("Task instruction")).toBeTruthy();
  }, COMPOSER_TIMEOUT);
});
