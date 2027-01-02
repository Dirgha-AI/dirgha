/**
 * A top-level `-m/--model` must reach the dispatched subcommand.
 *
 * `dirgha -m <model> chat "..."` parses -m at the top level, so the subcommand
 * tail used to arrive without it and `chat` silently fell back to the stored
 * default model (and that default's provider) - the wrong provider's API key
 * was demanded even though -m named a different one.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentEvent, Provider, StreamRequest } from "../../kernel/types.js";

class RecordingProvider implements Provider {
  readonly id = "recording";
  readonly seen: string[] = [];

  supportsTools(): boolean {
    return false;
  }

  supportsThinking(): boolean {
    return false;
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    this.seen.push(req.model);
    yield { type: "text_start" };
    yield { type: "text_end" };
    yield { type: "turn_end" };
  }
}

const PREFIX = "recflag";
const MODEL = `${PREFIX}/test-model`;

afterEach(() => {
  vi.restoreAllMocks();
});

async function runMainOnce(argv: string[]): Promise<RecordingProvider> {
  vi.resetModules();
  const { CUSTOM_PROVIDERS } = await import("../../providers/custom-provider.js");
  const provider = new RecordingProvider();
  CUSTOM_PROVIDERS.set(
    PREFIX,
    provider as unknown as Parameters<typeof CUSTOM_PROVIDERS.set>[1],
  );

  const origArgv = process.argv;
  const origExitCode = process.exitCode;
  process.env.DIRGHA_NO_UPDATE_CHECK = "1";
  process.env.DIRGHA_NO_INK = "1";
  process.argv = ["node", "dirgha", ...argv];

  const out: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  try {
    await import("../main.js");
    const started = Date.now();
    while (provider.seen.length === 0) {
      if (Date.now() - started > 15_000) throw new Error("timed out waiting for the chat turn");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return provider;
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.argv = origArgv;
    process.exitCode = origExitCode;
    CUSTOM_PROVIDERS.delete(PREFIX);
  }
}

describe("top-level -m", () => {
  it("reaches the dispatched subcommand instead of the stored default", async () => {
    const provider = await runMainOnce(["-m", MODEL, "chat", "hello"]);
    expect(provider.seen).toEqual([MODEL]);
  });

  it("does not break positional subcommands like keys list, cost today, or sessions list", () => {
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const bin = fileURLToPath(new URL("../../../bin/dirgha.mjs", import.meta.url));
    const home = mkdtempSync(join(tmpdir(), "dirgha-model-flag-"));
    try {
      for (const args of [
        ["-m", "some/model", "keys", "list"],
        ["-m", "some/model", "cost", "today"],
        ["-m", "some/model", "sessions", "list"],
      ]) {
        const res = spawnSync(process.execPath, [bin, ...args], {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 20_000,
          env: { ...process.env, HOME: home, DIRGHA_NO_UPDATE_CHECK: "1" },
        });
        expect(res.error).toBeUndefined();
        expect(res.status, `args=${args.join(" ")} stderr=${res.stderr}`).toBe(0);
        expect(res.stderr).not.toContain("unknown subcommand");
        expect(res.stderr).not.toContain("unknown sessions op");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 45_000);
});
