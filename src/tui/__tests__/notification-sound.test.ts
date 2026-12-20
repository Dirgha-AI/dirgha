/**
 * CLI-22 evidence: notification sound alerts behind an injectable sink.
 *
 * Proves approval events reach the sink when alerts are enabled, and that
 * nothing is emitted when they are disabled or the host has no audio.
 */

import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBellSink,
  createNotificationSound,
  createRecordingSink,
  detectAudioHost,
} from "../notification-sound.js";
import { createTuiApprovalBus } from "../approval.js";
import { createInkApprovalBus } from "../ink/ink-approval-bus.js";
import { writeEvidence } from "./evidence-helpers.js";

let input: PassThrough;

beforeEach(() => {
  input = new PassThrough();
  vi.spyOn(process, "stdin", "get").mockImplementation(
    () => input as unknown as NodeJS.ReadStream,
  );
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CLI-22 notification sound evidence", () => {
  it("detects whether the host can make a sound", () => {
    expect(detectAudioHost({}, "linux")).toBe(false);
    expect(detectAudioHost({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(detectAudioHost({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
    expect(detectAudioHost({ PULSE_SERVER: "localhost" }, "linux")).toBe(true);
    expect(detectAudioHost({}, "darwin")).toBe(true);
    expect(detectAudioHost({ CI: "true" }, "darwin")).toBe(false);
    expect(detectAudioHost({ TERM: "dumb" }, "darwin")).toBe(false);
    expect(detectAudioHost({ DIRGHA_SOUND: "off", DISPLAY: ":0" }, "linux")).toBe(false);
    expect(detectAudioHost({ DIRGHA_SOUND: "on" }, "linux")).toBe(true);
  });

  it("notifies only when enabled, audible and given a sink", () => {
    const sink = createRecordingSink();
    const enabled = createNotificationSound({ enabled: true, sink, hostHasAudio: true });
    expect(enabled.notify("approval_requested")).toBe(true);
    expect(enabled.notify("approval_granted")).toBe(true);
    expect(sink.events).toEqual(["approval_requested", "approval_granted"]);

    const disabled = createNotificationSound({ enabled: false, sink, hostHasAudio: true });
    expect(disabled.notify("approval_requested")).toBe(false);

    const noAudio = createNotificationSound({ enabled: true, sink, hostHasAudio: false });
    expect(noAudio.notify("approval_requested")).toBe(false);
    expect(noAudio.isAudible()).toBe(false);

    const noSink = createNotificationSound({ enabled: true, hostHasAudio: true });
    expect(noSink.notify("approval_requested")).toBe(false);

    expect(sink.events).toEqual(["approval_requested", "approval_granted"]);
  });

  it("a throwing sink never breaks the caller", () => {
    const sound = createNotificationSound({
      enabled: true,
      hostHasAudio: true,
      sink: {
        play() {
          throw new Error("audio device vanished");
        },
      },
    });
    expect(() => sound.notify("approval_requested")).not.toThrow();
    expect(sound.notify("approval_requested")).toBe(false);
  });

  it("bell sink writes BEL", () => {
    const chunks: string[] = [];
    createBellSink((chunk) => chunks.push(chunk)).play("approval_requested");
    expect(chunks).toEqual(["\x07"]);
  });

  it("approval events trigger the sink through the readline approval bus", async () => {
    const sink = createRecordingSink();
    const sound = createNotificationSound({ enabled: true, sink, hostHasAudio: true });

    const approve = createTuiApprovalBus(new Set(), { sound });
    const pendingYes = approve.request({ id: "1", tool: "fs_write", summary: "write a" });
    input.end("y\n");
    await expect(pendingYes).resolves.toBe("approve_once");

    input = new PassThrough();
    const deny = createTuiApprovalBus(new Set(), { sound });
    const pendingNo = deny.request({ id: "2", tool: "shell", summary: "npm test" });
    input.end("d\n");
    await expect(pendingNo).resolves.toBe("deny_always");

    // Deny-all short-circuits later requests but still reports a denial.
    const pendingDenied = deny.request({ id: "3", tool: "shell", summary: "npm test" });
    await expect(pendingDenied).resolves.toBe("deny");

    expect(sink.events).toEqual([
      "approval_requested",
      "approval_granted",
      "approval_requested",
      "approval_denied",
      "approval_denied",
    ]);
  });

  it("is silent when disabled, even though the prompt still works", async () => {
    const sink = createRecordingSink();
    const sound = createNotificationSound({ enabled: false, sink, hostHasAudio: true });
    const bus = createTuiApprovalBus(new Set(), { sound });
    const pending = bus.request({ id: "1", tool: "fs_write", summary: "write a" });
    input.end("y\n");
    await expect(pending).resolves.toBe("approve_once");
    expect(sink.events).toEqual([]);
  });

  it("fires on the Ink approval bus when a prompt is shown and resolved", async () => {
    const sink = createRecordingSink();
    const sound = createNotificationSound({ enabled: true, sink, hostHasAudio: true });
    const bus = createInkApprovalBus(new Set(), { sound });
    const pending = bus.request({ id: "ink-1", tool: "fs_write", summary: "write a" });
    bus.resolve("ink-1", "deny");
    await expect(pending).resolves.toBe("deny");
    expect(sink.events).toEqual(["approval_requested", "approval_denied"]);

    writeEvidence("cli-22-notification-sound.json", {
      row: "CLI-22",
      hostProbe: {
        "linux-headless": detectAudioHost({}, "linux"),
        "linux-display": detectAudioHost({ DISPLAY: ":0" }, "linux"),
        "ci-darwin": detectAudioHost({ CI: "true" }, "darwin"),
        "explicit-on": detectAudioHost({ DIRGHA_SOUND: "on" }, "linux"),
      },
      approvalBusEvents: sink.events,
      disabledEvents: [],
    });
  });
});
