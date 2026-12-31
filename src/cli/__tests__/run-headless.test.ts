import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GUARD_DECISION_RECEIPT_KIND,
  verifyDecisionLogText,
} from "../../safety/guard/index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";
import { DEFAULT_CONFIG, type DirghaConfig } from "../config.js";
import {
  RUN_EXIT_FAILURE,
  RUN_EXIT_HOOK_BLOCKED,
  RUN_EXIT_MAX_TURNS,
  RUN_EXIT_OK,
  runHeadless,
  writeRunFailure,
} from "../headless-run.js";
import {
  RUN_STREAM_JSON_SCHEMA,
  RUN_STREAM_VERSION,
  encodeRunStreamEvent,
  parseRunStreamLine,
  validateRunResultDocument,
  validateRunStreamEvent,
  type RunStreamEvent,
} from "../run-stream.js";
import { runSubcommand } from "../subcommands/run.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import type { Provider } from "../../kernel/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "..", "..", "hooks", "__tests__", "fixtures");
const failHook = join(fixtures, "hook-fail.mjs");
const okHook = join(fixtures, "hook-ok.mjs");
const timeoutHook = join(fixtures, "hook-timeout.mjs");
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-run-"));
  roots.push(dir);
  return dir;
}

function makeConfig(hooks?: DirghaConfig["hooks"]): DirghaConfig {
  const cfg = structuredClone(DEFAULT_CONFIG);
  if (hooks) cfg.hooks = hooks;
  return cfg;
}

function hookCmd(script: string, extra?: string): string {
  return `${process.execPath} ${script}${extra ? ` ${extra}` : ""}`;
}

async function runAndCapture(opts: {
  config?: DirghaConfig;
  provider?: Provider;
  providerFactory?: (model: string) => Provider;
  outputFormat?: "text" | "json" | "stream-json";
  prompt?: string;
  cwd?: string;
  maxTurns?: number;
  audit?: (entry: Record<string, unknown>) => void;
  mcp?: boolean;
}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runHeadless({
    prompt: opts.prompt ?? "say hello",
    cwd: opts.cwd ?? process.cwd(),
    config: opts.config ?? makeConfig(),
    model: "mock-model",
    mcp: opts.mcp ?? false,
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.providerFactory ? { providerFactory: opts.providerFactory } : {}),
    ...(opts.outputFormat ? { outputFormat: opts.outputFormat } : {}),
    ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
    ...(opts.audit
      ? {
          audit: (entry: Record<string, unknown>) => {
            opts.audit?.(entry);
          },
        }
      : {}),
    stdout: (chunk) => out.push(chunk),
    stderr: (chunk) => err.push(chunk),
  });
  return { code, out: out.join(""), err: err.join("") };
}

