/**
 * Notification boundary: OSC terminal output, config gating, secret
 * redaction, desktop command construction and the approval/agent-event
 * bridges. Every sink is injected; nothing touches a real terminal.
 */

import { describe, expect, it, vi } from "vitest";
import {
  NotificationService,
  collectNotificationSecrets,
  createDesktopNotificationSink,
  createTerminalNotificationSink,
  notifyApprovalBus,
  notifyOnAgentEvents,
  redactNotificationText,
  resolveNotificationConfig,
  sanitizeNotificationEvent,
} from "../notifications.js";
import { createEventStream } from "../../kernel/event-stream.js";
import type { ApprovalBus } from "../../kernel/types.js";

function captureSink() {
  const events: Array<{ kind: string; title: string; body?: string }> = [];
  return {
    events,
    sink: {
      name: "capture",
      notify(event: { kind: string; title: string; body?: string }) {
        events.push(event);
      },
    },
  };
}

describe("notification config", () => {
  it("defaults enabled to TTY and desktop to off", () => {
    expect(resolveNotificationConfig(undefined, { isTTY: true }).enabled).toBe(true);
    expect(resolveNotificationConfig(undefined, { isTTY: false }).enabled).toBe(false);
    expect(resolveNotificationConfig(undefined, { isTTY: true }).desktop).toBe(false);
    expect(resolveNotificationConfig(undefined, { isTTY: true }).terminal).toBe(true);
  });

  it("honours explicit config and drops invalid event kinds", () => {
    const config = resolveNotificationConfig(
      { enabled: true, desktop: true, terminal: false, events: ["error", "bogus" as never] },
      { isTTY: false },
    );
    expect(config).toMatchObject({ enabled: true, desktop: true, terminal: false });
    expect([...config.events]).toEqual(["error"]);
  });
});

describe("redaction", () => {
  it("strips control characters and common credential shapes", () => {
    const raw =
      "\x1b]0;pwn\x07 key sk-abcdefgh12345678 token=supersecret Bearer abcdefghijkl";
    const clean = redactNotificationText(raw);
    expect(clean).not.toContain("\x1b");
    expect(clean).not.toContain("sk-abcdefgh12345678");
    expect(clean).not.toContain("supersecret");
    expect(clean).not.toContain("abcdefghijkl");
    expect(clean).toContain("[redacted-key]");
    expect(clean).toContain("[redacted]");
    expect(clean).toContain("Bearer [redacted]");
  });

  it("redacts explicitly supplied secret values", () => {
    const clean = redactNotificationText("auth failed for hunter2-secret", [
      "hunter2-secret",
    ]);
    expect(clean).toBe("auth failed for [redacted]");
  });

  it("collects secret-looking env values and ignores benign ones", () => {
    const secrets = collectNotificationSecrets({
      OPENAI_API_KEY: "custom-value-123",
      GITHUB_TOKEN: "gh-token-abcdef",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      PATH: "/usr/bin:/bin",
      SHORT_KEY: "abc",
    });
    expect(secrets).toEqual(["custom-value-123", "gh-token-abcdef"]);
    const clean = redactNotificationText(
      "failed with custom-value-123",
      secrets,
    );
    expect(clean).toBe("failed with [redacted]");
  });

  it("truncates long titles and bodies", () => {
    const event = sanitizeNotificationEvent({
      kind: "task_complete",
      title: "t".repeat(500),
      body: "b".repeat(2000),
    });
    expect(event.title.length).toBeLessThanOrEqual(120);
    expect(event.body!.length).toBeLessThanOrEqual(400);
  });
});

describe("NotificationService", () => {
  it("delivers sanitised events to configured sinks", async () => {
    const { events, sink } = captureSink();
    const service = new NotificationService({
      config: { enabled: true },
      sinks: [sink],
      isTTY: false,
    });
    const delivery = await service.notify({
      kind: "task_complete",
      title: "done",
      body: "key sk-abcdefgh12345678",
    });
    expect(delivery.deliveredTo).toEqual(["capture"]);
    expect(events).toEqual([
      { kind: "task_complete", title: "done", body: "key [redacted-key]" },
    ]);
  });

  it("respects the master switch and the event filter", async () => {
    const { events, sink } = captureSink();
    const disabled = new NotificationService({
      config: { enabled: false },
      sinks: [sink],
      isTTY: false,
    });
    expect((await disabled.notify({ kind: "error", title: "x" })).skipped).toBe("disabled");

    const filtered = new NotificationService({
      config: { enabled: true, events: ["approval_needed"] },
      sinks: [sink],
      isTTY: false,
    });
    expect((await filtered.notify({ kind: "error", title: "x" })).skipped).toBe("filtered");
    expect(events).toEqual([]);
  });

  it("skips terminal/desktop sinks disabled by config", async () => {
    const { sink } = captureSink();
    const service = new NotificationService({
      config: { enabled: true, terminal: false, desktop: false },
      sinks: [{ ...sink, kind: "terminal" }, { ...sink, name: "desk", kind: "desktop" }],
      isTTY: false,
    });
    expect((await service.notify({ kind: "error", title: "x" })).deliveredTo).toEqual([]);
  });

  it("swallows a throwing sink and reports it", async () => {
    const onError = vi.fn();
    const service = new NotificationService({
      config: { enabled: true },
      sinks: [{ name: "bad", notify() { throw new Error("nope"); } }],
      isTTY: false,
      onError,
    });
    const delivery = await service.notify({ kind: "error", title: "x" });
    expect(delivery.deliveredTo).toEqual([]);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("bad"));
  });
});

