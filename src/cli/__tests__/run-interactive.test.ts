/**
 * `dirgha run -i/--interactive` — split-footer mode. Output streams above a
 * footer prompt; each submitted line continues the same session; `exit`/
 * `quit`/`/exit`/`/quit` or EOF end it.
 */
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  INTERACTIVE_PROMPT,
  createReadlineFooter,
  interactiveFooterRule,
  runInteractiveLoop,
  type InteractiveFooter,
} from "../headless-run.js";
import { RUN_EXIT_USAGE } from "../headless-run.js";
import { runSubcommand } from "../subcommands/run.js";

function scriptedFooter(lines: Array<string | null>): InteractiveFooter & {
  asked: number;
  closed: boolean;
} {
  const queue = [...lines];
  const footer = {
    asked: 0,
    closed: false,
    async ask(): Promise<string | null> {
      footer.asked += 1;
      return queue.length > 0 ? queue.shift()! : null;
    },
    close(): void {
      footer.closed = true;
    },
  };
  return footer;
}

describe("runInteractiveLoop", () => {
  it("runs the initial prompt, then each submitted line, and exits on `exit`", async () => {
    const prompts: string[] = [];
    const footer = scriptedFooter(["follow-up", "", "another", "exit", "never"]);
    const code = await runInteractiveLoop({
      initialPrompt: "first",
      runPrompt: async (p) => {
        prompts.push(p);
        return 0;
      },
      footer,
      stdout: () => {},
    });
    expect(prompts).toEqual(["first", "follow-up", "another"]);
    expect(code).toBe(0);
    expect(footer.closed).toBe(true);
  });

  it("stops at EOF (Ctrl-D) and returns the last run's exit code", async () => {
    const prompts: string[] = [];
    const footer = scriptedFooter([null]);
    const code = await runInteractiveLoop({
      initialPrompt: "first",
      runPrompt: async (p) => {
        prompts.push(p);
        return 42;
      },
      footer,
      stdout: () => {},
    });
    expect(prompts).toEqual(["first"]);
    expect(code).toBe(42);
    expect(footer.closed).toBe(true);
  });

  it("opens the footer with no initial prompt and accepts /quit", async () => {
    const prompts: string[] = [];
    const footer = scriptedFooter(["/quit"]);
    const code = await runInteractiveLoop({
      runPrompt: async (p) => {
        prompts.push(p);
        return 0;
      },
      footer,
      stdout: () => {},
    });
    expect(prompts).toEqual([]);
    expect(code).toBe(0);
  });

  it("writes a footer rule before each prompt", async () => {
    const out: string[] = [];
    const footer = scriptedFooter(["quit"]);
    await runInteractiveLoop({
      runPrompt: async () => 0,
      footer,
      stdout: (chunk) => out.push(chunk),
    });
    expect(out.join("")).toContain(interactiveFooterRule());
  });
});

describe("createReadlineFooter", () => {
  it("resolves each submitted line and null on EOF", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const footer = createReadlineFooter({ input, output, terminal: false });
    const first = footer.ask();
    input.write("hello\n");
    await expect(first).resolves.toBe("hello");
    const second = footer.ask();
    input.end();
    await expect(second).resolves.toBeNull();
    footer.close();
  });

  it("shows the footer prompt label", () => {
    expect(INTERACTIVE_PROMPT).toBe("dirgha> ");
  });
});

describe("dirgha run --interactive flags", () => {
  it("rejects --interactive with a non-text output format", async () => {
    const err: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: unknown) => {
        err.push(String(chunk));
        return true;
      });
    try {
      const code = await runSubcommand.run(
        ["-i", "--output-format", "json", "hi"],
        { cwd: process.cwd() },
      );
      expect(code).toBe(RUN_EXIT_USAGE);
      expect(err.join("")).toContain("--interactive requires --output-format text");
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects --interactive combined with --input-format stream-json", async () => {
    const err: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: unknown) => {
        err.push(String(chunk));
        return true;
      });
    try {
      const code = await runSubcommand.run(
        ["--interactive", "--input-format", "stream-json", "hi"],
        { cwd: process.cwd() },
      );
      expect(code).toBe(RUN_EXIT_USAGE);
      expect(err.join("")).toContain("--input-format stream-json");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("dirgha run -i end-to-end (mock provider)", () => {
  it("continues the same session across footer prompts", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { MockProvider } = await import("../../__tests__/fixtures/mock-provider.js");
    const home = mkdtempSync(join(tmpdir(), "dirgha-run-interactive-"));
    const saved = {
      sessions: process.env.DIRGHA_SESSIONS_DIR,
      audit: process.env.DIRGHA_AUDIT_DIR,
    };
    process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
    process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
    const input = new PassThrough();
    const out: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        out.push(String(chunk));
        return true;
      });
    try {
      const provider = new MockProvider([
        { type: "text", content: "first answer" },
        { type: "text", content: "second answer" },
      ]);
      const promise = runSubcommand.run(["-i", "first question"], {
        cwd: home,
        stdin: input,
        providerFactory: () => provider,
      });
      input.write("second question\n");
      input.write("exit\n");
      const code = await promise;
      expect(code).toBe(0);
      expect(out.join("")).toContain("first answer");
      expect(out.join("")).toContain("second answer");
    } finally {
      spy.mockRestore();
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
