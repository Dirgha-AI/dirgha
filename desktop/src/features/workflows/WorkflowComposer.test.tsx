import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Artifact, WorkflowRun } from "../../generated/app-server";
import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { WorkflowComposer } from "./WorkflowComposer";

initI18n();

const waiting: WorkflowRun = {
  id: "workflow-1",
  threadId: "thread-1",
  turnId: "turn-1",
  kind: "paper2code",
  status: "waiting",
  input: {},
  result: {},
  attempt: 2,
  retryOf: null,
  currentStage: "plan_review",
  progressCurrent: 1,
  progressTotal: 4,
  checkpoint: { interaction: { id: "interaction-1", request: {} } },
  createdAt: "2026-07-23T01:00:00Z",
  updatedAt: "2026-07-23T01:00:00Z",
  startedAt: "2026-07-23T01:00:00Z",
  completedAt: null,
  errorCode: null,
  errorMessage: null,
};

function waitingWithPlan(planPreview: string): WorkflowRun {
  return {
    ...waiting,
    checkpoint: {
      interaction: {
        id: "interaction-1",
        request: {
          title: "Review plan",
          description: "Check the plan before code generation.",
          data: { plan_preview: planPreview },
        },
      },
    },
  };
}

const completed: WorkflowRun = {
  ...waiting,
  status: "completed",
  currentStage: "verification",
  progressCurrent: 4,
  progressTotal: 4,
  checkpoint: {},
  completedAt: "2026-07-23T01:05:00Z",
};

const completedArtifacts: Artifact[] = [
  {
    id: "artifact-1",
    threadId: "thread-1",
    turnId: "turn-1",
    workflowRunId: "workflow-1",
    kind: "code",
    name: "generated-module",
    mediaType: "text/plain",
    storagePath: "artifacts/generated-module",
    byteSize: 2048,
    metadata: {},
    createdAt: "2026-07-23T01:04:00Z",
  },
  {
    id: "artifact-other",
    threadId: "thread-1",
    turnId: "turn-1",
    workflowRunId: "workflow-other",
    kind: "code",
    name: "unrelated-output",
    mediaType: "text/plain",
    storagePath: "artifacts/unrelated-output",
    byteSize: 512,
    metadata: {},
    createdAt: "2026-07-23T01:04:00Z",
  },
];

function composer(
  workflow: WorkflowRun | null,
  onRespond: (
    workflowRunId: string,
    interactionId: string,
    action: "approve" | "modify" | "cancel",
    feedback?: string,
  ) => Promise<void> = vi.fn(async () => undefined),
  busy = false,
  artifacts: Artifact[] = [],
  onOpenArtifact?: (artifactId: string) => void,
) {
  return (
    <WorkflowComposer
      enabled
      busy={busy}
      workflow={workflow}
      disabledReason={null}
      onPickFile={vi.fn(async () => null)}
      onStart={vi.fn(async () => undefined)}
      onRetry={vi.fn(async () => undefined)}
      onRespond={onRespond}
      onInterrupt={vi.fn()}
      artifacts={artifacts}
      onOpenArtifact={onOpenArtifact}
    />
  );
}

