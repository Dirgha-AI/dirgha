// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../config.js";
import { RUN_EXIT_FAILURE, RUN_EXIT_OK, RUN_EXIT_USAGE, runHeadless } from "../headless-run.js";
import { validateRunResultDocument } from "../run-stream.js";
import { checkStructuredOutput, loadJsonSchemaArgument, validateJsonSchema } from "../json-schema.js";
import { runSubcommand, RUN_USAGE } from "../subcommands/run.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

const schema = {
  type: "object",
  required: ["answer", "confidence"],
  additionalProperties: false,
  properties: {
    answer: { type: "string", minLength: 1 },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
};

afterEach(() => vi.restoreAllMocks());

describe("dirgha run --json-schema", () => {
  it("validates the schema keywords it documents", () => {
    expect(validateJsonSchema(schema, { answer: "42", confidence: 0.9 })).toEqual([]);
    expect(validateJsonSchema(schema, { answer: "42" }).map((v) => v.message)).toContain(
      "missing required property confidence",
    );
    expect(validateJsonSchema(schema, { answer: "42", confidence: 2 }).map((v) => v.message)).toContain(
      "number must be <= 1",
    );
    expect(validateJsonSchema(schema, { answer: "42", confidence: 0.5, extra: true }).length).toBeGreaterThan(0);
    expect(validateJsonSchema({ enum: ["a", "b"] }, "c").length).toBe(1);
    expect(validateJsonSchema({ type: "array", items: { type: "integer" } }, [1, "x"]).length).toBe(1);
  });

  it("checks the final text is JSON matching the schema", () => {
    expect(checkStructuredOutput(schema, JSON.stringify({ answer: "a", confidence: 1 })).ok).toBe(true);
    const bad = checkStructuredOutput(schema, "not json");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.message).toContain("not valid JSON");
  });

  it("reads an inline schema or a schema file", () => {
    expect(loadJsonSchemaArgument(JSON.stringify(schema), process.cwd()).schema).toEqual(schema);
    expect(loadJsonSchemaArgument("no-such-schema-file.json", process.cwd()).error).toContain("cannot read");
    expect(loadJsonSchemaArgument("{bad json", process.cwd()).error).toContain("not valid JSON");
  });

  it("passes the run when the output matches the schema", async () => {
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "say hi",
      cwd: process.cwd(),
      config: structuredClone(DEFAULT_CONFIG),
      model: "mock",
      provider: new MockProvider([
        { type: "text", content: JSON.stringify({ answer: "hi", confidence: 1 }) },
      ]),
      jsonSchema: schema,
      mcp: false,
      outputFormat: "json",
      stdout: (text) => out.push(text),
    });
    expect(code).toBe(RUN_EXIT_OK);
    const doc = JSON.parse(out[0]!);
    expect(validateRunResultDocument(doc).ok).toBe(true);
    expect(doc.ok).toBe(true);
  });

  it("fails the run with a schema error when the output does not match", async () => {
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "say hi",
      cwd: process.cwd(),
      config: structuredClone(DEFAULT_CONFIG),
      model: "mock",
      provider: new MockProvider([{ type: "text", content: JSON.stringify({ answer: "hi" }) }]),
      jsonSchema: schema,
      mcp: false,
      outputFormat: "json",
      stdout: (text) => out.push(text),
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    const doc = JSON.parse(out[0]!);
    expect(doc.ok).toBe(false);
    expect(doc.status).toBe("error");
    expect(doc.error.message).toContain("--json-schema");
    expect(validateRunResultDocument(doc).ok).toBe(true);
  });

  it("rejects an unreadable schema before starting a run", async () => {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
    const code = await runSubcommand.run(["prompt", "--json-schema", "no-such-schema-file.json"], {
      cwd: process.cwd(),
    });
    expect(code).toBe(RUN_EXIT_USAGE);
    expect(stderr.join("")).toContain("--json-schema");
  });

  it("lists the flag in --help", async () => {
    const stdout: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      stdout.push(String(chunk));
      return true;
    });
    const code = await runSubcommand.run(["--help"], { cwd: process.cwd() });
    expect(code).toBe(RUN_EXIT_OK);
    expect(stdout.join("")).toBe(`${RUN_USAGE}\n`);
    expect(stdout.join("")).toContain("--json-schema");
  });
});
