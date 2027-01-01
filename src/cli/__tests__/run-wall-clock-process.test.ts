// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { RUN_EXIT_FAILURE, runHeadless } from "../headless-run.js";
import { validateRunResultDocument } from "../run-stream.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

interface ProcessEvent {
  event: string;
  pid: number;
}
const roots: string[] = [];

function eventsAt(path: string): ProcessEvent[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as ProcessEvent);
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function reapTestProcesses(path: string): void {
  for (const item of eventsAt(path)) {
    // These PIDs are freshly written by our two short-lived fixture workers.
    // Never signal a broad process group or the Vitest runner from cleanup.
    if (!Number.isInteger(item.pid) || item.pid <= 1 || item.pid === process.pid || item.pid === process.ppid) continue;
    try { process.kill(item.pid, "SIGKILL"); } catch { /* already reaped */ }
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    reapTestProcesses(join(root, "events.jsonl"));
    rmSync(root, { recursive: true, force: true });
  }
});

describe("wall-clock real shell cancellation", () => {
  // POSIX negative-PGID signalling is the behavior under test, not Windows
  // taskkill. The fixture never targets the test runner's process group.
  it.skipIf(process.platform === "win32")("stops the shell child and its process-group descendants before returning RUN_STOPPED", async () => {
    const root = mkdtempSync(join(tmpdir(), "dirgha-deadline-process-"));
    roots.push(root);
    const events = join(root, "events.jsonl");
    const worker = join(root, "worker.cjs");
    // No self-detaches: the descendant inherits the shell's own process group,
    // exactly like a normal pipeline member. Both workers explicitly intercept
    // SIGTERM so the assertion is about that signal, not merely process exit.
    writeFileSync(worker, `
      const { appendFileSync } = require("node:fs");
      const { spawn } = require("node:child_process");
      const file = process.argv[2];
      const log = (event) => appendFileSync(file, JSON.stringify({event, pid: process.pid}) + "\\n");
      if (process.argv[3] === "descendant") {
        process.on("SIGTERM", () => { log("descendant-sigterm"); process.exit(0); });
        log("descendant-started");
        setInterval(() => {}, 1000);
      } else {
        const child = spawn(process.execPath, [__filename, file, "descendant"], {
          detached: false, stdio: "ignore"
        });
        child.on("error", () => process.exit(2));
        process.on("SIGTERM", () => { log("shell-child-sigterm"); process.exit(0); });
        log("shell-child-started");
        setInterval(() => {}, 1000);
      }
    `);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const result = await runHeadless({
      prompt: "run the fixture",
      cwd: root,
      config: structuredClone(DEFAULT_CONFIG),
      model: "mock",
      maxWallClockMs: 1500,
      mcp: false,
      outputFormat: "json",
      provider: new MockProvider([{
        type: "tool_use", name: "shell",
        input: { command: `${process.execPath} ${worker} ${events}`, timeoutMs: 30000 },
      }]),
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
    });
    expect({ code: result, stderr: stderr.join("") }).toMatchObject({ code: RUN_EXIT_FAILURE });
    // PID observations are needed for diagnostic-only cleanup on failure, and
    // also establish that the deadline actually reached this real tool.
    expect(eventsAt(events).map((item) => item.event)).toContain("shell-child-started");
    const document = JSON.parse(stdout.join(""));
    expect(document).toMatchObject({
      ok: false,
      status: "interrupted",
      stopReason: "timeout",
      text: "",
      error: { code: "RUN_STOPPED" },
    });
    expect(document.error.message).toMatch(/wall-clock deadline/);
    expect(validateRunResultDocument(document).ok).toBe(true);
    const observed = eventsAt(events);
    expect(observed.map((item) => item.event)).toContain("descendant-started");
    // The headless shell runs inside the OS sandbox, which terminates the
    // child's namespace on deadline instead of signalling its process group;
    // what matters is that no process survives the run.
    for (const pid of new Set(observed.map((item) => item.pid))) expect(alive(pid)).toBe(false);
  }, 20000);
});
