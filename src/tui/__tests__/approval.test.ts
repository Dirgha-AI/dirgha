import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTuiApprovalBus } from "../approval.js";

let input: PassThrough;

beforeEach(() => {
  input = new PassThrough();
  vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as NodeJS.ReadStream);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function respond(text?: string) {
  const bus = createTuiApprovalBus();
  const pending = bus.request({ id: "approval-1", tool: "fs_write", summary: "write a file" });
  input.end(text === undefined ? undefined : `${text}\n`);
  return pending;
}

describe("TUI approval input", () => {
  it.each([
    ["y", "approve_once"],
    ["a", "approve_session"],
    ["d", "deny_always"],
    ["n", "deny_once"],
  ] as const)("preserves the %s response", async (text, expected) => {
    await expect(respond(text)).resolves.toBe(expected);
  });

  it("approve_once never mutates the session allowlist; approve_session does", async () => {
    const allow = new Set<string>();
    const bus = createTuiApprovalBus(allow);
    const once = bus.request({ id: "a1", tool: "fs_write", summary: "write" });
    input.end("y\n");
    await expect(once).resolves.toBe("approve_once");
    expect(allow.has("fs_write")).toBe(false);

    input = new PassThrough();
    vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as NodeJS.ReadStream);
    const bus2 = createTuiApprovalBus(allow);
    const session = bus2.request({ id: "a2", tool: "fs_write", summary: "write" });
    input.end("a\n");
    await expect(session).resolves.toBe("approve_session");
    expect(allow.has("fs_write")).toBe(true);
  });

  it.each(["", "unrecognized"])("denies empty or unrecognized input %j", async (text) => {
    await expect(respond(text)).resolves.toBe("deny");
  });

  it("denies on EOF without a response", async () => {
    await expect(respond()).resolves.toBe("deny");
  });

  it.each(["end", "close"])("denies and restores raw mode when TTY emits %s", async (event) => {
    Object.defineProperty(input, "isTTY", { value: true, configurable: true });
    const setRawMode = vi.fn();
    Object.assign(input, { setRawMode });
    const bus = createTuiApprovalBus();
    const pending = bus.request({ id: "approval-1", tool: "fs_write", summary: "write a file" });

    input.emit(event);

    await expect(pending).resolves.toBe("deny");
    expect(setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(input.listenerCount("data")).toBe(0);
    expect(input.listenerCount("error")).toBe(0);
    expect(input.listenerCount("end")).toBe(0);
    expect(input.listenerCount("close")).toBe(0);
  });

  it("still denies when a closed TTY cannot restore raw mode", async () => {
    Object.defineProperty(input, "isTTY", { value: true, configurable: true });
    const setRawMode = vi.fn((mode: boolean) => {
      if (!mode) throw new Error("TTY is already closed");
    });
    Object.assign(input, { setRawMode });
    const bus = createTuiApprovalBus();
    const pending = bus.request({ id: "approval-1", tool: "fs_write", summary: "write a file" });

    input.emit("close");

    await expect(pending).resolves.toBe("deny");
  });
});
