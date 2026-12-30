import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { runHeadless } from "../headless-run.js";
import { createSessionStore } from "../../context/session.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

describe("run persists its transcript", () => {
  it("stores the conversation so the session can be resumed", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirgha-run-session-"));
    const saved = {
      sessions: process.env.DIRGHA_SESSIONS_DIR,
      audit: process.env.DIRGHA_AUDIT_DIR,
    };
    process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
    process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
    try {
      const out: string[] = [];
      const code = await runHeadless({
        prompt: "remember this sentence",
        cwd: home,
        config: structuredClone(DEFAULT_CONFIG),
        model: "mock-model",
        mcp: false,
        outputFormat: "stream-json",
        provider: new MockProvider([{ type: "text", content: "noted" }]),
        stdout: (chunk) => out.push(chunk),
        stderr: () => {},
      });
      expect(code).toBe(0);
      const events = out
        .join("")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { type: string; data: { sessionId?: string } });
      const sessionId = events.find((e) => e.type === "run_start")?.data.sessionId;
      expect(sessionId).toBeTruthy();
      const session = await createSessionStore().open(sessionId!);
      expect(session).toBeDefined();
      const messages = await session!.messages();
      expect(messages.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(messages)).toContain("noted");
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
