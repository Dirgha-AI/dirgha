// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../config.js";
import { RUN_EXIT_FAILURE, RUN_EXIT_OK, RUN_EXIT_USAGE, runHeadless } from "../headless-run.js";
import { parseRunStreamLine, validateRunResultDocument } from "../run-stream.js";
import { runSubcommand, RUN_USAGE } from "../subcommands/run.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import type { SubcommandCtx } from "../subcommands/index.js";

const ctx: SubcommandCtx = { cwd: process.cwd(), env: process.env };

function capture(): { stdout: string[]; stderr: string[]; restore: () => void } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write" ).mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
  return { stdout, stderr, restore: () => vi.restoreAllMocks() };
}

afterEach(() => vi.restoreAllMocks());

describe("headless wall-clock cancellation (CLI-002)", () => {
  it("aborts the real provider stream and reports one terminal failure", async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runHeadless({
      prompt: "wait",
      cwd: process.cwd(),
      config: structuredClone(DEFAULT_CONFIG),
      model: "mock",
      provider: new MockProvider([{ type: "text", content: "x".repeat(120), delayMs: 100 }]),
      maxWallClockMs: 1,
      mcp: false,
      outputFormat: "stream-json",
      stdout: (line) => lines.push(line),
      stderr: (err) => errors.push(err),
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    const events = lines.flatMap((line) => {
      const parsed = parseRunStreamLine(line.trim());
      expect(parsed.ok).toBe(true);
      return parsed.ok ? [parsed.value] : [];
    });
    expect(events.filter((event) => event.type === "run_end")).toHaveLength(1);
    const end = events.find((event) => event.type === "run_end");
    expect(end?.data.text ?? "").not.toContain("x".repeat(120));
    expect(end?.data).toMatchObject({
      status: "interrupted",
      stopReason: "timeout",
      exitCode: RUN_EXIT_FAILURE,
    });
    const error = events.find((event) => event.type === "error");
    if (error?.type === "error") expect(error.data.message).toContain("wall-clock deadline");
  });

  it("gives stopping precedence over a completed final provider result", async () => {
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "done", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG),
      model: "mock", provider: new MockProvider([{ type: "text", content: "complete", delayMs: 10 }]),
      maxWallClockMs: 1, mcp: false, outputFormat: "json", stdout: (text) => out.push(text),
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    expect(out).toHaveLength(1);
    const doc = JSON.parse(out[0]!) as { ok: boolean; status: string; error: { message: string } };
    expect(doc).toMatchObject({ ok: false, status: "interrupted" });
    expect(doc.error.message).toContain("wall-clock deadline");
    expect(validateRunResultDocument(doc).ok).toBe(true);
  });

  it("does not start a provider for a pre-interrupted caller", async () => {
    const abort = new AbortController();
    abort.abort();
    let started = false;
    const code = await runHeadless({
      prompt: "never", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG),
      model: "never", signal: abort.signal, outputFormat: "text",
      providerFactory: () => { started = true; return new MockProvider([{ type: "text", content: "never" }]); },
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    expect(started).toBe(false);
  });

  it("rejects malformed deadlines before loading a provider", async () => {
    const io = capture();
    try {
      for (const value of ["0", "-1", "1.5", "9007199254740992", "10ms"]) {
        const code = await runSubcommand.run(["test", "--max-wall-clock-ms", value], {
          ...ctx, loadModel: async () => { throw new Error("must not load"); },
        });
        expect(code).toBe(RUN_EXIT_USAGE);
        expect(io.stderr.join()).toContain("--max-wall-clock-ms");
      }
    } finally {
      io.restore();
    }
  });

  it("shows the deadline flag without starting a run", async () => {
    const io = capture();
    const code = await runSubcommand.run(["--help"], ctx);
    io.restore();
    expect(code).toBe(RUN_EXIT_OK);
    expect(io.stdout.join("")).toBe(`${RUN_USAGE}\n`);
    expect(io.stdout.join("")).toContain("--max-wall-clock-ms");
  });

  it("continues the provider loop after a real shell tool's own timeout", async () => {
    const lines: string[] = [];
    const code = await runHeadless({
      prompt: "run a command that exceeds its local timeout, then report its failure",
      cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG),
      model: "mock",
      provider: new MockProvider([
        { type: "tool_use", name: "shell", input: { command: "sleep 2", timeoutMs: 10 } },
        { type: "text", content: "recovered after the shell timeout" },
      ]),
      mcp: false, outputFormat: "stream-json",
      stdout: (line) => lines.push(line),
    });
    const events = lines.flatMap((line) => {
      const parsed = parseRunStreamLine(line.trim());
      expect(parsed.ok).toBe(true);
      return parsed.ok ? [parsed.value] : [];
    });
    expect(code).toBe(RUN_EXIT_OK);
    expect(events.find((event) => event.type === "run_end")?.data).toMatchObject({
      status: "ok", stopReason: "end_turn", turns: 2, text: "recovered after the shell timeout",
    });
    const toolEnd = events.find((event) => event.type === "tool_end");
    expect(toolEnd?.data.isError).toBe(true);
    expect(toolEnd?.data.output).toContain("timeout after 10ms");
    expect(toolEnd?.data.output).not.toContain("aborted by user");
  });

  it("does not change an ordinary run", async () => {
    const io = capture();
    try {
      const code = await runHeadless({
        prompt: "answer", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG),
        model: "mock", provider: new MockProvider([{ type: "text", content: "ok" }]),
        mcp: false, outputFormat: "text",
      });
      expect(code).toBe(RUN_EXIT_OK);
      expect(io.stdout.join("")).toBe("ok\n");
    } finally {
      io.restore();
    }
  });
});
