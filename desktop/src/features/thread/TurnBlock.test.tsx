import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import type { TurnPlanState } from "../../app/workspaceState";
import type {
  Approval,
  ApprovalDecision,
  GoalOutcome,
  Item,
  Turn,
} from "../../generated/app-server";
import type { StepGovernance } from "../governance/verdict";
import { buildConversationTurns } from "./conversationModel";
import type { TranscriptMode } from "./transcriptMode";
import { TurnBlock } from "./TurnBlock";

initI18n();

/** The stylesheet's declarations for one selector. Comments are stripped first
 *  so a `word:` inside prose cannot be mistaken for a declaration. */
function ruleBody(selector: string): Map<string, string> {
  let file = "";
  for (const candidate of [
    "src/features/thread/ThreadConversation.module.css",
    "desktop/src/features/thread/ThreadConversation.module.css",
  ]) {
    const full = resolve(process.cwd(), candidate);
    if (existsSync(full)) {
      file = full;
      break;
    }
  }
  if (!file) throw new Error("ThreadConversation.module.css not found");
  const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  const declarations = new Map<string, string>();
  for (const [, property, value] of body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
    declarations.set(property.trim(), value.replace(/\s+/g, " ").trim());
  }
  return declarations;
}

const turn: Turn = {
  id: "turn-1",
  threadId: "thread-1",
  ordinal: 1,
  prompt: "Inspect and repair",
  status: "completed",
  stopReason: "completed",
  errorCode: null,
  errorMessage: null,
  startedAt: "2026-07-23T01:00:00Z",
  completedAt: "2026-07-23T01:00:10Z",
};

function item(
  id: string,
  ordinal: number,
  kind: Item["kind"],
  summary: string,
  payload: Item["payload"],
): Item {
  return {
    id,
    threadId: turn.threadId,
    turnId: turn.id,
    ordinal,
    kind,
    status: "completed",
    summary,
    payload,
    createdAt: "2026-07-23T01:00:01Z",
    updatedAt: "2026-07-23T01:00:02Z",
  };
}

interface TurnView {
  transcriptMode?: TranscriptMode;
  status?: Turn["status"];
  errorMessage?: string;
  errorCode?: string;
  stopReason?: string;
  selectedItemId?: string | null;
  following?: boolean;
  goalOutcome?: GoalOutcome | null;
  plan?: TurnPlanState | null;
  planGovernance?: StepGovernance | null;
  permissionMode?: Turn["executionPermissionMode"];
  approvalsByItem?: Map<string, Approval>;
  onRespondToApproval?: (approvalId: string, decision: ApprovalDecision) => void;
  onSelectItem?: (itemId: string) => void;
  onOpenInspector?: (tab?: string) => void;
  onConfigureModel?: () => void;
}

function turnBlock(items: Item[], view: TurnView = {}) {
  const [group] = buildConversationTurns(
    [
      {
        ...turn,
        status: view.status ?? turn.status,
        errorMessage: view.errorMessage ?? turn.errorMessage,
        errorCode: view.errorCode ?? turn.errorCode,
        stopReason: view.stopReason ?? turn.stopReason,
        executionPermissionMode: view.permissionMode ?? turn.executionPermissionMode,
      },
    ],
    items,
  );
  return (
    <TurnBlock
      group={group}
      approvalsByItem={view.approvalsByItem ?? new Map()}
      selectedItemId={view.selectedItemId ?? null}
      transcriptMode={view.transcriptMode ?? "normal"}
      following={view.following ?? true}
      goalOutcome={view.goalOutcome ?? null}
      busy={false}
      onSelectItem={view.onSelectItem ?? vi.fn()}
      onOpenInspector={view.onOpenInspector ?? vi.fn()}
      onRespondToApproval={view.onRespondToApproval ?? vi.fn()}
      onRetryTurn={vi.fn()}
      onCancelQueuedTurn={vi.fn()}
      onConfigureModel={view.onConfigureModel}
      plan={view.plan ?? null}
      planGovernance={view.planGovernance ?? null}
    />
  );
}

function renderTurn(items: Item[], view: TurnView = {}) {
  const result = render(turnBlock(items, view));
  return {
    ...result,
    update: (next: Item[], nextView: TurnView = view) =>
      result.rerender(turnBlock(next, nextView)),
  };
}

