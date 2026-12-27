/**
 * Offline tests for `dirgha models list|default|info` fuzzy selection.
 * HOME is redirected to a temp dir by the hermetic-home setup file.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { modelsSubcommand } from "../models.js";

async function capture(run: () => Promise<number>): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      outChunks.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk));
      return true;
    });
  try {
    const code = await run();
    return { code, out: outChunks.join(""), err: errChunks.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

const configPath = (): string => join(homedir(), ".dirgha", "config.json");

describe("dirgha models list", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the grouped table unchanged when stdout is not a TTY", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list"], { cwd: "." }),
    );
    expect(code).toBe(0);
    expect(out).toContain("Model catalogue");
    expect(out).toContain("anthropic");
    expect(out).toContain("claude-sonnet-4-6");
    expect(out).toContain("in $3.00/M");
  });

  it("keeps --json unchanged", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list", "--json"], { cwd: "." }),
    );
    expect(code).toBe(0);
    const payload = JSON.parse(out.trim());
    expect(payload.ok).toBe(true);
    expect(Array.isArray(payload.data)).toBe(true);
    expect(payload.data.some((row: { model: string }) => row.model === "claude-sonnet-4-6")).toBe(true);
  });

  it("filters and ranks with a query, showing provider, price and free tag", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list", "ring"], { cwd: "." }),
    );
    expect(code).toBe(0);
    expect(out).toContain('matches for "ring"');
    expect(out).toContain("inclusionai/ring-2.6-1t:free");
    expect(out).toContain("openrouter");
    expect(out).toContain("free");
  });

  it("reports no matches with the query", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list", "zzzzz"], { cwd: "." }),
    );
    expect(code).toBe(0);
    expect(out).toContain('No models match "zzzzz".');
  });

  it("--no-pick forces the static table even on a TTY", async () => {
    const originalIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const { code, out } = await capture(() =>
        modelsSubcommand.run(["list", "--no-pick"], { cwd: "." }),
      );
      expect(code).toBe(0);
      expect(out).toContain("Model catalogue");
      expect(out).toContain("claude-sonnet-4-6");
    } finally {
      Object.defineProperty(process.stdout, "isTTY", {
        value: originalIsTTY,
        configurable: true,
      });
    }
  });
});

describe("dirgha models default", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves a unique partial id and persists it", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["default", "sonnet-4"], { cwd: "." }),
    );
    expect(code).toBe(0);
    expect(out).toContain("default model set to claude-sonnet-4-6");
    const cfg = JSON.parse(await readFile(configPath(), "utf8"));
    expect(cfg.model).toBe("claude-sonnet-4-6");

    const show = await capture(() =>
      modelsSubcommand.run(["default"], { cwd: "." }),
    );
    expect(show.out.trim()).toBe("claude-sonnet-4-6");
  });

  it("rejects an ambiguous id with the candidate list and leaves config untouched", async () => {
    const before = await readFile(configPath(), "utf8").catch(() => "");
    const { code, out, err } = await capture(() =>
      modelsSubcommand.run(["default", "claude"], { cwd: "." }),
    );
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain('Ambiguous model "claude"');
    expect(err).toContain("claude-sonnet-4-6");
    const after = await readFile(configPath(), "utf8").catch(() => "");
    expect(after).toBe(before);
  });
});

describe("dirgha models info", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves a unique partial id", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "sonnet-4"], { cwd: "." }),
    );
    expect(code).toBe(0);
    expect(out).toContain("claude-sonnet-4-6");
    expect(out).toContain("provider");
    expect(out).toContain("anthropic");
  });

  it("resolves a bare partial id shorthand", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["sonnet-4"], { cwd: "." }),
    );
    expect(code).toBe(0);
    expect(out).toContain("claude-sonnet-4-6");
  });

  it("lists candidates when ambiguous", async () => {
    const { code, err } = await capture(() =>
      modelsSubcommand.run(["info", "claude"], { cwd: "." }),
    );
    expect(code).toBe(1);
    expect(err).toContain('Ambiguous model "claude"');
    expect(err).toContain("claude-opus-4-7");
  });

  it("returns a JSON error envelope when ambiguous with --json", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "claude", "--json"], { cwd: "." }),
    );
    expect(code).toBe(1);
    const payload = JSON.parse(out.trim());
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("INVALID_ARGUMENT");
    expect(payload.error.message).toContain("Ambiguous model");
  });

  it("resolves a partial id with --json", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "sonnet-4", "--json"], { cwd: "." }),
    );
    expect(code).toBe(0);
    const payload = JSON.parse(out.trim());
    expect(payload.ok).toBe(true);
    expect(payload.data[0].model).toBe("claude-sonnet-4-6");
  });

  it("shows catalogue info for a model outside the price table", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "gpt-4o"], { cwd: "." }),
    );
    expect(code).toBe(0);
    expect(out).toContain("gpt-4o");
    expect(out).toContain("provider");
    expect(out).toContain("openai");
  });
});
