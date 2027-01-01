// SPDX-License-Identifier: Apache-2.0
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_EXIT_OK, RUN_EXIT_USAGE } from "../headless-run.js";
import { parseStreamJsonInput, parseStreamJsonInputLine } from "../stream-json-input.js";
import { runSubcommand } from "../subcommands/run.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

afterEach(() => vi.restoreAllMocks());

function captureStdout(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  return out;
}

function captureStderr(): string[] {
  const err: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return err;
}

describe("dirgha run --input-format stream-json", () => {
  it("reads prompts from the message shapes a driver sends", () => {
    expect(parseStreamJsonInputLine('{"text":"hi"}')).toEqual({ kind: "prompt", text: "hi" });
    expect(parseStreamJsonInputLine('{"prompt":"hi"}')).toEqual({ kind: "prompt", text: "hi" });
    expect(parseStreamJsonInputLine('{"role":"user","content":"hi"}')).toEqual({
      kind: "prompt",
      text: "hi",
    });
    expect(
      parseStreamJsonInputLine(
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: "part one " }, { type: "text", text: "part two" }],
          },
        }),
      ),
    ).toEqual({ kind: "prompt", text: "part one part two" });
    expect(parseStreamJsonInputLine('{"type":"end_session"}')).toEqual({ kind: "end" });
    expect(parseStreamJsonInputLine("   ")).toBeNull();
    expect(parseStreamJsonInputLine("not json")).toEqual({
      kind: "invalid",
      message: "line is not valid JSON",
    });
    expect(parseStreamJsonInputLine('{"type":"user"}')).toEqual({
      kind: "invalid",
      message: "no user prompt text in record",
    });
  });

  it("collects prompts up to an end record and reports bad lines", () => {
    const parsed = parseStreamJsonInput(
      [
        '{"text":"one"}',
        "",
        '{"role":"user","content":"two"}',
        '{"type":"end"}',
        '{"text":"after end"}',
      ].join("\n"),
    );
    expect(parsed.prompts).toEqual(["one", "two"]);
    expect(parsed.ended).toBe(true);
    expect(parsed.errors).toEqual([]);

    const bad = parseStreamJsonInput('{"text":"one"}\nnot json');
    expect(bad.prompts).toEqual(["one"]);
    expect(bad.errors).toEqual(["line is not valid JSON"]);
  });

  it("runs each streamed prompt through the headless loop", async () => {
    const out = captureStdout();
    let promptsSeen = 0;
    const code = await runSubcommand.run(
      ["--input-format", "stream-json", "--output-format", "json"],
      {
        cwd: process.cwd(),
        stdin: Readable.from([
          `${JSON.stringify({ type: "user", message: { role: "user", content: "first question" } })}\n`,
          `${JSON.stringify({ role: "user", content: "second question" })}\n`,
          `${JSON.stringify({ type: "end_session" })}\n`,
        ]),
        providerFactory: () => {
          promptsSeen++;
          return new MockProvider([{ type: "text", content: "ok" }]);
        },
      },
    );
    expect(code).toBe(RUN_EXIT_OK);
    expect(promptsSeen).toBe(2);
    const docs = out.join("").trim().split("\n").map((line) => JSON.parse(line));
    expect(docs).toHaveLength(2);
    expect(docs.every((doc) => doc.ok === true)).toBe(true);
  });

  it("rejects a bad --input-format value", async () => {
    const err = captureStderr();
    const code = await runSubcommand.run(["--input-format", "yaml", "hello"], {
      cwd: process.cwd(),
    });
    expect(code).toBe(RUN_EXIT_USAGE);
    expect(err.join("")).toContain("--input-format");
  });

  it("rejects a stream with no prompt records", async () => {
    const err = captureStderr();
    const code = await runSubcommand.run(["--input-format", "stream-json"], {
      cwd: process.cwd(),
      stdin: Readable.from([`${JSON.stringify({ type: "end_session" })}\n`]),
    });
    expect(code).toBe(RUN_EXIT_USAGE);
    expect(err.join("")).toContain("no prompt records");
  });

  it("rejects a stream containing a malformed line", async () => {
    const err = captureStderr();
    const code = await runSubcommand.run(["--input-format", "stream-json"], {
      cwd: process.cwd(),
      stdin: Readable.from(['{"text":"ok"}\nnot json\n']),
    });
    expect(code).toBe(RUN_EXIT_USAGE);
    expect(err.join("")).toContain("not valid JSON");
  });
});
