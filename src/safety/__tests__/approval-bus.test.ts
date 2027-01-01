import { describe, it, expect, vi } from "vitest";
import { createApprovalBus, type ApprovalRequest } from "../approval-bus.js";

const req = (tool: string): ApprovalRequest => ({
  id: `id-${tool}`,
  tool,
  summary: `run ${tool}`,
});

describe("createApprovalBus defaults", () => {
  it("requires approval for unknown tools and honours alwaysApprove", async () => {
    const bus = createApprovalBus({ alwaysApprove: ["fs_read"] });
    expect(bus.requiresApproval("fs_read", {})).toBe(false);
    expect(bus.requiresApproval("fs_write", {})).toBe(true);
    expect(await bus.request(req("fs_read"))).toBe("approve");
  });

  it("denies when no subscriber answers", async () => {
    expect(await createApprovalBus().request(req("exec"))).toBe("deny");
  });

  it("reports whether a prompt subscriber is attached", () => {
    const bus = createApprovalBus();
    expect(bus.canPrompt()).toBe(false);
    const unsubscribe = bus.subscribe(async () => "approve_once");
    expect(bus.canPrompt()).toBe(true);
    unsubscribe();
    expect(bus.canPrompt()).toBe(false);
  });

  it("uses the first defined subscriber answer", async () => {
    const bus = createApprovalBus();
    const first = vi.fn().mockResolvedValue(undefined);
    const second = vi.fn().mockResolvedValue("approve_once");
    const third = vi.fn().mockResolvedValue("deny");
    bus.subscribe(first);
    bus.subscribe(second);
    bus.subscribe(third);

    expect(await bus.request(req("exec"))).toBe("approve_once");
    expect(first).toHaveBeenCalledOnce();
    expect(third).not.toHaveBeenCalled();
  });

  it("stops delivering after unsubscribe", async () => {
    const bus = createApprovalBus();
    const sub = vi.fn().mockResolvedValue("approve");
    const unsubscribe = bus.subscribe(sub);
    unsubscribe();
    expect(await bus.request(req("exec"))).toBe("deny");
    expect(sub).not.toHaveBeenCalled();
  });

  it("times out to deny when a subscriber never resolves", async () => {
    const bus = createApprovalBus({ requestTimeoutMs: 10 });
    bus.subscribe(() => new Promise(() => {}));
    expect(await bus.request(req("exec"))).toBe("deny");
  });
});

describe("createApprovalBus stickiness", () => {
  it("approve_once is one-shot and never cached", async () => {
    const bus = createApprovalBus();
    const sub = vi
      .fn()
      .mockResolvedValueOnce("approve_once")
      .mockResolvedValueOnce("approve_once");
    bus.subscribe(sub);
    expect(await bus.request(req("exec"))).toBe("approve_once");
    expect(bus.requiresApproval("exec", {})).toBe(true);
    expect(await bus.request(req("exec"))).toBe("approve_once");
    expect(sub).toHaveBeenCalledTimes(2);
  });

  it("approve_session caches for the session only", async () => {
    const bus = createApprovalBus();
    const sub = vi.fn().mockResolvedValue("approve_session");
    bus.subscribe(sub);
    expect(await bus.request(req("exec"))).toBe("approve_session");
    expect(sub).toHaveBeenCalledTimes(1);
    expect(bus.requiresApproval("exec", {})).toBe(false);
    expect(await bus.request(req("exec"))).toBe("approve");
    expect(sub).toHaveBeenCalledTimes(1);
  });

  it("deny_once denies one call without becoming sticky", async () => {
    const bus = createApprovalBus();
    const sub = vi
      .fn()
      .mockResolvedValueOnce("deny_once")
      .mockResolvedValueOnce("approve_once");
    bus.subscribe(sub);
    expect(await bus.request(req("exec"))).toBe("deny_once");
    expect(bus.requiresApproval("exec", {})).toBe(true);
    expect(await bus.request(req("exec"))).toBe("approve_once");
    expect(sub).toHaveBeenCalledTimes(2);
  });

  it("unrecognised subscriber responses resolve deny", async () => {
    const bus = createApprovalBus();
    bus.subscribe(async () => "maybe" as never);
    expect(await bus.request(req("exec"))).toBe("deny");
  });

  it("deny_always blocks future calls and requires approval", async () => {
    const bus = createApprovalBus();
    const sub = vi.fn().mockResolvedValue("deny_always");
    bus.subscribe(sub);
    expect(await bus.request(req("exec"))).toBe("deny_always");
    expect(await bus.request(req("exec"))).toBe("deny_always");
    expect(sub).toHaveBeenCalledTimes(1);
    expect(bus.requiresApproval("exec", {})).toBe(true);
    // Deny wins over a later session allow.
    bus.allowToolAlways("exec");
    expect(await bus.request(req("exec"))).toBe("deny_always");
  });

  it("denyToolAlways beats allowToolAlways and the predicate (deny wins)", async () => {
    const bus = createApprovalBus();
    bus.setRequiresApprovalPredicate(() => true);
    bus.allowToolAlways("exec");
    expect(bus.requiresApproval("exec", {})).toBe(false);
    bus.denyToolAlways("exec");
    expect(bus.requiresApproval("exec", {})).toBe(true);
    bus.allowToolAlways("exec");
    expect(bus.requiresApproval("exec", {})).toBe(true);
    expect(await bus.request(req("exec"))).toBe("deny_always");
  });

  it("delegates to a custom predicate only for tools without a decision", () => {
    const bus = createApprovalBus();
    const predicate = vi.fn((tool: string) => tool === "gpu");
    bus.setRequiresApprovalPredicate(predicate);
    expect(bus.requiresApproval("gpu", {})).toBe(true);
    expect(bus.requiresApproval("fs_read", {})).toBe(false);
    expect(predicate).toHaveBeenCalledTimes(2);
  });
});
