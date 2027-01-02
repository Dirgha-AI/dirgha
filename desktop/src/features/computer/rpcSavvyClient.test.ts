/**
 * Runtime Savvy task client tests: `savvy/task` op mapping for health,
 * capabilities, snapshots, events, approvals and screenshot metadata, plus
 * malformed-reply rejection. The fake runtime is the only transport.
 */

import { describe, expect, it, vi } from "vitest";

import type { ClientRuntime } from "../../rpc/contracts";
import { createRuntimeSavvyTaskClient } from "./rpcSavvyClient";

type Request = Pick<ClientRuntime, "request">;

function runtime(
  handler: (method: string, params: unknown) => Promise<unknown>,
): Request {
  return { request: vi.fn(handler) } as unknown as Request;
}

const snapshot = {
  taskId: "t1",
  phase: "running",
  intent: "click Save",
  target: "desktop",
  currentStep: null,
  detail: null,
  updatedAt: "2027-01-02T02:02:31.248Z",
};

describe("createRuntimeSavvyTaskClient", () => {
  it("sends savvy/task ops and maps health, capabilities and snapshots", async () => {
    const request = runtime(async (method, params) => {
      expect(method).toBe("savvy/task");
      const op = (params as { op: string }).op;
      if (op === "health") {
        return { available: true, reason: null, engine: "savvy", version: null };
      }
      if (op === "capabilities") {
        return {
          engine: "savvy",
          version: null,
          dryRunDefault: true,
          taskControl: true,
          approvals: true,
          screenshots: false,
          surfaces: ["desktop", "browser", "terminal", "phone"],
        };
      }
      if (op === "start") return snapshot;
      if (op === "pause") return { ...snapshot, phase: "paused" };
      if (op === "stop") return { ...snapshot, phase: "stopped" };
      if (op === "status" || op === "inject" || op === "respond") return snapshot;
      throw new Error(`unexpected op ${op}`);
    });
    const client = createRuntimeSavvyTaskClient(request);
    expect(await client.health()).toEqual({
      available: true,
      reason: null,
      engine: "savvy",
      version: null,
    });
    const caps = await client.capabilities();
    expect(caps.taskControl).toBe(true);
    expect(caps.screenshots).toBe(false);
    expect(caps.surfaces).toEqual(["desktop", "browser", "terminal", "phone"]);
    expect(await client.startTask({ intent: "click Save", target: "desktop" })).toEqual(snapshot);
    expect((await client.pause("t1")).phase).toBe("paused");
    expect((await client.stop("t1")).phase).toBe("stopped");
    expect((await client.status("t1")).taskId).toBe("t1");
    expect((await client.inject({ taskId: "t1", text: "look left" })).taskId).toBe("t1");
    expect(
      (await client.respond({ taskId: "t1", approvalId: "a1", decision: "approve" })).taskId,
    ).toBe("t1");
    expect(vi.mocked(request.request)).toHaveBeenCalledWith("savvy/task", {
      op: "start",
      intent: "click Save",
      target: "desktop",
    });
  });

  it("maps events, approvals and screenshot metadata", async () => {
    const request = runtime(async (_method, params) => {
      const op = (params as { op: string }).op;
      if (op === "events") {
        return {
          events: [
            {
              seq: 2,
              taskId: "t1",
              kind: "approval_request",
              level: "warn",
              message: "approval required for click",
              at: null,
              approval: { id: "abc", action: "click", risk: "write", summary: "needs approval" },
            },
            {
              seq: 3,
              taskId: "t1",
              kind: "status",
              level: "info",
              message: "task started",
              at: "2027-01-02T02:02:31.248Z",
              approval: null,
            },
          ],
        };
      }
      if (op === "screenshots") {
        return {
          screenshots: [
            {
              id: "f".repeat(64),
              taskId: "t1",
              mediaType: "image/png",
              capturedAt: "2027-01-02T02:02:33.500Z",
              sha256: "f".repeat(64),
            },
          ],
        };
      }
      throw new Error(`unexpected op ${op}`);
    });
    const client = createRuntimeSavvyTaskClient(request);
    const events = await client.events("t1", { after: 1 });
    expect(vi.mocked(request.request)).toHaveBeenCalledWith("savvy/task", {
      op: "events",
      taskId: "t1",
      after: 1,
    });
    expect(events.map((event) => event.kind)).toEqual(["approval_request", "status"]);
    expect(events[0]!.approval).toEqual({
      id: "abc",
      action: "click",
      risk: "write",
      summary: "needs approval",
    });
    expect(events[1]!.at).toBe("2027-01-02T02:02:31.248Z");
    const shots = await client.screenshots("t1");
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({
      id: "f".repeat(64),
      taskId: "t1",
      mediaType: "image/png",
      width: 0,
      height: 0,
      capturedAt: "2027-01-02T02:02:33.500Z",
    });
    expect(shots[0]!.data.byteLength).toBe(0);
  });

  it("rejects malformed replies and unknown phases instead of guessing", async () => {
    const request = runtime(async (_method, params) => {
      const op = (params as { op: string }).op;
      if (op === "status") return { ...snapshot, phase: "teleporting" };
      if (op === "events") return { events: "not-an-array" };
      return { available: "yes" };
    });
    const client = createRuntimeSavvyTaskClient(request);
    await expect(client.status("t1")).rejects.toThrow(/unexpected phase/);
    await expect(client.events("t1")).rejects.toThrow(/no events array/);
    await expect(client.health()).rejects.toThrow(/no boolean available/);
  });
});
