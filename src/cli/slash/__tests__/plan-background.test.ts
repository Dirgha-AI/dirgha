import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Mode } from "../../../context/mode.js";
import type { SlashContext } from "../../slash.js";
import { builtinSlashCommandManifest } from "../manifest.js";
import { planCommand } from "../plan.js";
import { backgroundCommand } from "../background.js";

function context(mode: Mode = "act"): {
  ctx: SlashContext;
  modes: Mode[];
} {
  const modes: Mode[] = [];
  let current: Mode = mode;
  const ctx = {
    sessionId: "ses_test",
    model: "test/model",
    getMode: () => current,
    setMode: (next: Mode) => {
      current = next;
      modes.push(next);
    },
  } as unknown as SlashContext;
  return { ctx, modes };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("slash /plan", () => {
  it("is registered in the lazy manifest with matching metadata", async () => {
    const entries = builtinSlashCommandManifest.filter((e) => e.name === "plan" || e.name === "background");
    expect(entries.map((e) => e.name).sort()).toEqual(["background", "plan"]);
    const plan = await builtinSlashCommandManifest.find((e) => e.name === "plan")!.load();
    expect(plan.name).toBe("plan");
    expect(plan.description).toBe(planCommand.description);
  });

  it("turns plan mode on and off through the shared mode setter", async () => {
    const { ctx, modes } = context("act");
    const on = await planCommand.execute(["on"], ctx);
    expect(on).toContain("Plan mode ON");
    expect(modes).toEqual(["plan"]);
    const status = await planCommand.execute([], ctx);
    expect(status).toContain("Current mode: plan");

    const off = await planCommand.execute(["off"], ctx);
    expect(off).toContain("Plan mode OFF");
    expect(modes).toEqual(["plan", "act"]);
  });

  it("reports status without changing the mode and rejects bad arguments", async () => {
    const { ctx, modes } = context("verify");
    expect(await planCommand.execute(["status"], ctx)).toContain("Current mode: verify");
    expect(modes).toEqual([]);
    expect(await planCommand.execute(["sideways"], ctx)).toContain("Usage: /plan");
  });
});

describe("slash /background", () => {
  async function seedRun(record: Record<string, unknown>): Promise<void> {
    const dir = join(homedir(), ".dirgha", "agents");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "runs.json"),
      JSON.stringify({ version: 1, updatedAt: Date.now(), agents: [record] }),
    );
  }

  it("lists persisted runs and attaches to one", async () => {
    await seedRun({
      id: "agt_live",
      name: "reviewer",
      task: "review the diff",
      state: "running",
      tools: ["fs_read"],
      usage: { inputTokens: 10, outputTokens: 20 },
      lastLine: "reading src/app.ts",
      outputTail: "line one\nline two",
      createdAt: 1,
      updatedAt: Date.now(),
    });
    const { ctx } = context();
    const list = await backgroundCommand.execute([], ctx);
    expect(list).toContain("agt_live");
    expect(list).toContain("running");
    const attach = await backgroundCommand.execute(["attach", "agt_live"], ctx);
    expect(attach).toContain("review the diff");
    expect(attach).toContain("line one");
    expect(await backgroundCommand.execute(["attach", "missing"], ctx)).toContain("No background run");
    const cancel = await backgroundCommand.execute(["cancel", "agt_live"], ctx);
    expect(cancel).toContain("Stop requested for agt_live");
  });

  it("requests a stop for a live run and reports finished runs honestly", async () => {
    await seedRun({
      id: "agt_done",
      name: "helper",
      task: "t",
      state: "completed",
      tools: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      lastLine: "done",
      createdAt: 1,
      updatedAt: Date.now(),
    });
    const { ctx } = context();
    const finished = await backgroundCommand.execute(["cancel", "agt_done"], ctx);
    expect(finished).toContain("already completed");
    expect(await backgroundCommand.execute(["wat"], ctx)).toContain("Usage:");
  });
});
