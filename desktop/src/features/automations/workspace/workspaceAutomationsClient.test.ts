import { describe, expect, it, vi } from "vitest";

import type {
  AutomationDto,
  AutomationRunDto,
} from "../../controlplane/controlPlaneContract";
import { controlPlaneAutomationsClient } from "./workspaceAutomationsClient";

const automation: AutomationDto = {
  id: "auto_1",
  workspaceId: "wsp_1",
  name: "Nightly triage",
  prompt: "Triage the open issues.",
  triggerType: "cron",
  schedule: "0 3 * * *",
  timezone: "UTC",
  enabled: true,
  avatarId: null,
  createdBy: "usr_1",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  lastRunAt: null,
  nextRunAt: "2026-12-20T03:00:00.000Z",
};

const run: AutomationRunDto = {
  id: "arun_1",
  automationId: automation.id,
  workspaceId: automation.workspaceId,
  status: "queued",
  trigger: "manual",
  runId: "run_1",
  error: null,
  createdAt: "2026-12-20T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
};

function transport() {
  return {
    listAutomations: vi.fn(async () => ({ automations: [automation] })),
    createAutomation: vi.fn(async () => ({ automation, hookToken: null })),
    updateAutomation: vi.fn(async () => automation),
    deleteAutomation: vi.fn(async () => undefined),
    runAutomation: vi.fn(async () => run),
  };
}

describe("controlPlaneAutomationsClient", () => {
  it("unwraps the list envelope", async () => {
    const t = transport();
    await expect(controlPlaneAutomationsClient(t as never).list("wsp_1")).resolves.toEqual([
      automation,
    ]);
    expect(t.listAutomations).toHaveBeenCalledWith("wsp_1");
  });

  it("passes create and update bodies through unchanged", async () => {
    const t = transport();
    const client = controlPlaneAutomationsClient(t as never);
    const body = {
      name: "Nightly triage",
      prompt: "Triage the open issues.",
      triggerType: "cron" as const,
      schedule: "0 3 * * *",
    };
    await expect(client.create("wsp_1", body)).resolves.toEqual(automation);
    expect(t.createAutomation).toHaveBeenCalledWith("wsp_1", body);

    await expect(client.update("wsp_1", "auto_1", { enabled: false })).resolves.toEqual(
      automation,
    );
    expect(t.updateAutomation).toHaveBeenCalledWith("wsp_1", "auto_1", { enabled: false });
  });

  it("deletes and queues a run through the same client", async () => {
    const t = transport();
    const client = controlPlaneAutomationsClient(t as never);
    await expect(client.remove("wsp_1", "auto_1")).resolves.toBeUndefined();
    expect(t.deleteAutomation).toHaveBeenCalledWith("wsp_1", "auto_1");
    await expect(client.runNow("wsp_1", "auto_1")).resolves.toEqual(run);
    expect(t.runAutomation).toHaveBeenCalledWith("wsp_1", "auto_1");
  });

  it("propagates a transport failure instead of inventing a row", async () => {
    const t = transport();
    t.listAutomations.mockRejectedValueOnce(new Error("The control plane did not answer."));
    await expect(controlPlaneAutomationsClient(t as never).list("wsp_1")).rejects.toThrow(
      /did not answer/,
    );
  });
});
