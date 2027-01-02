import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { runHeadless } from "../headless-run.js";
import { parseRunStreamLine, type RunStreamEvent } from "../run-stream.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import type { AgentEvent, StreamRequest } from "../../kernel/types.js";

class ThinkingProvider extends MockProvider {
  override supportsThinking(): boolean {
    return true;
  }
  override async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    yield { type: "thinking_start" };
    yield { type: "thinking_delta", delta: "weigh the two options" };
    yield { type: "thinking_end" };
    yield* super.stream(req);
  }
}

async function run(showThinking: boolean, outputFormat: "text" | "stream-json") {
  const home = mkdtempSync(join(tmpdir(), "dirgha-run-thinking-"));
  const saved = {
    sessions: process.env.DIRGHA_SESSIONS_DIR,
    audit: process.env.DIRGHA_AUDIT_DIR,
  };
  process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
  process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
  let stdout = "";
  let stderr = "";
  try {
    const provider = new ThinkingProvider([{ type: "text", content: "ok" }]);
    const code = await runHeadless({
      prompt: "think",
      cwd: home,
      config: structuredClone(DEFAULT_CONFIG),
      model: "mock-model",
      mcp: false,
      outputFormat,
      ...(showThinking ? { showThinking: true } : {}),
      provider,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    return { code, stdout, stderr };
  } finally {
    for (const [key, value] of [
      ["DIRGHA_SESSIONS_DIR", saved.sessions],
      ["DIRGHA_AUDIT_DIR", saved.audit],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

describe("dirgha run --thinking", () => {
  it("hides thinking blocks by default", async () => {
    const { code, stdout, stderr } = await run(false, "text");
    expect(code).toBe(0);
    expect(stdout).toContain("ok");
    expect(stderr).not.toContain("weigh the two options");
  });

  it("prints thinking blocks to stderr in text mode and keeps stdout clean", async () => {
    const { code, stdout, stderr } = await run(true, "text");
    expect(code).toBe(0);
    expect(stderr).toContain("weigh the two options");
    expect(stdout).toContain("ok");
    expect(stdout).not.toContain("weigh the two options");
  });

  it("emits thinking_delta events in stream-json mode", async () => {
    const { code, stdout } = await run(true, "stream-json");
    expect(code).toBe(0);
    const events = stdout
      .trim()
      .split("\n")
      .map((line) => parseRunStreamLine(line))
      .filter((r) => r.ok)
      .map((r) => r.value as RunStreamEvent);
    const thinking = events.filter((event) => event.type === "thinking_delta");
    expect(thinking.map((event) => event.data.delta).join("")).toBe("weigh the two options");
  });
});
