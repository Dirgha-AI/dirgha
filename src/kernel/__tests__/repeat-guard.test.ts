/**
 * Cross-turn repeat guard.
 *
 * Thresholds: nudge at the 3rd uniform output, block the 4th duplicate call,
 * fuse after 8 blocked calls, reset on a successful edit/write. Git
 * status/log/diff/add/commit calls are exempt; observe mode audits only.
 */

import { describe, expect, it } from "vitest";
import {
  RepeatGuard,
  fingerprintToolOutput,
  isRepeatGuardExempt,
  repeatGuardKey,
  resolveRepeatGuardMode,
  templateiseCommand,
  type RepeatGuardEvent,
} from "../repeat-guard.js";
import type { ToolCall, ToolResult } from "../types.js";

function call(name: string, input: Record<string, unknown>, id = "c1"): ToolCall {
  return { id, name, input };
}

function result(content: string, isError = false): ToolResult {
  return { content, isError };
}

describe("repeat guard keys and fingerprints", () => {
  it("templateises numeric command arguments outside quotes", () => {
    expect(templateiseCommand("pytest tests/test_1.py -k run_2")).toBe(
      "pytest tests/test_#.py -k run_#",
    );
    expect(templateiseCommand('echo "build 42" 7')).toBe('echo "build 42" #');
    expect(repeatGuardKey(call("shell", { command: "npm test -- --run 3" }))).toBe(
      repeatGuardKey(call("shell", { command: "npm test -- --run 9" })),
    );
  });

  it("keeps distinct file reads distinct", () => {
    expect(repeatGuardKey(call("fs_read", { path: "a-1.txt" }))).not.toBe(
      repeatGuardKey(call("fs_read", { path: "a-2.txt" })),
    );
  });

  it("folds volatile output fragments before hashing", () => {
    const a = fingerprintToolOutput(
      "at 2026-12-30T10:00:00.000Z id 3f2a9c1b-1234-4abc-9def-0123456789ab took 12.5ms (7 tests)",
    );
    const b = fingerprintToolOutput(
      "at 2026-12-30T10:05:11.000Z id 99999c1b-1234-4abc-9def-0123456789ab took 99.1ms (7 tests)",
    );
    expect(a).toBe(b);
    expect(fingerprintToolOutput("all green")).not.toBe(fingerprintToolOutput("one failure"));
  });

  it("folds percentage readings", () => {
    expect(fingerprintToolOutput("cpu 42% busy")).toBe(fingerprintToolOutput("cpu 91% busy"));
  });

  it("keeps distinct bare counts distinct", () => {
    expect(fingerprintToolOutput("12 passed, 0 failed")).not.toBe(
      fingerprintToolOutput("13 passed, 0 failed"),
    );
  });

  it("exempts git status/log/diff/add/commit shell calls", () => {
    for (const command of [
      "git status",
      "git log --oneline",
      "git diff",
      "git add src/a.ts",
      "git commit -m x",
    ]) {
      expect(isRepeatGuardExempt(call("shell", { command }))).toBe(true);
    }
    expect(isRepeatGuardExempt(call("shell", { command: "git push" }))).toBe(false);
    expect(isRepeatGuardExempt(call("fs_read", { path: "x" }))).toBe(false);
  });

  it("resolves mode from config and env with enforce as default", () => {
    expect(resolveRepeatGuardMode(undefined, undefined)).toBe("enforce");
    expect(resolveRepeatGuardMode(undefined, "off")).toBe("off");
    expect(resolveRepeatGuardMode(undefined, "observe")).toBe("observe");
    expect(resolveRepeatGuardMode("off", "enforce")).toBe("off");
    expect(resolveRepeatGuardMode(false, undefined)).toBe("off");
  });
});

