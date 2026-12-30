import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { statsSubcommand } from "../stats.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const sessionsDir = () => join(homedir(), ".dirgha", "sessions");

async function writeSession(id: string, entries: unknown[]): Promise<void> {
  await mkdir(sessionsDir(), { recursive: true });
  await writeFile(
    join(sessionsDir(), `${id}.jsonl`),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8",
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(join(homedir(), ".dirgha", "sessions"), { recursive: true, force: true });
});

describe("dirgha stats", () => {
  it("prints usage for --help", async () => {
    const { code, out } = await capture(() => statsSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("dirgha stats [today|week|month|all] [--json]");
  });

  it("aggregates messages, tokens and cost per model and day", async () => {
    const now = new Date().toISOString();
    await writeSession("s1", [
      { type: "model_change", ts: now, from: "a", to: "gpt-5" },
      { type: "message", ts: now, message: { role: "user", content: "hi" } },
      {
        type: "usage",
        ts: now,
        usage: { inputTokens: 1000, outputTokens: 500, cachedTokens: 0, costUsd: 0.25 },
      },
      {
        type: "usage",
        ts: now,
        usage: { inputTokens: 200, outputTokens: 100, cachedTokens: 50, costUsd: 0.05 },
      },
    ]);

    const { code, out } = await capture(() => statsSubcommand.run(["all", "--json"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as {
      window: string;
      sessions: number;
      messages: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      byModel: Record<string, { tokens: number; costUsd: number }>;
    };
    expect(parsed.window).toBe("all");
    expect(parsed.sessions).toBe(1);
    expect(parsed.messages).toBe(1);
    expect(parsed.inputTokens).toBe(1200);
    expect(parsed.outputTokens).toBe(600);
    expect(parsed.cachedTokens).toBe(50);
    expect(parsed.costUsd).toBeCloseTo(0.3, 6);
    expect(parsed.byModel["gpt-5"]).toEqual({ tokens: 1800, costUsd: 0.3 });
  });

  it("renders a table by default and an empty store without crashing", async () => {
    const empty = await capture(() => statsSubcommand.run(["all", "--json"], { cwd: process.cwd() }));
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.out).sessions).toBe(0);

    const now = new Date().toISOString();
    await writeSession("s2", [
      {
        type: "usage",
        ts: now,
        usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0, costUsd: 0.01 },
      },
    ]);
    const table = await capture(() => statsSubcommand.run(["all"], { cwd: process.cwd() }));
    expect(table.code).toBe(0);
    expect(table.out).toContain("Dirgha stats");
    expect(table.out).toContain("sessions");
  });

  it("rejects an unknown window", async () => {
    const { code, err } = await capture(() => statsSubcommand.run(["year"], { cwd: process.cwd() }));
    expect(code).toBe(1);
    expect(err).toContain("usage: dirgha stats");
  });
});
