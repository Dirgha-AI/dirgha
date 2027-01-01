import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSubcommand } from "../subcommands/run.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import type { StreamRequest } from "../../kernel/types.js";

class RequestRecorder extends MockProvider {
  readonly seen: StreamRequest[] = [];
  async *stream(req: StreamRequest) {
    this.seen.push(req);
    yield* super.stream(req);
  }
}

const AGENT_FILE = `---
name: triager
description: Read-only triage agent
tools: [fs_read, search_grep]
---
You triage incoming reports and never edit files.
`;

describe("dirgha run --agent", () => {
  it("applies the named agent's tools and prompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirgha-run-agent-"));
    const saved = {
      sessions: process.env.DIRGHA_SESSIONS_DIR,
      audit: process.env.DIRGHA_AUDIT_DIR,
    };
    process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
    process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      mkdirSync(join(home, ".dirgha", "agents"), { recursive: true });
      writeFileSync(join(home, ".dirgha", "agents", "triager.md"), AGENT_FILE, "utf8");
      const provider = new RequestRecorder([{ type: "text", content: "ok" }]);
      const code = await runSubcommand.run(["triage this", "--agent", "triager"], {
        cwd: home,
        providerFactory: () => provider,
      });
      expect(code).toBe(0);
      const request = provider.seen[0];
      expect(request).toBeDefined();
      const toolNames = (request!.tools ?? []).map((tool) => tool.name).sort();
      expect(toolNames).toEqual(["fs_read", "search_grep"]);
      expect(request!.messages[0]?.role).toBe("system");
      expect(String(request!.messages[0]?.content)).toContain("never edit files");
    } finally {
      vi.restoreAllMocks();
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

  it("rejects an unknown agent before any run starts", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const code = await runSubcommand.run(["hello", "--agent", "nobody"], {
      cwd: process.cwd(),
    });
    const message = err.mock.calls.map((call) => String(call[0])).join("");
    err.mockRestore();
    expect(code).toBe(2);
    expect(message).toContain('unknown agent "nobody"');
  });
});