describe("terminal sink", () => {
  it("emits an OSC 777 sequence with a sanitised title", () => {
    const writes: string[] = [];
    const sink = createTerminalNotificationSink({
      write: (chunk) => writes.push(chunk),
      isTTY: true,
    });
    sink.notify({ kind: "task_complete", title: "build;done", body: "ok" });
    expect(writes).toEqual(["\x1b]777;notify;build:done;ok\x07"]);
  });

  it("is a no-op when the output is not a TTY", () => {
    const writes: string[] = [];
    const sink = createTerminalNotificationSink({
      write: (chunk) => writes.push(chunk),
      isTTY: false,
    });
    sink.notify({ kind: "error", title: "x" });
    expect(writes).toEqual([]);
  });
});

describe("desktop sink", () => {
  it("spawns notify-send on Linux when a display exists", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const sink = createDesktopNotificationSink({
      platform: "linux",
      env: { DISPLAY: ":0" },
      spawn: (command, args) => {
        calls.push({ command, args });
        return {};
      },
    });
    sink.notify({ kind: "task_complete", title: "Done", body: "all good" });
    expect(calls).toEqual([
      { command: "notify-send", args: ["Done", "all good"] },
    ]);
  });

  it("does nothing on Linux without a display", () => {
    const spawn = vi.fn();
    const sink = createDesktopNotificationSink({
      platform: "linux",
      env: {},
      spawn,
    });
    sink.notify({ kind: "error", title: "x" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("uses osascript on macOS and escapes AppleScript strings", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const sink = createDesktopNotificationSink({
      platform: "darwin",
      spawn: (command, args) => {
        calls.push({ command, args });
        return {};
      },
    });
    sink.notify({ kind: "error", title: 'He said "hi"', body: "back\\slash" });
    expect(calls[0]!.command).toBe("osascript");
    expect(calls[0]!.args[1]).toContain('\\"hi\\"');
    expect(calls[0]!.args[1]).toContain("back\\\\slash");
  });

  it("is a no-op on platforms without a helper", () => {
    const spawn = vi.fn();
    const sink = createDesktopNotificationSink({ platform: "win32", spawn });
    sink.notify({ kind: "error", title: "x" });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("bridges", () => {
  it("notifies on approval before delegating to the bus", async () => {
    const order: string[] = [];
    const bus: ApprovalBus = {
      requiresApproval: () => true,
      async request() {
        order.push("request");
        return "approve_once";
      },
    };
    const service = new NotificationService({
      config: { enabled: true },
      sinks: [
        {
          name: "capture",
          notify(event) {
            order.push(`notify:${event.kind}:${event.title}`);
          },
        },
      ],
      isTTY: false,
    });
    const wrapped = notifyApprovalBus(bus, service);
    const answer = await wrapped.request({
      id: "1",
      tool: "shell",
      summary: "rm -rf /tmp/x",
    });
    expect(answer).toBe("approve_once");
    expect(order).toEqual([
      "notify:approval_needed:Approval needed: shell",
      "request",
    ]);
  });

  it("notifies on agent_end and error events, then unsubscribes", async () => {
    const { events, sink } = captureSink();
    const service = new NotificationService({
      config: { enabled: true },
      sinks: [sink],
      isTTY: false,
    });
    const stream = createEventStream();
    const unsubscribe = notifyOnAgentEvents(stream, service);
    stream.emit({
      type: "agent_end",
      sessionId: "s",
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0, costUsd: 0 },
    });
    stream.emit({ type: "error", message: "provider failed" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events.map((e) => e.kind)).toEqual(["task_complete", "error"]);
    unsubscribe();
    stream.emit({ type: "error", message: "ignored" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toHaveLength(2);
    stream.close();
  });
});
