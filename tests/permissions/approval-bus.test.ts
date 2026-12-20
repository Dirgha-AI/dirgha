import { describe, expect, it } from "vitest";
import { createInkApprovalBus } from "../../src/tui/ink/ink-approval-bus.js";

const req = (id: string, tool = "fs_write") => ({
  id,
  tool,
  summary: `${tool} summary`,
});

describe("Ink approval bus", () => {
  it("approve_once allows one request and never becomes sticky", async () => {
    const auto = new Set<string>();
    const bus = createInkApprovalBus(auto);
    const seen: string[] = [];
    bus.subscribe((r) => {
      if (r) seen.push(r.id);
    });

    const first = bus.request(req("r1"));
    expect(bus.requiresApproval("fs_write", {})).toBe(true);
    bus.resolve("r1", "approve_once");
    await expect(first).resolves.toBe("approve_once");
    expect(auto.has("fs_write")).toBe(false);
    expect(bus.requiresApproval("fs_write", {})).toBe(true);

    const second = bus.request(req("r2"));
    bus.resolve("r2", "approve_once");
    await expect(second).resolves.toBe("approve_once");
    expect(seen).toEqual(["r1", "r2"]);
  });

  it("approve_session is session-only and skips later prompts", async () => {
    const auto = new Set<string>();
    const bus = createInkApprovalBus(auto);
    let prompts = 0;
    bus.subscribe((r) => {
      if (r) prompts++;
    });
    const first = bus.request(req("r1"));
    bus.resolve("r1", "approve_session");
    await expect(first).resolves.toBe("approve_session");
    expect(auto.has("fs_write")).toBe(true);
    expect(bus.requiresApproval("fs_write", {})).toBe(false);
    await expect(bus.request(req("r2"))).resolves.toBe("approve");
    expect(prompts).toBe(1);
  });

  it("deny_once denies one request without deny-all; deny_always sticks", async () => {
    const bus = createInkApprovalBus();
    const first = bus.request(req("r1"));
    bus.resolve("r1", "deny_once");
    await expect(first).resolves.toBe("deny_once");
    expect(bus.requiresApproval("fs_write", {})).toBe(true);

    const second = bus.request(req("r2"));
    bus.resolve("r2", "deny_always");
    await expect(second).resolves.toBe("deny_always");
    await expect(bus.request(req("r3"))).resolves.toBe("deny");
    // deny-all forces request() even if a tool was allowed.
    bus.alwaysApprove("fs_write");
    expect(bus.requiresApproval("fs_write", {})).toBe(true);
  });

  it("timeout resolves deny and clears the pending prompt", async () => {
    const bus = createInkApprovalBus(new Set(), { timeoutMs: 15 });
    const events: Array<string | null> = [];
    bus.subscribe((r) => events.push(r ? r.id : null));
    const decision = await bus.request(req("slow"));
    expect(decision).toBe("deny");
    expect(events).toEqual(["slow", null]);
    // Late resolve after timeout is a no-op.
    expect(() => bus.resolve("slow", "approve_once")).not.toThrow();
  });

  it("abort/EOF style resolve with deny is safe and idempotent", async () => {
    const bus = createInkApprovalBus();
    const pending = bus.request(req("r1"));
    bus.resolve("r1", "deny");
    bus.resolve("r1", "approve_once");
    await expect(pending).resolves.toBe("deny");
  });
});
