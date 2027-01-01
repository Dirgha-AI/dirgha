import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { runHeadless } from "../headless-run.js";
import { runSubcommand } from "../subcommands/run.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import type { StreamRequest } from "../../kernel/types.js";

class EffortRecorder extends MockProvider {
  readonly seen: Array<string | undefined> = [];
  async *stream(req: StreamRequest) {
    this.seen.push(req.thinking);
    yield* super.stream(req);
  }
}

describe("dirgha run --reasoning", () => {
  it("passes the reasoning effort to the provider request", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirgha-run-reasoning-"));
    const saved = {
      sessions: process.env.DIRGHA_SESSIONS_DIR,
      audit: process.env.DIRGHA_AUDIT_DIR,
    };
    process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
    process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
    try {
      const provider = new EffortRecorder([{ type: "text", content: "ok" }]);
      const code = await runHeadless({
        prompt: "think hard",
        cwd: home,
        config: structuredClone(DEFAULT_CONFIG),
        model: "mock-model",
        mcp: false,
        outputFormat: "text",
        thinking: "high",
        provider,
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(provider.seen[0]).toBe("high");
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

  it("rejects an unknown reasoning level before any run starts", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const code = await runSubcommand.run(["hello", "--reasoning", "ultra"], {
      cwd: process.cwd(),
    });
    const message = err.mock.calls.map((call) => String(call[0])).join("");
    err.mockRestore();
    expect(code).toBe(2);
    expect(message).toContain("invalid --reasoning");
  });
});
