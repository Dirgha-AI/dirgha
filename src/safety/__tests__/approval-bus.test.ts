import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import {
  createApprovalBus,
  createDurableApprovalStore,
  type ApprovalRequest,
} from "../approval-bus.js";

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

describe("durable allow-always approval rules", () => {
  const tempFile = () =>
    join(mkdtempSync(join(tmpdir(), "dirgha-approval-")), "approval-rules.json");

  it("persists scope, expiry and an audit line, then reloads the allow", () => {
    const file = tempFile();
    const now = Date.parse("2027-01-01T00:00:00.000Z");
    const store = createDurableApprovalStore({
      file,
      scope: "project",
      ttlMs: 60 * 60 * 1000,
      now: () => now,
    });

    const saved = store.saveAllow("exec");
    expect(saved).toBeDefined();
    expect(store.allows("exec")).toBe(true);
    expect(store.allows("fs_write")).toBe(false);

    const raw = JSON.parse(readFileSync(file, "utf8"));
    expect(raw.rules[0]).toMatchObject({
      resource: "exec",
      effect: "allow",
      source: "project",
      expiresAt: "2027-01-01T01:00:00.000Z",
    });
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const auditPath = file.replace(/\.json$/, ".audit.jsonl");
    const audit = readFileSync(auditPath, "utf8").trim().split("\n");
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!)).toMatchObject({
      event: "grant",
      tool: "exec",
      scope: "project",
      expiresAt: "2027-01-01T01:00:00.000Z",
    });

    const reloaded = createDurableApprovalStore({ file, scope: "project", now: () => now });
    expect(reloaded.loadError).toBeUndefined();
    expect(reloaded.allows("exec")).toBe(true);
  });

  it("expires a saved rule and does not auto-approve after expiry", async () => {
    const file = tempFile();
    const now = Date.parse("2027-01-01T00:00:00.000Z");
    createDurableApprovalStore({ file, ttlMs: 1_000, now: () => now }).saveAllow("exec");

    const expired = createDurableApprovalStore({ file, now: () => now + 2_000 });
    expect(expired.allows("exec")).toBe(false);
    const bus = createApprovalBus({ durableApprovals: expired });
    expect(bus.requiresApproval("exec", {})).toBe(true);
    expect(await bus.request(req("exec"))).toBe("deny");
  });

  it("uses a durable allow unless a session deny wins", async () => {
    const file = tempFile();
    const store = createDurableApprovalStore({ file });
    store.saveAllow("exec");

    const bus = createApprovalBus({ durableApprovals: store });
    expect(bus.requiresApproval("exec", {})).toBe(false);
    expect(bus.requiresApproval("fs_write", {})).toBe(true);
    expect(await bus.request(req("exec"))).toBe("approve");

    bus.denyToolAlways("exec");
    expect(bus.requiresApproval("exec", {})).toBe(true);
    expect(await bus.request(req("exec"))).toBe("deny_always");
  });

  it("fails closed on a malformed or invalid store and never overwrites it", async () => {
    const file = tempFile();
    writeFileSync(file, "{not-json");
    const store = createDurableApprovalStore({ file });
    expect(store.loadError).toMatch(/malformed/);
    expect(store.allows("exec")).toBe(false);
    expect(store.saveAllow("exec")).toBeUndefined();

    const bus = createApprovalBus({ durableApprovals: store });
    expect(bus.requiresApproval("exec", {})).toBe(true);
    expect(await bus.request(req("exec"))).toBe("deny");
  });
});
