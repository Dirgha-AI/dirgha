import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { runHeadless } from "../headless-run.js";
import { createSessionStore } from "../../context/session.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

describe("dirgha run --title", () => {
  it("names the saved session so resume can find it", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirgha-run-title-"));
    const saved = {
      sessions: process.env.DIRGHA_SESSIONS_DIR,
      audit: process.env.DIRGHA_AUDIT_DIR,
    };
    process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
    process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
    try {
      const code = await runHeadless({
        prompt: "ship the fix",
        cwd: home,
        config: structuredClone(DEFAULT_CONFIG),
        model: "mock-model",
        mcp: false,
        outputFormat: "text",
        title: "  deploy window fixes  ",
        provider: new MockProvider([{ type: "text", content: "done" }]),
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(0);
      const [summary] = await createSessionStore().listSummaries(1);
      expect(summary?.title).toBe("deploy window fixes");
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