function parseJsonl(text: string): RunStreamEvent[] {
  const events: RunStreamEvent[] = [];
  const lines = text.split("\n").filter((l) => l.length > 0);
  for (const line of lines) {
    const parsed = parseRunStreamLine(line);
    expect(parsed.ok, parsed.ok ? "" : parsed.errors.join("; ")).toBe(true);
    if (parsed.ok) events.push(parsed.value);
  }
  return events;
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("run stream schema", () => {
  it("validates good events and rejects malformed ones", () => {
    const good = {
      v: RUN_STREAM_VERSION,
      seq: 0,
      ts: new Date().toISOString(),
      type: "run_start",
      data: {
        sessionId: "s1",
        model: "m1",
        cwd: "/tmp",
        mode: "act",
        maxTurns: 4,
      },
    };
    const checked = validateRunStreamEvent(good);
    expect(checked.ok).toBe(true);
    expect(encodeRunStreamEvent(good)).toContain('"type":"run_start"');

    expect(validateRunStreamEvent({ ...good, v: 2 }).ok).toBe(false);
    expect(validateRunStreamEvent({ ...good, seq: -1 }).ok).toBe(false);
    expect(validateRunStreamEvent({ ...good, type: "bogus" }).ok).toBe(false);
    expect(
      validateRunStreamEvent({ ...good, data: { ...good.data, maxTurns: 0 } })
        .ok,
    ).toBe(false);
    expect(() => encodeRunStreamEvent({ ...good, type: "bogus" })).toThrow(
      /invalid run stream event/,
    );
    expect(parseRunStreamLine("{not json").ok).toBe(false);

    // Exported JSON Schema pins the envelope keys and event type enum.
    expect(RUN_STREAM_JSON_SCHEMA.required).toEqual([
      "v",
      "seq",
      "ts",
      "type",
      "data",
    ]);
    expect(RUN_STREAM_JSON_SCHEMA.properties.type.enum).toContain("run_end");
  });
});

describe("dirgha run headless contract", () => {
  it("records and signs Guard decisions through the default product guard log", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "notes.txt"), "hello\n", "utf8");
    const identityDir = tempDir();
    const guardLogPath = join(tempDir(), "guard-decisions.jsonl");
    const keyId = "run-headless-guard-test";
    const seed = Buffer.alloc(32, 0x5c);
    const publicKey = toPublicKeyObject(toPrivateKeyObject(seed));
    writeFileSync(
      join(identityDir, "private-keys.json"),
      JSON.stringify({
        schema: "dirgha.identity.private-keys/v1",
        keys: {
          [keyId]: {
            private_key: seed.toString("base64"),
            created_at: "2026-12-19T00:00:00Z",
          },
        },
      }),
      "utf8",
    );
    const prevIdentity = process.env.DIRGHA_IDENTITY_DIR;
    const prevGuardLog = process.env.DIRGHA_GUARD_LOG;
    process.env.DIRGHA_IDENTITY_DIR = identityDir;
    process.env.DIRGHA_GUARD_LOG = guardLogPath;
    try {
      const { code, err } = await runAndCapture({
        cwd,
        provider: new MockProvider([
          { type: "tool_use", name: "fs_read", input: { path: "notes.txt" } },
          { type: "text", content: "read it" },
        ]),
        outputFormat: "json",
      });
      expect(code).toBe(RUN_EXIT_OK);
      expect(err).toBe("");
      expect(existsSync(guardLogPath)).toBe(true);
      const lines = readFileSync(guardLogPath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]!);
      expect(record).toMatchObject({
        tool: "fs_read",
        action: "read",
        effect: "allow",
        receipt: { kind: GUARD_DECISION_RECEIPT_KIND, key_id: keyId },
      });
      const store = new TrustStore();
      store.addKey(keyId, publicKeyRawBytes(publicKey));
      expect(
        verifyDecisionLogText(readFileSync(guardLogPath, "utf8"), {
          keyResolver: store.resolver(),
        }),
      ).toMatchObject({ valid: true, count: 1 });
    } finally {
      if (prevIdentity === undefined) delete process.env.DIRGHA_IDENTITY_DIR;
      else process.env.DIRGHA_IDENTITY_DIR = prevIdentity;
      if (prevGuardLog === undefined) delete process.env.DIRGHA_GUARD_LOG;
      else process.env.DIRGHA_GUARD_LOG = prevGuardLog;
    }
  });

  it("writes unsigned default Guard records when no signing identity exists", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "notes.txt"), "hello\n", "utf8");
    const identityDir = tempDir();
    const guardLogPath = join(tempDir(), "guard-decisions.jsonl");
    const prevIdentity = process.env.DIRGHA_IDENTITY_DIR;
    const prevGuardLog = process.env.DIRGHA_GUARD_LOG;
    process.env.DIRGHA_IDENTITY_DIR = identityDir;
    process.env.DIRGHA_GUARD_LOG = guardLogPath;
    try {
      const { code, err } = await runAndCapture({
        cwd,
        provider: new MockProvider([
          { type: "tool_use", name: "fs_read", input: { path: "notes.txt" } },
          { type: "text", content: "read it" },
        ]),
        outputFormat: "json",
      });
      expect(code).toBe(RUN_EXIT_OK);
      expect(err).toBe("");
      const lines = readFileSync(guardLogPath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]!);
      expect(record).toMatchObject({
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
      expect(record.receipt).toBeUndefined();
    } finally {
      if (prevIdentity === undefined) delete process.env.DIRGHA_IDENTITY_DIR;
      else process.env.DIRGHA_IDENTITY_DIR = prevIdentity;
      if (prevGuardLog === undefined) delete process.env.DIRGHA_GUARD_LOG;
      else process.env.DIRGHA_GUARD_LOG = prevGuardLog;
    }
  });

  it("fails closed when the default signing identity is malformed", async () => {
    const identityDir = tempDir();
    writeFileSync(
      join(identityDir, "private-keys.json"),
      JSON.stringify({ schema: "wrong", keys: {} }),
      "utf8",
    );
    const guardLogPath = join(tempDir(), "guard-decisions.jsonl");
    const prevIdentity = process.env.DIRGHA_IDENTITY_DIR;
    const prevGuardLog = process.env.DIRGHA_GUARD_LOG;
    process.env.DIRGHA_IDENTITY_DIR = identityDir;
    process.env.DIRGHA_GUARD_LOG = guardLogPath;
    try {
      const { code, out, err } = await runAndCapture({
        cwd: tempDir(),
        provider: new MockProvider([{ type: "text", content: "never" }]),
        outputFormat: "stream-json",
      });
      expect(code).toBe(RUN_EXIT_FAILURE);
      expect(err).toBe("");
      const events = parseJsonl(out);
      expect(events.map((e) => e.type)).toEqual([
        "run_start",
        "error",
        "run_end",
      ]);
      const errorEvent = events[1];
      if (errorEvent.type === "error") {
        expect(errorEvent.data).toMatchObject({
          reason: "guard",
          message: expect.stringContaining("invalid private-keys.json schema"),
        });
      }
      const end = events[2];
      if (end.type === "run_end") {
        expect(end.data).toMatchObject({
          status: "error",
          stopReason: "error",
          exitCode: RUN_EXIT_FAILURE,
        });
      }
      expect(existsSync(guardLogPath)).toBe(false);
    } finally {
      if (prevIdentity === undefined) delete process.env.DIRGHA_IDENTITY_DIR;
      else process.env.DIRGHA_IDENTITY_DIR = prevIdentity;
      if (prevGuardLog === undefined) delete process.env.DIRGHA_GUARD_LOG;
      else process.env.DIRGHA_GUARD_LOG = prevGuardLog;
    }
  });

  it("stream-json emits a schema-valid JSONL smoke stream", async () => {
    const { code, out, err } = await runAndCapture({
      provider: new MockProvider([{ type: "text", content: "hello" }]),
      outputFormat: "stream-json",
    });
    expect(code).toBe(RUN_EXIT_OK);
    expect(err).toBe("");
    const events = parseJsonl(out);
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events[0].type).toBe("run_start");
    expect(events[events.length - 1].type).toBe("run_end");
    // seq is contiguous from 0 and every line matches the exported schema shape.
    events.forEach((ev, idx) => {
      expect(ev.seq).toBe(idx);
      expect(ev.v).toBe(RUN_STREAM_VERSION);
      expect(typeof ev.ts).toBe("string");
      expect(RUN_STREAM_JSON_SCHEMA.properties.type.enum).toContain(ev.type);
    });
    const types = events.map((e) => e.type);
    expect(types).toContain("agent_start");
    expect(types).toContain("turn_start");
    expect(types).toContain("text_delta");
    expect(types).toContain("turn_end");
    expect(types).toContain("usage");
    const delta = events.find((e) => e.type === "text_delta");
    expect(delta?.data).toEqual({ delta: "hello" });
    const end = events[events.length - 1];
    expect(end.type).toBe("run_end");
    if (end.type === "run_end") {
      expect(end.data.status).toBe("ok");
      expect(end.data.exitCode).toBe(0);
      expect(end.data.text).toBe("hello");
    }
  });

  it("json emits one validated result document; text emits plain text", async () => {
    const jsonRun = await runAndCapture({
      provider: new MockProvider([{ type: "text", content: "json answer" }]),
      outputFormat: "json",
    });
    expect(jsonRun.code).toBe(RUN_EXIT_OK);
    expect(jsonRun.out.trim().split("\n")).toHaveLength(1);
    const doc = JSON.parse(jsonRun.out);
    const checked = validateRunResultDocument(doc);
    expect(checked.ok, checked.ok ? "" : checked.errors.join("; ")).toBe(true);
    expect(doc).toMatchObject({
      v: 1,
      ok: true,
      status: "ok",
      text: "json answer",
      stopReason: "end_turn",
    });

    const textRun = await runAndCapture({
      provider: new MockProvider([{ type: "text", content: "plain answer" }]),
      outputFormat: "text",
    });
    expect(textRun.code).toBe(RUN_EXIT_OK);
    expect(textRun.out).toBe("plain answer\n");
  });

  it("uses stable exit codes: provider failure 3 and max_turns 75", async () => {
    const failed = await runAndCapture({
      providerFactory: () => {
        throw new Error("missing API key");
      },
      outputFormat: "stream-json",
    });
    expect(failed.code).toBe(RUN_EXIT_FAILURE);
    const failEvents = parseJsonl(failed.out);
    expect(failEvents.map((e) => e.type)).toEqual(["run_start", "error", "run_end"]);
    const failEnd = failEvents[2];
    if (failEnd.type === "run_end") {
      expect(failEnd.data).toMatchObject({
        status: "error",
        exitCode: RUN_EXIT_FAILURE,
      });
    }

    const maxed = await runAndCapture({
      provider: new MockProvider([
        { type: "tool_use", name: "fs_ls", input: { path: "." } },
      ]),
      outputFormat: "json",
      maxTurns: 1,
    });
    expect(maxed.code).toBe(RUN_EXIT_MAX_TURNS);
    const maxDoc = JSON.parse(maxed.out);
    expect(maxDoc).toMatchObject({
      ok: false,
      status: "max_turns",
      error: { code: "MAX_TURNS" },
    });
    expect(validateRunResultDocument(maxDoc).ok).toBe(true);

    // A final answer on the last allowed turn is a completed run.
    const answered = await runAndCapture({
      provider: new MockProvider([{ type: "text", content: "final answer" }]),
      outputFormat: "json",
      maxTurns: 1,
    });
    expect(answered.code).toBe(RUN_EXIT_OK);
    expect(JSON.parse(answered.out)).toMatchObject({
      ok: true,
      status: "ok",
      text: "final answer",
    });
  });

  it("fails closed on session_start hook failure (exit 4) and emits valid stream", async () => {
    const audits: Array<Record<string, unknown>> = [];
    const config = makeConfig({
      session_start: [{ command: hookCmd(failHook), timeout: 5_000 }],
    });
    const { code, out, err } = await runAndCapture({
      config,
      provider: new MockProvider([{ type: "text", content: "never" }]),
      outputFormat: "stream-json",
      audit: (entry) => audits.push(entry),
    });
    expect(code).toBe(RUN_EXIT_HOOK_BLOCKED);
    const events = parseJsonl(out);
    expect(events.map((e) => e.type)).toEqual(["run_start", "error", "run_end"]);
    const end = events[2];
    if (end.type === "run_end") {
      expect(end.data).toMatchObject({
        status: "hook_blocked",
        stopReason: "hook_blocked",
        exitCode: RUN_EXIT_HOOK_BLOCKED,
      });
    }
    expect(err).toContain("policy=fail_closed");
    expect(audits.some((a) => a.kind === "hook" && a.outcome === "blocked")).toBe(
      true,
    );
  });

  it("fails closed on pre_tool hook failure: tool is not executed, exit 4", async () => {
    const cwd = tempDir();
    const log = join(tempDir(), "pre.log");
    const audits: Array<Record<string, unknown>> = [];
    const config = makeConfig({
      pre_tool: [
        { command: hookCmd(failHook, log), timeout: 5_000 },
      ],
    });
    const provider = new MockProvider([
      {
        type: "tool_use",
        name: "fs_write",
        input: { path: "blocked.txt", content: "must not write" },
      },
      { type: "text", content: "done" },
    ]);
    const { code, out } = await runAndCapture({
      config,
      provider,
      outputFormat: "stream-json",
      cwd,
      audit: (entry) => audits.push(entry),
    });
    expect(code).toBe(RUN_EXIT_HOOK_BLOCKED);
    expect(existsSync(join(cwd, "blocked.txt"))).toBe(false);
    const events = parseJsonl(out);
    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd).toBeDefined();
    if (toolEnd?.type === "tool_end") {
      expect(toolEnd.data.isError).toBe(true);
      expect(toolEnd.data.output).toContain("hook pre_tool failed");
      expect(toolEnd.data.output).toContain("fixture hook failure boom");
    }
    const end = events[events.length - 1];
    if (end.type === "run_end") {
      expect(end.data.status).toBe("hook_blocked");
      expect(end.data.exitCode).toBe(RUN_EXIT_HOOK_BLOCKED);
    }
    expect(audits.some((a) => a.kind === "hook" && a.outcome === "blocked")).toBe(
      true,
    );
  });

  it("times out a hanging pre_tool hook and blocks the tool (exit 4)", async () => {
    const cwd = tempDir();
    const config = makeConfig({
      pre_tool: [{ command: hookCmd(timeoutHook), timeout: 120 }],
    });
    const provider = new MockProvider([
      {
        type: "tool_use",
        name: "fs_write",
        input: { path: "timeout.txt", content: "nope" },
      },
      { type: "text", content: "after timeout" },
    ]);
    const { code, out } = await runAndCapture({
      config,
      provider,
      outputFormat: "json",
      cwd,
    });
    expect(code).toBe(RUN_EXIT_HOOK_BLOCKED);
    expect(existsSync(join(cwd, "timeout.txt"))).toBe(false);
    const doc = JSON.parse(out);
    expect(doc.status).toBe("hook_blocked");
    expect(doc.error.code).toBe("HOOK_BLOCKED");
  });

  it("runs successful pre_tool/post_tool/session hooks with JSON payloads", async () => {
    const cwd = tempDir();
    const log = join(tempDir(), "all.log");
    const config = makeConfig({
      session_start: [{ command: hookCmd(okHook, log), timeout: 5_000 }],
      session_end: [{ command: hookCmd(okHook, log), timeout: 5_000 }],
      pre_tool: [{ command: hookCmd(okHook, log), timeout: 5_000 }],
      post_tool: [{ command: hookCmd(okHook, log), timeout: 5_000 }],
      turn_end: [{ command: hookCmd(okHook, log), timeout: 5_000 }],
    });
    const provider = new MockProvider([
      { type: "tool_use", name: "fs_write", input: { path: "ok.txt", content: "hi" } },
      { type: "text", content: "wrote it" },
    ]);
    const { code, out } = await runAndCapture({
      config,
      provider,
      outputFormat: "stream-json",
      cwd,
    });
    expect(code).toBe(RUN_EXIT_OK);
    expect(existsSync(join(cwd, "ok.txt"))).toBe(true);
    const events = parseJsonl(out);
    const end = events[events.length - 1];
    if (end.type === "run_end") expect(end.data.status).toBe("ok");
    const lines = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const seen = lines.map((l) => l.event);
    expect(seen).toContain("session_start");
    expect(seen).toContain("pre_tool");
    expect(seen).toContain("post_tool");
    expect(seen).toContain("turn_end");
    expect(seen).toContain("session_end");
  });

  it("writeRunFailure emits schema-valid JSON for setup failures", () => {
    const out: string[] = [];
    const code = writeRunFailure({
      format: "json",
      model: "mock-model",
      code: "CONFIG_LOAD_FAILED",
      message: "bad config",
      stdout: (chunk) => out.push(chunk),
      stderr: () => {},
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    const doc = JSON.parse(out.join(""));
    expect(doc).toMatchObject({
      ok: false,
      status: "error",
      error: { code: "CONFIG_LOAD_FAILED", message: "bad config" },
    });
    expect(validateRunResultDocument(doc).ok).toBe(true);
  });
});

