/**
 * Regression: `dirgha run` must pass the error classifier into the agent loop
 * so a retryable provider timeout is retried instead of ending the run.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { runHeadless } from "../headless-run.js";
import type { AgentEvent, Provider } from "../../kernel/types.js";

describe("run retries a timed-out provider turn", () => {
  it("retries once and returns the answer", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirgha-headless-timeout-"));
    const saved = { sessions: process.env.DIRGHA_SESSIONS_DIR, audit: process.env.DIRGHA_AUDIT_DIR };
    process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
    process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
    let calls = 0;
    const provider: Provider = {
      id: "mock",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream(): AsyncIterable<AgentEvent> {
        calls += 1;
        if (calls === 1) throw new Error("Request timed out after 1200ms");
        yield { type: "text_start" };
        yield { type: "text_delta", delta: "recovered answer" };
        yield { type: "text_end" };
        yield { type: "usage", inputTokens: 3, outputTokens: 2 };
      },
    };
    try {
      const out: string[] = [];
      const code = await runHeadless({
        prompt: "say hello",
        cwd: home,
        config: structuredClone(DEFAULT_CONFIG),
        model: "mock-model",
        mcp: false,
        outputFormat: "stream-json",
        provider,
        stdout: (chunk) => out.push(chunk),
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(calls).toBe(2);
      expect(out.join("")).toContain("recovered answer");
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
  });
});
