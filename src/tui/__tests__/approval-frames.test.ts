/**
 * CLI-05 evidence: interactive allow/ask/deny prompt capture.
 *
 * Drives the approval prompt through a scripted stdin stream for each
 * action/resource pair and each answer key, capturing the rendered
 * frames. Also mounts the Ink ApprovalPrompt component in a captured
 * stdout and presses 'y' to prove the React-side prompt renders and
 * resolves. Frames are written under docs/validation/evidence/cli/.
 */

import { PassThrough, Writable } from "node:stream";
import { EventEmitter } from "node:events";
import * as React from "react";
import { render } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTuiApprovalBus } from "../approval.js";
import { ApprovalPrompt } from "../ink/components/ApprovalPrompt.js";
import { writeEvidence, writeEvidenceText } from "./evidence-helpers.js";

let input: PassThrough;
let stdout: string[];

beforeEach(() => {
  input = new PassThrough();
  stdout = [];
  vi.spyOn(process, "stdin", "get").mockImplementation(
    () => input as unknown as NodeJS.ReadStream,
  );
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const SCENARIOS = [
  {
    tool: "fs_write",
    summary: "write src/new.ts",
    diff: "+ export const answer = 42;\n- export const answer = 41;",
  },
  { tool: "shell", summary: "npm test -- --runInBand" },
  { tool: "browser", summary: "open https://example.test/docs" },
] as const;

const ANSWERS = [
  { key: "y", expected: "approve_once" },
  { key: "n", expected: "deny_once" },
  { key: "a", expected: "approve_session" },
  { key: "d", expected: "deny_always" },
] as const;

describe("CLI-05 approval prompt frame evidence", () => {
  it("captures a frame per action and answer with the resolved decision", async () => {
    const captures: Array<{
      tool: string;
      summary: string;
      answer: string;
      decision: string;
      frame: string;
    }> = [];

    for (const scenario of SCENARIOS) {
      for (const answer of ANSWERS) {
        input = new PassThrough();
        stdout.length = 0;
        const bus = createTuiApprovalBus();
        const pending = bus.request({
          id: `${scenario.tool}-${answer.key}`,
          tool: scenario.tool,
          summary: scenario.summary,
          ...("diff" in scenario ? { diff: scenario.diff } : {}),
        });
        input.end(`${answer.key}\n`);
        const decision = await pending;
        const frame = stdout.join("");

        expect(decision).toBe(answer.expected);
        expect(frame).toContain(`Approve ${scenario.tool}?`);
        expect(frame).toContain(scenario.summary);
        expect(frame).toContain("[n]");
        expect(frame).toContain("> ");
        if ("diff" in scenario) {
          expect(frame).toContain("+ export const answer = 42;");
          expect(frame).toContain("- export const answer = 41;");
        }
        captures.push({
          tool: scenario.tool,
          summary: scenario.summary,
          answer: answer.key,
          decision,
          frame,
        });
      }
    }

    expect(captures).toHaveLength(SCENARIOS.length * ANSWERS.length);
    writeEvidence("cli-05-approval-frames.json", {
      row: "CLI-05",
      scenarios: SCENARIOS,
      answers: ANSWERS,
      captures,
    });
    writeEvidenceText(
      "cli-05-approval-frames.txt",
      captures
        .map((c) => `### ${c.tool} [${c.answer}] -> ${c.decision}\n${c.frame.trimEnd()}`)
        .join("\n\n"),
    );
  });

  it("'a' allowlists the tool for the rest of the session", async () => {
    const bus = createTuiApprovalBus();
    const pending = bus.request({ id: "1", tool: "fs_write", summary: "write a" });
    input.end("a\n");
    await pending;
    expect(bus.requiresApproval("fs_write")).toBe(false);
  });

  it("'d' denies every later request without prompting", async () => {
    const bus = createTuiApprovalBus();
    const first = bus.request({ id: "1", tool: "fs_write", summary: "write a" });
    input.end("d\n");
    await expect(first).resolves.toBe("deny_always");
    expect(bus.requiresApproval("fs_write")).toBe(true);
    await expect(bus.request({ id: "2", tool: "fs_write", summary: "write b" })).resolves.toBe(
      "deny",
    );
  });

  it("renders the Ink ApprovalPrompt and resolves a keypress", async () => {
    class CaptureStream extends Writable {
      frames: string[] = [];
      columns = 100;
      rows = 40;
      isTTY = true;
      _write(chunk: Buffer, _enc: string, cb: () => void): void {
        this.frames.push(chunk.toString("utf8"));
        cb();
      }
      cursorTo(): void {}
      clearLine(): void {}
      moveCursor(): void {}
    }
    class FakeStdin extends EventEmitter {
      isTTY = true;
      private buf: Buffer[] = [];
      setEncoding(): void {}
      read(): Buffer | null {
        return this.buf.shift() ?? null;
      }
      resume(): void {}
      pause(): void {}
      setRawMode(): this {
        return this;
      }
      ref(): void {}
      unref(): void {}
      pushChunk(chunk: string): void {
        this.buf.push(Buffer.from(chunk, "utf8"));
        this.emit("readable");
      }
    }

    const out = new CaptureStream();
    const stdin = new FakeStdin();
    let resolved: string | undefined;
    const ink = render(
      React.createElement(ApprovalPrompt, {
        request: {
          id: "ink-1",
          tool: "fs_write",
          summary: "write src/app.tsx",
          diff: "+ new line",
        },
        onResolve: (decision) => {
          resolved = decision;
        },
      }),
      {
        stdout: out as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        exitOnCtrlC: false,
        patchConsole: false,
        debug: true,
      },
    );
    await new Promise((r) => setTimeout(r, 100));
    stdin.pushChunk("y");
    await new Promise((r) => setTimeout(r, 150));

    const frames = out.frames.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(frames).toContain("Approve fs_write?");
    expect(frames).toContain("write src/app.tsx");
    expect(frames).toContain("[y]es once");
    expect(resolved).toBe("approve_once");
    ink.unmount();
  });
});
