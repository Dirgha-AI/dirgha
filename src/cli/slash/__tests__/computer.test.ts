import { describe, expect, it } from "vitest";
import type { ApprovalBus } from "../../../kernel/types.js";
import { createFakeSavvyClient } from "../../../savvy/bridge.js";
import type { SlashContext } from "../../slash.js";
import { SlashRegistry } from "../../slash.js";
import { builtinSlashCommands } from "../index.js";
import { createComputerSlashHandler } from "../computer.js";

function context(approvalBus?: ApprovalBus): SlashContext {
  return {
    ...(approvalBus ? { getApprovalBus: () => approvalBus } : {}),
  } as unknown as SlashContext;
}

function bus(response: "approve" | "deny"): ApprovalBus & { requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    requiresApproval: () => true,
    async request(req) {
      requests.push(req.tool);
      return response;
    },
  };
}

describe("/computer slash command", () => {
  it("is part of the built-in slash command set", () => {
    expect(builtinSlashCommands.some((command) => command.name === "computer")).toBe(true);
  });

  it("reports engine status through the registry", async () => {
    const registry = new SlashRegistry();
    const fake = createFakeSavvyClient();
    registry.register("computer", createComputerSlashHandler(() => fake));
    const result = await registry.dispatch("/computer status", context());
    expect(result.handled).toBe(true);
    expect(result.output).toContain("Savvy engine available");
    expect(result.output).toContain("task control: yes");
  });

  it("reports an unavailable engine honestly", async () => {
    const fake = createFakeSavvyClient({
      health: { available: false, reason: "Savvy executable not found" },
    });
    const handler = createComputerSlashHandler(() => fake);
    const output = await handler(["status"], context());
    expect(output).toContain("Savvy engine unavailable: Savvy executable not found");
  });

  it("refuses mutating verbs without an approval prompt attached", async () => {
    const fake = createFakeSavvyClient();
    const handler = createComputerSlashHandler(() => fake);
    const output = await handler(["start", "open", "settings"], context());
    expect(String(output)).toContain("approval is required");
    expect(fake.calls).not.toContain("startTask");
  });

  it("routes mutating verbs through the session approval bus", async () => {
    const fake = createFakeSavvyClient();
    const allow = bus("approve");
    const handler = createComputerSlashHandler(() => fake);
    const started = await handler(["start", "open", "settings"], context(allow));
    expect(String(started)).toContain("started task");
    expect(allow.requests).toEqual(["savvy_start_task"]);

    const taskId = (await fake.status("fake-task-1")).taskId;
    const injected = await handler(["inject", taskId, "click", "save"], context(allow));
    expect(String(injected)).toContain("injected guidance");
    expect(allow.requests).toContain("savvy_inject");

    const paused = await handler(["pause", taskId], context(allow));
    expect(String(paused)).toContain("paused task");
    const stopped = await handler(["stop", taskId], context(allow));
    expect(String(stopped)).toContain("stopped task");
  });

  it("shows a denial message when the user declines", async () => {
    const fake = createFakeSavvyClient();
    const handler = createComputerSlashHandler(() => fake);
    const output = await handler(["start", "open", "settings"], context(bus("deny")));
    expect(output).toBe("denied: the action was not approved");
    expect(fake.calls).not.toContain("startTask");
  });

  it("lists redacted events and screenshots", async () => {
    const fake = createFakeSavvyClient();
    const task = await fake.startTask({ intent: "fill invoice" });
    fake.emitEvent(task.taskId, "log", "typed token=abcdef123456");
    fake.addScreenshot(task.taskId, {
      id: "s-1",
      mediaType: "image/png",
      data: new Uint8Array([1, 2, 3, 4]),
      width: 20,
      height: 10,
      capturedAt: null,
    });
    const handler = createComputerSlashHandler(() => fake);
    const events = await handler(["events", task.taskId], context());
    expect(String(events)).toContain("[REDACTED]");
    expect(String(events)).not.toContain("abcdef123456");
    const shots = await handler(["screenshot", task.taskId], context());
    expect(String(shots)).toContain("s-1 20×10 4 B");
  });

  it("prints help for unknown verbs", async () => {
    const handler = createComputerSlashHandler(() => createFakeSavvyClient());
    const output = await handler(["nope"], context());
    expect(String(output)).toContain("Unknown /computer verb");
  });
});