describe("dirgha run headless error and usage reporting", () => {
  it("surfaces the provider error detail in --output-format json", async () => {
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "hi",
      cwd: tempDir(),
      config: makeConfig(),
      model: "mock-model",
      mcp: false,
      outputFormat: "json",
      provider: new MockProvider([
        // A timeout is retried once by the classifier; the second error ends the run.
        { type: "error", message: "provider timed out after 90000ms" },
        { type: "error", message: "provider timed out after 90000ms" },
      ]),
      stdout: (chunk) => out.push(chunk),
      stderr: () => {},
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    const doc = JSON.parse(out.join(""));
    expect(doc.ok).toBe(false);
    expect(doc.status).toBe("error");
    expect(doc.error.code).toBe("RUN_FAILED");
    expect(doc.error.message).toContain("provider timed out after 90000ms");
  });

  it("writes one validated result document when provider setup fails in json mode", async () => {
    const { code, out, err } = await runAndCapture({
      providerFactory: () => {
        throw new Error("missing API key for provider");
      },
      outputFormat: "json",
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    expect(err).toBe("");
    const lines = out.trim().split("\n");
    expect(lines).toHaveLength(1);
    const doc = JSON.parse(lines[0]!);
    expect(validateRunResultDocument(doc).ok).toBe(true);
    expect(doc).toMatchObject({
      v: 1,
      ok: false,
      status: "error",
      stopReason: "error",
      turns: 0,
      text: "",
      error: { code: "RUN_FAILED" },
    });
    expect(doc.error.message).toContain("missing API key for provider");
  });

  it("writes one validated result document when session_start blocks in json mode", async () => {
    const config = makeConfig({
      session_start: [{ command: hookCmd(failHook), timeout: 5_000 }],
    });
    const { code, out } = await runAndCapture({
      config,
      provider: new MockProvider([{ type: "text", content: "never" }]),
      outputFormat: "json",
    });
    expect(code).toBe(RUN_EXIT_HOOK_BLOCKED);
    const lines = out.trim().split("\n");
    expect(lines).toHaveLength(1);
    const doc = JSON.parse(lines[0]!);
    expect(validateRunResultDocument(doc).ok).toBe(true);
    expect(doc).toMatchObject({
      v: 1,
      ok: false,
      status: "hook_blocked",
      stopReason: "hook_blocked",
      turns: 0,
      text: "",
      error: { code: "HOOK_BLOCKED" },
    });
    expect(doc.error.message).toContain("session_start failed");
  });

  it("treats a loop stop with no assistant text as an error", async () => {
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "hi",
      cwd: tempDir(),
      config: makeConfig(),
      model: "mock-model",
      mcp: false,
      outputFormat: "json",
      loopGuard: { maxRepeatedToolCalls: 2 },
      provider: new MockProvider([
        { type: "tool_use", name: "fs_read", input: { path: "missing.txt" } },
        { type: "tool_use", name: "fs_read", input: { path: "missing.txt" } },
        { type: "tool_use", name: "fs_read", input: { path: "missing.txt" } },
      ]),
      stdout: (chunk) => out.push(chunk),
      stderr: () => {},
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    const doc = JSON.parse(out.join(""));
    expect(doc.ok).toBe(false);
    expect(doc.status).toBe("error");
    expect(doc.stopReason).toBe("loop");
    expect(doc.text).toBe("");
    expect(doc.error.code).toBe("EMPTY_OUTPUT");
    expect(doc.error.message).toContain("no assistant text");
  });

  it("records headless usage in the session store, step ledger and audit log", async () => {
    const home = tempDir();
    const saved = {
      sessions: process.env.DIRGHA_SESSIONS_DIR,
      audit: process.env.DIRGHA_AUDIT_DIR,
    };
    process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
    process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
    try {
      const audits: Array<Record<string, unknown>> = [];
      const out: string[] = [];
      const code = await runHeadless({
        prompt: "hi",
        cwd: tempDir(),
        config: makeConfig(),
        model: "mock-model",
        mcp: false,
        outputFormat: "json",
        provider: new MockProvider([{ type: "text", content: "hello" }]),
        audit: (entry) => {
          audits.push(entry);
        },
        stdout: (chunk) => out.push(chunk),
        stderr: () => {},
      });
      expect(code).toBe(RUN_EXIT_OK);
      const doc = JSON.parse(out.join(""));
      expect(doc.usage.inputTokens).toBe(1);
      const sessionFiles = readdirSync(join(home, "sessions")).filter((f) =>
        f.endsWith(".jsonl"),
      );
      expect(sessionFiles).toHaveLength(1);
      const sessionText = readFileSync(join(home, "sessions", sessionFiles[0]!), "utf8");
      expect(sessionText).toContain('"type":"usage"');
      const ledger = readFileSync(join(homedir(), ".dirgha", "cost-ledger.jsonl"), "utf8");
      expect(ledger).toContain("mock-model");
      const turnEnd = audits.find((a) => a.kind === "turn-end");
      expect(turnEnd).toMatchObject({ kind: "turn-end", model: "mock-model" });
      expect((turnEnd?.usage as { inputTokens?: number } | undefined)?.inputTokens).toBe(1);
    } finally {
      for (const [key, value] of [
        ["DIRGHA_SESSIONS_DIR", saved.sessions],
        ["DIRGHA_AUDIT_DIR", saved.audit],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("does not throw or change the exit code when a usage write rejects", async () => {
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "hi",
      cwd: tempDir(),
      config: makeConfig(),
      model: "mock-model",
      mcp: false,
      outputFormat: "json",
      provider: new MockProvider([{ type: "text", content: "hello" }]),
      audit: () => {
        throw new Error("disk full");
      },
      stdout: (chunk) => out.push(chunk),
      stderr: () => {},
    });
    expect(code).toBe(RUN_EXIT_OK);
    expect(JSON.parse(out.join("")).ok).toBe(true);
  });

  it("does not hang when a usage write never settles", async () => {
    const out: string[] = [];
    const started = Date.now();
    const code = await runHeadless({
      prompt: "hi",
      cwd: tempDir(),
      config: makeConfig(),
      model: "mock-model",
      mcp: false,
      outputFormat: "json",
      provider: new MockProvider([{ type: "text", content: "hello" }]),
      audit: () => new Promise<void>(() => {}),
      stdout: (chunk) => out.push(chunk),
      stderr: () => {},
    });
    expect(code).toBe(RUN_EXIT_OK);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(JSON.parse(out.join("")).ok).toBe(true);
  });
});

describe("dirgha run subcommand usage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function captureRun(argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
    const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });
    try {
      const code = await runSubcommand.run(argv, { cwd: process.cwd() });

      return { code, out: out.join(""), err: err.join("") };
    } finally {
      so.mockRestore();
      se.mockRestore();
    }
  }

  it("--help exits 0 with usage", async () => {
    const { code, out } = await captureRun(["--help"]);
    expect(code).toBe(0);
    expect(out).toContain('usage: dirgha run "<prompt>"');
    expect(out).toContain("--output-format <text|json|stream-json>");
  });

  it.each([
    ["--config", "x"],
    ["--environment", "checkout"],
    ["--session-id", "session"],
    ["--mcp"],
    ["--reprepare"],
    ["-e", "checkout"],
    ["-i", "ENG-42"],
  ])("rejects Linear-only option %s instead of consuming the run prompt", async (...option) => {
    const { code, out, err } = await captureRun([...option, "prompt"]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("unknown option(s)");
  });

  it("usage errors exit 2", async () => {
    expect((await captureRun([])).code).toBe(2);
    expect((await captureRun(["--output-format", "yaml", "hi"])).code).toBe(2);
    expect((await captureRun(["--bogus", "hi"])).code).toBe(2);
    expect((await captureRun(["--max-turns", "0", "hi"])).code).toBe(2);
    expect((await captureRun(["--mode", "nope", "hi"])).code).toBe(2);
  });
});