describe("TurnBlock", () => {
  afterEach(cleanup);

  it("renders commentary, tools, and the final answer in ordinal order", async () => {
    const items = [
      item("user", 1, "user_message", turn.prompt, { text: turn.prompt }),
      item("commentary", 2, "assistant_message", "Progress note", {
        text: "Progress note",
        phase: "commentary",
      }),
      item("read", 3, "command_execution", "Read configuration", {
        activity: {
          kind: "read",
          label: "Read",
          subject: "deepcode.toml",
        },
      }),
      item("final", 4, "assistant_message", "Repair complete", {
        text: "Repair complete",
        phase: "final_answer",
      }),
      item("completion", 5, "completion", "Turn complete", {
        stopReason: "completed",
      }),
    ];
    renderTurn(items);

    const commentary = await screen.findByText(
      "Progress note",
      {},
      { timeout: 15000 },
    );
    const activity = screen.getByText("deepcode.toml");
    const finalAnswer = screen.getByText("Repair complete");
    expect(
      commentary.compareDocumentPosition(activity) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      activity.compareDocumentPosition(finalAnswer) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows unsaved updates as a warning, not as a failed step", () => {
    const notice = "Some updates in this turn could not be saved.";
    const { container } = renderTurn([
      item("user", 1, "user_message", turn.prompt, { text: turn.prompt }),
      item("final", 2, "assistant_message", "Repair complete", {
        text: "Repair complete",
        phase: "final_answer",
      }),
      item("notice", 3, "error", notice, {
        code: "UPDATES_NOT_SAVED",
        message: notice,
        severity: "warning",
      }),
      item("completion", 4, "completion", "Turn complete", {
        stopReason: "completed",
      }),
    ]);

    const row = container.querySelector('[data-warning="true"]');
    expect(row?.textContent).toContain(notice);
    expect(row?.textContent).toContain("Warning");
    expect(screen.queryByText("Execution error")).toBeNull();
    expect(row?.textContent).not.toMatch(/completed|failed/);
  });

  const run = (id: string, ordinal: number, command: string) =>
    item(id, ordinal, "command_execution", command, {
      activity: { kind: "run", label: "Run", subject: command },
      resultPreview: `${command} output`,
    });

  it("folds a run of steps into one line and renders them only when opened", async () => {
    renderTurn([
      item("user", 1, "user_message", turn.prompt, { text: turn.prompt }),
      run("lint", 2, "npm run lint"),
      { ...run("test", 3, "npm test"), status: "failed" },
      item("edit", 4, "file_change", "Edited parse.py", {}),
      item("final", 5, "assistant_message", "Done", { text: "Done", phase: "final_answer" }),
    ]);

    const group = screen.getByText("Steps").closest("details")!;
    expect(group.open).toBe(false);
    expect(group.textContent).toContain("1s");
    expect(group.textContent).toContain("Commands 2");
    expect(group.textContent).toContain("Edits 1");
    expect(group.textContent).toContain("Failed 1");
    expect(screen.queryByText("npm run lint")).toBeNull();

    fireEvent.click(group.querySelector("summary")!);
    expect(group.open).toBe(true);
    expect(await screen.findByText("npm run lint")).toBeTruthy();
    expect(screen.getByText("Edited parse.py")).toBeTruthy();
    expect(await screen.findByText("Done")).toBeTruthy();
  });

  const note = (id: string, ordinal: number, text: string) =>
    item(id, ordinal, "assistant_message", text, { text, phase: "commentary" });

  it("keeps the run at work open while the Turn is live, and folds it once the agent moves on", () => {
    const steps = [run("lint", 1, "npm run lint"), run("test", 2, "npm test")];
    const { update } = renderTurn(
      [steps[0], { ...steps[1], status: "in_progress" }],
      { status: "running" },
    );
    expect(screen.getByText("Now: npm test").closest("details")?.open).toBe(true);
    expect(screen.getByText("npm run lint")).toBeTruthy();

    // Between steps it is still at work.
    update(steps);
    expect(screen.getByText("Working").closest("details")?.open).toBe(true);

    update([...steps, note("note", 3, "Lint and tests pass")]);
    expect(screen.getByText("Steps").closest("details")?.open).toBe(false);
  });

  it("names a live run's thinking in the user's words", () => {
    renderTurn(
      [
        run("lint", 1, "npm run lint"),
        run("test", 2, "npm test"),
        { ...item("think", 3, "reasoning_summary", "Thinking", {}), status: "in_progress" },
      ],
      { status: "running" },
    );
    expect(screen.getByText("Now: Thinking")).toBeTruthy();
  });

  it("keeps the user's own open or close over the default", () => {
    const steps = [run("lint", 1, "npm run lint"), run("test", 2, "npm test")];
    const { update } = renderTurn(steps, { status: "running" });
    const group = screen.getByText("Working").closest("details")!;

    fireEvent.click(group.querySelector("summary")!);
    update([...steps, run("build", 3, "npm run build")]);
    expect(group.open).toBe(false);

    fireEvent.click(group.querySelector("summary")!);
    update([...steps, run("build", 3, "npm run build"), note("note", 4, "Built")]);
    expect(group.open).toBe(true);
    expect(screen.getByText("npm run build")).toBeTruthy();
  });

  it("shows a live run's latest steps, and every step on request", () => {
    const steps = Array.from({ length: 25 }, (_, index) =>
      run(`step-${index}`, index + 1, `command ${index}`),
    );
    renderTurn(steps, { status: "running" });
    expect(screen.queryByText("command 4")).toBeNull();
    expect(screen.getByText("command 5")).toBeTruthy();
    expect(screen.getByText("command 24")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show all 25 steps" }));
    expect(screen.getByText("command 0")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
  });

  it("holds a finished run open for a reader away from the end, until they return", () => {
    const steps = [run("lint", 1, "npm run lint"), run("test", 2, "npm test")];
    const done = [...steps, note("note", 3, "Lint and tests pass")];
    const { update } = renderTurn(steps, { status: "running", following: false });

    update(done, { status: "running", following: false });
    expect(screen.getByText("Steps").closest("details")?.open).toBe(true);
    expect(screen.getByText("npm test")).toBeTruthy();

    update(done, { status: "running", following: true });
    expect(screen.getByText("Steps").closest("details")?.open).toBe(false);
  });

  it("keeps the shown steps in place while the reader is away from the end", () => {
    const steps = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        run(`step-${index}`, index + 1, `command ${index}`),
      );
    const { update } = renderTurn(steps(25), { status: "running" });
    update(steps(25), { status: "running", following: false });

    update(steps(27), { status: "running", following: false });
    expect(screen.getByText("command 5")).toBeTruthy();
    expect(screen.getByText("command 26")).toBeTruthy();

    // A run nobody watches does not keep every step it adds.
    update(steps(60), { status: "running", following: false });
    expect(screen.queryByText("command 19")).toBeNull();
    expect(screen.getByText("command 20")).toBeTruthy();

    // Back at the end, the latest steps show again.
    update(steps(60), { status: "running", following: true });
    expect(screen.queryByText("command 39")).toBeNull();
    expect(screen.getByText("command 40")).toBeTruthy();
  });

  it("does not open a group because one of its steps is selected", () => {
    renderTurn([run("lint", 1, "npm run lint"), run("test", 2, "npm test")], {
      selectedItemId: "test",
    });
    expect(screen.getByText("Steps").closest("details")?.open).toBe(false);
  });

  it("starts every group in a newly chosen transcript mode's state", () => {
    const steps = [run("lint", 1, "npm run lint"), run("test", 2, "npm test")];
    const { update } = renderTurn(steps);
    expect(screen.getByText("Steps").closest("details")?.open).toBe(false);

    update(steps, { transcriptMode: "verbose" });
    expect(screen.getByText("Steps").closest("details")?.open).toBe(true);
  });

  it("opens every group in the verbose transcript", () => {
    renderTurn([run("lint", 1, "npm run lint"), run("test", 2, "npm test")], {
      transcriptMode: "verbose",
    });

    expect(screen.getByText("npm test").closest("details[open]")).not.toBeNull();
  });

  it("keeps a group's changes, not its steps, in the summary transcript", () => {
    renderTurn(
      [
        run("lint", 1, "npm run lint"),
        item("edit", 2, "file_change", "Edited parse.py", {}),
        run("test", 3, "npm test"),
      ],
      { transcriptMode: "summary" },
    );

    expect(screen.getByText("Edited parse.py")).toBeTruthy();
    expect(screen.queryByText("npm run lint")).toBeNull();
    expect(screen.queryByText("Commands 2")).toBeNull();
  });

  const blocked: GoalOutcome = {
    status: "blocked",
    reason: "The API key is missing.",
    source: "runtime",
    decidedByTurnId: turn.id,
    decidedAt: "2026-07-23T01:10:00Z",
    evidenceRefs: [
      {
        itemId: "test",
        turnId: turn.id,
        kind: "command_execution",
        status: "failed",
        summary: "npm test failed: missing key",
      },
    ],
  };

  it("ends the deciding Turn with the Goal's outcome and its related activity", async () => {
    const onSelectItem = vi.fn();
    const onOpenInspector = vi.fn();
    renderTurn([run("test", 1, "npm test")], {
      onSelectItem,
      onOpenInspector,
      goalOutcome: blocked,
    });

    const card = screen.getByRole("region", { name: "Goal blocked" });
    expect(card.textContent).toContain("Decided by Dirgha");
    await waitFor(() =>
      expect(card.textContent).toContain("The API key is missing."),
    );
    // It closes the Turn, after its actions.
    const actions = screen.getByRole("button", { name: /Review changes/ });
    expect(actions.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /npm test failed/ }));
    expect(onSelectItem).toHaveBeenCalledWith("test");
    expect(onOpenInspector).toHaveBeenCalledWith("details");
  });

  it("shows a completed Goal's outcome on its deciding Turn with complete status", async () => {
    const complete: GoalOutcome = {
      status: "complete",
      reason: "Focused tests pass.",
      source: "agent",
      decidedByTurnId: turn.id,
      decidedAt: "2026-07-23T01:10:00Z",
      evidenceRefs: [],
    };
    renderTurn([run("test", 1, "npm test")], { goalOutcome: complete });

    const card = screen.getByRole("region", { name: "Goal complete" });
    expect(card.dataset.status).toBe("complete");
    await waitFor(() =>
      expect(card.textContent).toContain("Focused tests pass."),
    );
  });

  it("does not repeat a failed Turn's error as the outcome's reason", () => {
    // The stored reason is the error trimmed and bounded, so not always equal.
    renderTurn([run("test", 1, "npm test")], {
      status: "failed",
      errorMessage: "The API key is missing.\n",
      goalOutcome: blocked,
    });

    expect(screen.getAllByText("The API key is missing.")).toHaveLength(1);
    expect(screen.getByRole("region", { name: "Goal blocked" })).toBeTruthy();
  });

  it("says why the agent stopped instead of its raw stop reason", () => {
    renderTurn([], {
      status: "failed",
      errorCode: "AGENT_TURN_FAILED",
      stopReason: "empty_final_response",
      errorMessage: "agent stopped with reason: empty_final_response",
    });

    expect(screen.getByText("The model returned an empty answer.")).toBeTruthy();
    expect(screen.queryByText(/agent stopped with reason/)).toBeNull();
  });

  it("says the agent stopped because it was making no progress", () => {
    renderTurn([], {
      status: "failed",
      errorCode: "AGENT_TURN_FAILED",
      stopReason: "no_progress",
      errorMessage: "service wording",
    });

    expect(
      screen.getByText(
        "The agent stopped: its recent tool calls kept bringing nothing new.",
      ),
    ).toBeTruthy();
  });

  it("names Dirgha's own tool by what it does, once", () => {
    renderTurn([
      item("goal", 1, "tool_call", "get_goal", {
        name: "get_goal",
        activity: { kind: "other", label: "Get Goal", subject: "" },
      }),
    ]);

    expect(screen.getAllByText("Check Goal")).toHaveLength(1);
    expect(screen.queryByText("get_goal")).toBeNull();
  });

  it("waits for the deciding Turn to finish before showing the outcome", () => {
    renderTurn([run("test", 1, "npm test")], { status: "running", goalOutcome: blocked });
    expect(screen.queryByRole("region", { name: "Goal blocked" })).toBeNull();
  });

  const instruction = "Continue working toward the active Thread Goal.";

  function goalNote(label: string) {
    return screen.getByText(label).closest("details");
  }

  it("shows an automatic Goal continuation as a note, not as the user's message", async () => {
    const steer = "Also keep the public API unchanged.";
    renderTurn([
      item("goal", 1, "user_message", instruction, {
        text: instruction,
        source: "goal_continuation",
        client: "internal",
      }),
      item("steer", 2, "user_message", steer, {
        text: steer,
        source: "steer",
        client: "web",
      }),
    ]);

    const note = goalNote("Goal continued automatically");
    expect(note?.closest("article")?.dataset.goalPrompt).toBe("automatic");
    expect(note?.open).toBe(false);
    await waitFor(() => expect(note?.textContent).toContain(instruction));
    // What the user typed stays a message of their own.
    const message = screen.getByText(steer).closest("article");
    expect(message).not.toBeNull();
    expect(message?.dataset.goalPrompt).toBeUndefined();
    expect(screen.getByText(steer).closest("details")).toBeNull();
  });

  it("does not call a Goal Turn the user started automatic", async () => {
    renderTurn([
      item("goal", 1, "user_message", instruction, {
        text: instruction,
        source: "goal_continuation",
        client: "desktop",
      }),
    ]);

    await waitFor(() =>
      expect(goalNote("Working toward the Goal")?.textContent).toContain(
        instruction,
      ),
    );
    expect(screen.queryByText("Goal continued automatically")).toBeNull();
  });

  it("keeps a retried Goal instruction a note, and a retried prompt a message", async () => {
    const prompt = "Fix the parser";
    renderTurn([
      item("goal", 1, "user_message", instruction, {
        text: instruction,
        source: "retry",
        client: "internal",
        retryOf: { turnId: "turn-0", source: "goal_continuation", client: "internal" },
      }),
      item("prompt", 2, "user_message", prompt, {
        text: prompt,
        source: "retry",
        client: "internal",
        retryOf: { turnId: "turn-0", source: "start", client: "web" },
      }),
    ]);

    await waitFor(() =>
      expect(goalNote("Working toward the Goal")?.textContent).toContain(
        instruction,
      ),
    );
    const retried = screen.getByText(prompt).closest("article");
    expect(retried).not.toBeNull();
    expect(retried?.dataset.goalPrompt).toBeUndefined();
  });

  it("unfolds the Goal instruction in the verbose transcript", () => {
    renderTurn(
      [
        item("goal", 1, "user_message", instruction, {
          text: instruction,
          source: "goal_continuation",
          client: "internal",
        }),
      ],
      { transcriptMode: "verbose" },
    );
    expect(goalNote("Goal continued automatically")?.open).toBe(true);
  });

  it("shows the gate's verdict and receipt on every tool step", () => {
    renderTurn(
      [
        item("allow", 1, "command_execution", "npm test", {
          activity: { kind: "run", label: "Run", subject: "npm test" },
          verdict: "ALLOW",
          gate: { requiresApproval: false },
          receipt: {
            hash: "a".repeat(64),
            signature: "c2ln",
            signerFingerprint: "SHA256:signer",
          },
        }),
        item("clamped", 2, "tool_call", "Read 5 rows", {
          activity: { kind: "read", label: "Read", subject: "rows.db" },
          verdict: "CLAMPED",
          bound: { limit: 5, unit: "rows", consumed: 2, remainder: 3 },
        }),
        item("forbidden", 3, "tool_call", "Write outside the workspace", {
          activity: { kind: "edit", label: "Edit", subject: "/etc/hosts" },
          verdict: "FORBIDDEN",
          reason: "outside the workspace",
        }),
        item("unknown", 4, "file_change", "Widen the scope", {
          activity: { kind: "edit", label: "Edit", subject: "scope.json" },
          verdict: "UNMEASURABLE",
        }),
      ],
      { transcriptMode: "verbose" },
    );

    expect(screen.getByText("ALLOW").closest("[data-verdict]")?.getAttribute("data-verdict")).toBe(
      "allow",
    );
    expect((document.querySelector('[data-verdict="clamped"]') as HTMLElement).textContent).toContain(
      "CLAMPED",
    );
    expect(
      (document.querySelector('[data-verdict="forbidden"]') as HTMLElement).dataset.receipt,
    ).toBe("missing");
    expect(
      document.querySelector('[data-verdict="unmeasurable"]'),
    ).not.toBeNull();
    // A signed receipt shows its short hash; the rest say so.
    expect(screen.getByText("signed").closest("[data-state]")?.getAttribute("data-state")).toBe(
      "signed",
    );
    expect(screen.getAllByText("no receipt")).toHaveLength(3);
  });

  it("paints an ESCALATE as a refusal and keeps its own word", () => {
    renderTurn(
      [
        item("escalate", 1, "tool_call", "Call an unknown MCP tool", {
          activity: { kind: "run", label: "Run", subject: "unknown.mcp" },
          verdict: "ESCALATE",
          reason: "unknown MCP tool",
          approvalStatus: "pending",
        }),
      ],
      { transcriptMode: "verbose" },
    );

    const row = screen.getByText("ESCALATE").closest("[data-verdict]") as HTMLElement;
    // The word the gate used stays; the rail is the refusal colour.
    expect(row.dataset.verdict).toBe("forbidden");
    expect(row.textContent).not.toContain("not recorded");
  });

  it("renders a refused tool call as a refusal, carrying the gate's reason", () => {
    renderTurn(
      [
        {
          ...item("refused", 1, "tool_call", "Write outside the workspace", {
            activity: { kind: "edit", label: "Edit", subject: "/etc/hosts" },
            verdict: "FORBIDDEN",
            reason: "outside the workspace",
            resultPreview: "the gate stopped this call before it ran",
          }),
          status: "failed",
        },
      ],
      { transcriptMode: "verbose" },
    );

    const row = document.querySelector('[data-verdict="forbidden"]') as HTMLElement;
    expect(row).not.toBeNull();
    // Its own state, in the row's attributes and in words.
    expect(row.dataset.refused).toBe("true");
    expect(
      [...row.querySelectorAll("span")].some(
        (span) => span.textContent === "Refused",
      ),
    ).toBe(true);
    expect(
      screen.getByText(/Refused by policy: outside the workspace/),
    ).toBeTruthy();
    // Not a generic error, and not the generic failure word either.
    expect(row.textContent).not.toContain("Execution error");
    expect(row.textContent).not.toMatch(/\bfailed\b/i);
  });

  it("leaves an escalation awaiting a human as an escalation, not a refusal", () => {
    renderTurn(
      [
        item("escalate", 1, "tool_call", "Call an unknown MCP tool", {
          activity: { kind: "run", label: "Run", subject: "unknown.mcp" },
          verdict: "ESCALATE",
          reason: "unknown MCP tool",
          approvalStatus: "pending",
          resultPreview: "waiting on a human",
        }),
      ],
      { transcriptMode: "verbose" },
    );

    expect(document.querySelector("[data-refused]")).toBeNull();
    expect(screen.queryByText(/Refused by policy/)).toBeNull();
  });

  it("names refusals on a folded run before its steps are opened", () => {
    renderTurn([
      item("refused", 1, "tool_call", "Write outside the workspace", {
        activity: { kind: "edit", label: "Edit", subject: "/etc/hosts" },
        verdict: "FORBIDDEN",
        reason: "outside the workspace",
      }),
      run("test", 2, "npm test"),
    ]);

    // The run is folded, so the refused step itself is not in the DOM yet…
    expect(screen.queryByText("Write outside the workspace")).toBeNull();
    expect(document.querySelector("[data-refused]")).toBeNull();
    // …but its refusal is already named on the group's own line.
    expect(screen.getByText("Refused 1")).toBeTruthy();

    fireEvent.click(screen.getByText("Steps").closest("details")!.querySelector("summary")!);
    expect(document.querySelector('[data-refused="true"]')).not.toBeNull();
  });

  it("gives every verdict chip an icon beside its word, never colour alone", () => {
    renderTurn(
      [
        item("allow", 1, "command_execution", "npm test", {
          activity: { kind: "run", label: "Run", subject: "npm test" },
          verdict: "ALLOW",
        }),
        item("clamped", 2, "tool_call", "Read rows", {
          activity: { kind: "read", label: "Read", subject: "rows.db" },
          verdict: "CLAMPED",
        }),
        item("forbidden", 3, "tool_call", "Write secret", {
          activity: { kind: "edit", label: "Edit", subject: "secret.txt" },
          verdict: "FORBIDDEN",
        }),
        item("unknown", 4, "file_change", "Widen scope", {
          activity: { kind: "edit", label: "Edit", subject: "scope.json" },
          verdict: "UNMEASURABLE",
        }),
      ],
      { transcriptMode: "verbose" },
    );

    for (const label of ["ALLOW", "CLAMPED", "FORBIDDEN", "UNMEASURABLE"]) {
      const chip = screen.getByText(label);
      expect(chip.querySelector("svg")).not.toBeNull();
    }
  });

  it("shows verified and recorded receipts in their own words", () => {
    renderTurn(
      [
        item("verified", 1, "command_execution", "npm test", {
          activity: { kind: "run", label: "Run", subject: "npm test" },
          verdict: "ALLOW",
          receipt: {
            hash: "ab".repeat(32),
            signature: "c2ln",
            verification: { valid: true },
          },
        }),
        item("recorded", 2, "command_execution", "npm run build", {
          activity: { kind: "run", label: "Run", subject: "npm run build" },
          verdict: "ALLOW",
          receipt: { digest: "sha256:feed" },
        }),
      ],
      { transcriptMode: "verbose" },
    );

    expect(document.querySelector('[data-receipt="verified"]')).not.toBeNull();
    expect(document.querySelector('[data-receipt="recorded"]')).not.toBeNull();
    expect(
      screen.getByText("verified").closest("[data-state]")?.getAttribute("data-state"),
    ).toBe("verified");
    expect(
      screen.getByText("recorded").closest("[data-state]")?.getAttribute("data-state"),
    ).toBe("recorded");
  });

  it("does not paint verdicts for steps inside a folded run", () => {
    renderTurn(
      Array.from({ length: 6 }, (_, index) =>
        item(`step-${index}`, index + 1, "command_execution", `command ${index}`, {
          activity: { kind: "run", label: "Run", subject: `command ${index}` },
          verdict: "ALLOW",
        }),
      ),
    );

    // The run is one folded row, so none of its steps' chips are in the DOM.
    expect(document.querySelector("[data-verdict]")).toBeNull();
    expect(screen.queryByText("ALLOW")).toBeNull();
  });

  it("says a gated step recorded no verdict instead of treating silence as an allow", () => {
    renderTurn([
      item("bare", 1, "command_execution", "make", {
        activity: { kind: "run", label: "Run", subject: "make" },
      }),
    ]);

    const row = document.querySelector('[data-verdict="unrecorded"]') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.dataset.receipt).toBe("missing");
    expect(row.textContent).toContain("no receipt");
    // Silence is named in words, never left to colour alone.
    expect(screen.getByText("not recorded")).toBeTruthy();
    expect(row.textContent).not.toContain("ALLOW");
  });

  it("rails an unrecorded verdict in its own muted style, not the ALLOW green", () => {
    // The rail is painted by the stylesheet, so the distinction has to be read
    // from the rule itself: an unrecorded step must not share ALLOW's colour
    // and must not rely on colour alone to stay apart from ALLOW.
    const rail = (verdict: string) =>
      ruleBody(`.runStep[data-verdict="${verdict}"]`);

    const allow = rail("allow");
    const unrecorded = rail("unrecorded");

    expect(unrecorded.get("border-left-color")).toBeTruthy();
    expect(unrecorded.get("border-left-color")).not.toBe(
      allow.get("border-left-color"),
    );
    expect(unrecorded.get("border-left-style")).toBe("dotted");
    expect(allow.get("border-left-style")).toBeUndefined();
  });

  it("renders the Turn's plan as an editable draft carrying the gate verdict", () => {
    const plan: TurnPlanState = {
      turnId: turn.id,
      explanation: "Verify each layer.",
      updatedAt: "2026-07-23T01:00:00Z",
      steps: [
        { step: "Inspect the repository", status: "completed" },
        { step: "Run the regression suite", status: "pending" },
      ],
    };
    const planGovernance: StepGovernance = {
      verdict: {
        label: "CLAMPED",
        tone: "clamped",
        source: "CLAMPED",
        reason: null,
        bound: { limit: 5, unit: "rows", consumed: 2, remainder: 3 },
        approval: null,
      },
      receipt: {
        state: "recorded",
        ref: "sha256:feed",
        signer: null,
        method: null,
      },
    };
    renderTurn([], { plan, planGovernance });

    // The plan is a draft the reader can change, labelled as not sent…
    const first = screen.getByLabelText("Step 1 text") as HTMLInputElement;
    expect(first.value).toBe("Inspect the repository");
    expect(screen.getByText("Draft — not sent")).toBeTruthy();
    fireEvent.change(first, { target: { value: "Inspect everything" } });
    expect(first.value).toBe("Inspect everything");
    // …and the gate's decision for the plan as a whole rides above the steps.
    expect(screen.getByText("CLAMPED")).toBeTruthy();
    expect(
      screen
        .getByText("recorded")
        .closest("[data-state]")
        ?.getAttribute("data-state"),
    ).toBe("recorded");
  });

  it("holds a write approval behind the plan review in plan mode", () => {
    const approvalItem = item("approval-item", 1, "approval_request", "Run the command", {});
    const approval: Approval = {
      id: "apr-1",
      threadId: turn.threadId,
      turnId: turn.id,
      itemId: approvalItem.id,
      category: "command",
      status: "pending",
      request: { toolName: "shell" },
      decision: null,
      requestedAt: "2026-07-23T01:00:03Z",
      resolvedAt: null,
    };
    const onRespondToApproval = vi.fn(
      (_approvalId: string, _decision: ApprovalDecision) => undefined,
    );
    const plan: TurnPlanState = {
      turnId: turn.id,
      explanation: null,
      updatedAt: "2026-07-23T01:00:00Z",
      steps: [{ step: "Run the command", status: "pending" }],
    };
    renderTurn([approvalItem], {
      permissionMode: "plan",
      plan,
      approvalsByItem: new Map([[approvalItem.id, approval]]),
      onRespondToApproval,
    });

    expect(screen.getByRole("region", { name: "Plan review" })).toBeTruthy();
    const allow = screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
    fireEvent.click(allow);
    expect(onRespondToApproval).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onRespondToApproval).toHaveBeenCalledWith("apr-1", "denied");
  });

  it("leaves a read-only approval open in plan mode", () => {
    const approvalItem = item("approval-item", 1, "approval_request", "Read the file", {});
    const approval: Approval = {
      id: "apr-2",
      threadId: turn.threadId,
      turnId: turn.id,
      itemId: approvalItem.id,
      category: "external_tool",
      status: "pending",
      request: { toolName: "read_file" },
      decision: null,
      requestedAt: "2026-07-23T01:00:03Z",
      resolvedAt: null,
    };
    const plan: TurnPlanState = {
      turnId: turn.id,
      explanation: null,
      updatedAt: "2026-07-23T01:00:00Z",
      steps: [{ step: "Read the file", status: "pending" }],
    };
    renderTurn([approvalItem], {
      permissionMode: "plan",
      plan,
      approvalsByItem: new Map([[approvalItem.id, approval]]),
    });

    const allow = screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(false);
  });

  it("offers Configure model action when a turn fails from a missing API key", () => {
    const onConfigureModel = vi.fn();
    renderTurn(
      [item("user", 1, "user_message", turn.prompt, { text: turn.prompt })],
      {
        status: "failed",
        errorCode: "MISSING_API_KEY",
        errorMessage: "No API key configured for provider openai.",
        onConfigureModel,
      },
    );

    const configureButton = screen.getByRole("button", { name: "Configure model" });
    fireEvent.click(configureButton);
    expect(onConfigureModel).toHaveBeenCalledTimes(1);
  });

  it("does not show Configure model action for non-credential failures", () => {
    renderTurn(
      [item("user", 1, "user_message", turn.prompt, { text: turn.prompt })],
      {
        status: "failed",
        errorCode: "COMMAND_FAILED",
        errorMessage: "Command exited with status 2.",
        onConfigureModel: vi.fn(),
      },
    );

    expect(screen.queryByRole("button", { name: "Configure model" })).toBeNull();
  });
});
