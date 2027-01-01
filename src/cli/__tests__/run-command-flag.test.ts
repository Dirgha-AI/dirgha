// SPDX-License-Identifier: Apache-2.0
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUN_EXIT_OK, RUN_EXIT_USAGE } from "../headless-run.js";
import { runSubcommand } from "../subcommands/run.js";
import { validateRunResultDocument } from "../run-stream.js";
import type { AgentEvent, Provider, StreamRequest } from "../../kernel/types.js";

class CaptureProvider implements Provider {
  readonly id = "capture";
  requests: StreamRequest[] = [];
  supportsTools(): boolean {
    return true;
  }
  supportsThinking(): boolean {
    return false;
  }
  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    this.requests.push(req);
    yield { type: "text_start" };
    yield { type: "text_delta", delta: "done" };
    yield { type: "text_end" };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-run-command-"));
  roots.push(dir);
  return dir;
}

function savedCommand(cwd: string, name: string, fileText: string): void {
  const dir = join(cwd, ".dirgha", "commands");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), fileText);
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("dirgha run --command", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runCli(argv: string[], cwd: string, provider?: CaptureProvider) {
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
      const code = await runSubcommand.run(argv, {
        cwd,
        ...(provider ? { providerFactory: () => provider } : {}),
      });
      return { code, out: out.join(""), err: err.join("") };
    } finally {
      so.mockRestore();
      se.mockRestore();
    }
  }

  it("lists --command in --help", async () => {
    const { code, out } = await runCli(["--help"], process.cwd());
    expect(code).toBe(0);
    expect(out).toContain("--command <name>");
  });

  it("renders a saved command with its positional args as the prompt", async () => {
    const cwd = tempDir();
    savedCommand(
      cwd,
      "review",
      "---\nname: review\ndescription: Review one file\narguments: [target]\n---\nReview $target carefully.\n",
    );
    const provider = new CaptureProvider();
    const { code, out, err } = await runCli(
      ["--command", "review", "src/app.ts", "--output-format", "json"],
      cwd,
      provider,
    );
    expect(err).toBe("");
    expect(code).toBe(RUN_EXIT_OK);
    expect(validateRunResultDocument(JSON.parse(out)).ok).toBe(true);
    const user = provider.requests[0].messages.find((message) => message.role === "user");
    expect(user?.content).toContain("Review src/app.ts carefully.");
  });

  it("keeps a plain positional prompt working without --command", async () => {
    const provider = new CaptureProvider();
    const { code } = await runCli(
      ["--output-format", "json", "summarize", "the", "tree"],
      tempDir(),
      provider,
    );
    expect(code).toBe(RUN_EXIT_OK);
    const user = provider.requests[0].messages.find((message) => message.role === "user");
    expect(user?.content).toContain("summarize the tree");
  });

  it("rejects an unknown command and lists what is available", async () => {
    const cwd = tempDir();
    savedCommand(
      cwd,
      "review",
      "---\nname: review\ndescription: Review one file\n---\nReview the change.\n",
    );
    const { code, err } = await runCli(["--command", "nope", "arg"], cwd);
    expect(code).toBe(RUN_EXIT_USAGE);
    expect(err).toContain('unknown command "nope"');
    expect(err).toContain("review");
  });

  it("rejects --command with no name", async () => {
    const { code, err } = await runCli(["--command"], tempDir());
    expect(code).toBe(RUN_EXIT_USAGE);
    expect(err).toContain("--command requires a name");
  });
});
