import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runShell } from "../verify.js";
import {
  buildVerifyAttemptEvidence,
  buildVerifyEvidence,
} from "../../../verify/evidence.js";

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-verify-shell-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("verify acceptance shell runner", () => {
  it("reports a passing command as ran with exit 0 and duration", async () => {
    await withTempDir(async (dir) => {
      const result = await runShell("echo PASS_MARKER", dir, 10_000);
      expect(result.ran).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.exit).toBe(0);
      expect(result.stdout).toContain("PASS_MARKER");
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("reports a failing command with its exit code", async () => {
    await withTempDir(async (dir) => {
      const result = await runShell("echo FAIL_MARKER >&2; exit 3", dir, 10_000);
      expect(result.ran).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.exit).toBe(3);
      expect(result.stderr).toContain("FAIL_MARKER");
    });
  });

  it("reports a timed-out command as timedOut with exit 124", async () => {
    await withTempDir(async (dir) => {
      const result = await runShell("sleep 5", dir, 100);
      expect(result.ran).toBe(true);
      expect(result.timedOut).toBe(true);
      expect(result.exit).toBe(124);
    });
  });

  it("reports a command that could not spawn as not ran", async () => {
    const missing = join(tmpdir(), "dirgha-verify-missing-cwd-9f3a");
    const result = await runShell("echo never", missing, 10_000);
    expect(result.ran).toBe(false);
    expect(result.exit).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe("verify evidence from shell results", () => {
  it("never marks a timed-out or unspawned command as verified", async () => {
    await withTempDir(async (dir) => {
      const timedOut = await runShell("sleep 5", dir, 100);
      const timeoutEvidence = buildVerifyEvidence({
        goal: "g",
        acceptCommand: "sleep 5",
        cwd: dir,
        attempts: [
          buildVerifyAttemptEvidence({
            attempt: 1,
            sessionId: "s1",
            agentStopReason: "stop",
            agentOk: true,
            acceptCommand: "sleep 5",
            acceptExit: timedOut.exit,
            ran: timedOut.ran,
            timedOut: timedOut.timedOut,
            durationMs: timedOut.durationMs,
            stdout: timedOut.stdout,
            stderr: timedOut.stderr,
          }),
        ],
      });
      expect(timeoutEvidence.verified).toBe(false);
      expect(timeoutEvidence.reason).toBe("acceptance_command_timed_out");

      const missing = join(tmpdir(), "dirgha-verify-missing-cwd-9f3a");
      const unspawned = await runShell("echo never", missing, 10_000);
      const unspawnedEvidence = buildVerifyEvidence({
        goal: "g",
        acceptCommand: "echo never",
        cwd: missing,
        attempts: [
          buildVerifyAttemptEvidence({
            attempt: 1,
            sessionId: "s1",
            agentStopReason: "stop",
            agentOk: true,
            acceptCommand: "echo never",
            acceptExit: unspawned.exit,
            ran: unspawned.ran,
            timedOut: unspawned.timedOut,
            durationMs: unspawned.durationMs,
            stdout: unspawned.stdout,
            stderr: unspawned.stderr,
            ...(unspawned.error ? { error: unspawned.error } : {}),
          }),
        ],
      });
      expect(unspawnedEvidence.verified).toBe(false);
      expect(unspawnedEvidence.reason).toBe("acceptance_command_did_not_run");
    });
  });
});