describe("WorkflowComposer", () => {
  afterEach(() => {
    cleanup();
    __setLocaleForTests("en");
  });

  it("shows the Paper2Code controls in the interface language", () => {
    __setLocaleForTests("zh-CN");
    const { unmount } = render(composer(null));
    expect(screen.getByRole("tablist", { name: "输入来源" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "文档" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "开始 Paper2Code" })).toBeTruthy();
    expect(
      screen.getByText("生成的代码必须通过发现的测试才算完成。"),
    ).toBeTruthy();
    unmount();

    render(composer(waiting));
    expect(screen.getByText("Paper2Code · 第 2 次尝试")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "审查实现计划" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "继续执行" })).toBeTruthy();
  });

  it("proceeds through the respond RPC and then shows the decided outcome", async () => {
    const onRespond = vi.fn(async () => undefined);
    render(composer(waitingWithPlan("steps:\n  - write the module"), onRespond));

    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));

    await waitFor(() =>
      expect(screen.getByText("Proceeded with this plan")).toBeTruthy(),
    );
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(
      "workflow-1",
      "interaction-1",
      "approve",
      undefined,
    );
    expect(screen.queryByRole("button", { name: "Proceed" })).toBeNull();
  });

  it("sends a comment as a modify response with trimmed feedback", async () => {
    const onRespond = vi.fn(async () => undefined);
    render(composer(waitingWithPlan("steps:\n  - write the module"), onRespond));

    const sendComment = screen.getByRole("button", { name: "Send comment" }) as HTMLButtonElement;
    expect(sendComment.disabled).toBe(true);
    const comment = screen.getByLabelText("Comment on this plan");
    fireEvent.change(comment, { target: { value: "   " } });
    expect(sendComment.disabled).toBe(true);

    fireEvent.change(comment, { target: { value: "  cover the edge cases  " } });
    expect(sendComment.disabled).toBe(false);
    fireEvent.click(sendComment);

    await waitFor(() =>
      expect(screen.getByText("Comment sent")).toBeTruthy(),
    );
    expect(onRespond).toHaveBeenCalledWith(
      "workflow-1",
      "interaction-1",
      "modify",
      "cover the edge cases",
    );
  });

  it("keeps the plan undecided after a failed respond and offers a retry", async () => {
    const onRespond = vi.fn(async () => undefined);
    onRespond.mockRejectedValueOnce(new Error("workflow/respond unavailable"));
    render(composer(waitingWithPlan("steps:\n  - write the module"), onRespond));

    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));

    expect(
      await screen.findByText(/Couldn't send that just now/),
    ).toBeTruthy();
    expect(screen.queryByText("Proceeded with this plan")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Proceed" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() =>
      expect(screen.getByText("Proceeded with this plan")).toBeTruthy(),
    );
    expect(onRespond).toHaveBeenCalledTimes(2);
  });

  it("renders the plan preview as plain text, never markup", () => {
    const view = render(
      composer(waitingWithPlan('<img src=x onerror="alert(1)">')),
    );

    expect(view.container.querySelector("img")).toBeNull();
    expect(
      screen.getByText((content) => content.includes("<img src=x")),
    ).toBeTruthy();
  });

  it("disables the plan actions while another operation is in flight", () => {
    render(composer(waitingWithPlan("steps"), vi.fn(async () => undefined), true));

    expect(
      (screen.getByRole("button", { name: "Proceed" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Cancel run" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("keeps the proceeded outcome after the workflow leaves waiting", async () => {
    const onRespond = vi.fn(async () => undefined);
    const view = render(composer(waitingWithPlan("steps"), onRespond));

    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
    await waitFor(() =>
      expect(screen.getByText("Proceeded with this plan")).toBeTruthy(),
    );

    view.rerender(
      composer(
        {
          ...waitingWithPlan("steps"),
          status: "running",
          currentStage: "generating",
          checkpoint: {},
        },
        onRespond,
      ),
    );

    expect(screen.getByText("Proceeded with this plan")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Proceed" })).toBeNull();
  });

  it("renders a walkthrough for a completed workflow with its linked artifacts", () => {
    const onOpenArtifact = vi.fn();
    const { unmount } = render(
      composer(completed, undefined, false, completedArtifacts, onOpenArtifact),
    );

    const walkthrough = screen.getByRole("region", { name: "Walkthrough" });
    expect(within(walkthrough).getByText(/Status: completed · attempt 2/)).toBeTruthy();
    expect(within(walkthrough).getByText("Started")).toBeTruthy();
    expect(within(walkthrough).getByText("Finished")).toBeTruthy();
    expect(within(walkthrough).getByText("verification")).toBeTruthy();
    expect(within(walkthrough).getByText("4 / 4")).toBeTruthy();
    // Only the artifact typed-linked to this run is listed.
    expect(screen.queryByText(/unrelated-output/)).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Open generated-module in Artifacts" }),
    );
    expect(onOpenArtifact).toHaveBeenCalledTimes(1);
    expect(onOpenArtifact).toHaveBeenCalledWith("artifact-1");
    unmount();

    __setLocaleForTests("zh-CN");
    render(composer(completed, undefined, false, completedArtifacts, onOpenArtifact));
    expect(screen.getByRole("region", { name: "工作流回顾" })).toBeTruthy();
    expect(screen.getByText(/状态：已完成 · 第 2 次尝试/)).toBeTruthy();
  });

  it("shows the recorded stage and error for a failed workflow", () => {
    render(
      composer({
        ...completed,
        status: "failed",
        currentStage: "code_generation",
        progressCurrent: 2,
        errorCode: "E_GENERATION",
        errorMessage: "generator exploded",
      }),
    );

    const walkthrough = screen.getByRole("region", { name: "Walkthrough" });
    expect(within(walkthrough).getByText(/Status: failed · attempt 2/)).toBeTruthy();
    expect(within(walkthrough).getByText("code generation")).toBeTruthy();
    expect(within(walkthrough).getByText("E_GENERATION")).toBeTruthy();
    expect(within(walkthrough).getByText("generator exploded")).toBeTruthy();
    expect(
      within(walkthrough).queryByRole("heading", { name: "Artifacts" }),
    ).toBeNull();
  });

  it("shows cancellation status without inventing a failure reason", () => {
    render(
      composer({
        ...completed,
        status: "cancelled",
        currentStage: null,
        progressTotal: null,
        errorCode: null,
        errorMessage: null,
      }),
    );

    const walkthrough = screen.getByRole("region", { name: "Walkthrough" });
    expect(within(walkthrough).getByText(/Status: cancelled · attempt 2/)).toBeTruthy();
    expect(within(walkthrough).queryByText("Error code")).toBeNull();
    expect(within(walkthrough).queryByText("Stage")).toBeNull();
  });

  it("shows no walkthrough while a workflow is waiting or running", () => {
    const view = render(composer(waiting));

    expect(screen.queryByRole("region", { name: "Walkthrough" })).toBeNull();
    expect(screen.queryByText(/Status: (completed|failed|cancelled)/)).toBeNull();

    view.rerender(
      composer({ ...waiting, status: "running", currentStage: "generating", checkpoint: {} }),
    );

    expect(screen.queryByRole("region", { name: "Walkthrough" })).toBeNull();
    expect(screen.queryByText(/Status: (completed|failed|cancelled)/)).toBeNull();
  });

  it("carries the screen-recorded plan outcome into the walkthrough", async () => {
    const onRespond = vi.fn(async () => undefined);
    const view = render(composer(waitingWithPlan("steps"), onRespond));

    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
    await waitFor(() =>
      expect(screen.getByText("Proceeded with this plan")).toBeTruthy(),
    );

    view.rerender(composer({ ...completed, checkpoint: {} }, onRespond));

    const walkthrough = screen.getByRole("region", { name: "Walkthrough" });
    expect(within(walkthrough).getByText("Plan")).toBeTruthy();
    expect(within(walkthrough).getByText("Proceeded with this plan")).toBeTruthy();
  });
});