describe("repeat guard shell revalidation", () => {
  it("exempts only commands whose every segment is a git status/log/diff/add/commit", () => {
    expect(isRepeatGuardExempt(call("shell", { command: "git status" }))).toBe(true);
    expect(isRepeatGuardExempt(call("shell", { command: "cd repo && git status -sb" }))).toBe(true);
    expect(isRepeatGuardExempt(call("shell", { command: "git add -A && npm test" }))).toBe(false);
    expect(isRepeatGuardExempt(call("shell", { command: "git commit -m x; rm -rf build" }))).toBe(false);
  });

  it("lets a read through once a shell call has run since the identical output", () => {
    const guard = new RepeatGuard({ mode: "enforce" });
    const read = call("fs_read", { path: "notes.txt" });
    for (let i = 0; i < 3; i += 1) guard.observeResult(read, result("same body"));
    expect(guard.checkCall(read).action).toBe("block");

    guard.observeResult(call("shell", { command: "sed -i s/a/b/ notes.txt" }), result("ok"));
    expect(guard.checkCall(read).action).toBe("allow");

    guard.observeResult(read, result("same body"));
    expect(guard.checkCall(read).action).toBe("block");
  });

  it("hashes the audit key so tool inputs never reach the audit log", () => {
    const events: RepeatGuardEvent[] = [];
    const guard = new RepeatGuard({ mode: "enforce" }, (event) => events.push(event));
    const secret = call("shell", { command: "curl -H 'Authorization: Bearer s3cret-token' https://x" });
    for (let i = 0; i < 3; i += 1) guard.observeResult(secret, result("same"));
    guard.checkCall(secret);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.key).toMatch(/^[0-9a-f]{16}$/);
      expect(event.key).not.toContain("s3cret-token");
    }
  });
});

describe("repeat guard escalation ladder", () => {
  it("nudges at the third uniform output, blocks the fourth call, fuses at eight blocks", () => {
    const events: RepeatGuardEvent[] = [];
    const guard = new RepeatGuard({ mode: "enforce" }, (event) => events.push(event));
    const fsRead = call("fs_read", { path: "notes.txt" });

    for (let i = 0; i < 3; i++) {
      expect(guard.checkCall(fsRead).action).toBe("allow");
      guard.observeResult(fsRead, result("same output"));
    }
    expect(events.some((e) => e.action === "nudge" && e.rule === "uniform_streak")).toBe(true);
    expect(guard.drainNudges().length).toBeGreaterThanOrEqual(1);

    const blocked = guard.checkCall(fsRead);
    expect(blocked.action).toBe("block");
    expect(blocked.fuse).toBeUndefined();
    expect(blocked.reason).toContain("repeat-guard");

    for (let i = 1; i < 7; i++) {
      const decision = guard.checkCall(fsRead);
      expect(decision.action).toBe("block");
      expect(decision.fuse).toBeUndefined();
    }
    const fused = guard.checkCall(fsRead);
    expect(fused.action).toBe("block");
    expect(fused.fuse).toBe(true);
    expect(events.some((e) => e.action === "fuse")).toBe(true);
  });

  it("resets the streak after a successful edit or write", () => {
    const guard = new RepeatGuard({ mode: "enforce" });
    const fsRead = call("fs_read", { path: "notes.txt" });
    for (let i = 0; i < 3; i++) guard.observeResult(fsRead, result("same output"));
    expect(guard.checkCall(fsRead).action).toBe("block");

    guard.observeResult(call("fs_edit", { path: "notes.txt" }), result("edited"));
    expect(guard.checkCall(fsRead).action).toBe("allow");
  });

  it("observe mode audits without blocking or nudging", () => {
    const events: RepeatGuardEvent[] = [];
    const guard = new RepeatGuard({ mode: "observe" }, (event) => events.push(event));
    const shell = call("shell", { command: "npm test" });
    for (let i = 0; i < 4; i++) {
      expect(guard.checkCall(shell).action).toBe("allow");
      guard.observeResult(shell, result("3 failing"));
    }
    expect(guard.drainNudges()).toEqual([]);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.action === "observe")).toBe(true);
  });

  it("nudges after consecutive tool timeouts", () => {
    const events: RepeatGuardEvent[] = [];
    const guard = new RepeatGuard({ mode: "enforce" }, (event) => events.push(event));
    const shell = call("shell", { command: "sleep 99" });
    guard.observeResult(shell, result("[TIMEOUT] Tool exceeded 1s", true));
    guard.observeResult(shell, result("[TIMEOUT] Tool exceeded 1s", true));
    const nudges = guard.drainNudges();
    expect(nudges.join("\n")).toContain("timed out");
    expect(events.some((e) => e.rule === "timeout")).toBe(true);
  });

  it("fires escalation nudges at the 32-call ladder", () => {
    const events: RepeatGuardEvent[] = [];
    const guard = new RepeatGuard(
      { mode: "enforce", escalationLadder: [4, 8] },
      (event) => events.push(event),
    );
    const shell = call("shell", { command: "npm test" });
    for (let i = 0; i < 4; i++) {
      guard.observeResult(shell, result(`run ${i}`));
    }
    expect(events.some((e) => e.rule === "escalation")).toBe(true);
  });
});
