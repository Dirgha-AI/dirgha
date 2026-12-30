import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgents, type AgentsCtx } from "../agents.js";
import {
  appendJobEvent,
  createBackgroundJob,
  FileBackgroundJobStore,
} from "../../../agents/durable.js";
import type { ArnikoJobsClient } from "../../../agents/remote.js";
import type { CustomAgentDefinition } from "../../../agents/definitions.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function definition(): CustomAgentDefinition {
  return {
    name: "helper",
    description: "A helper",
    tools: { allow: ["fs_read"], deny: [] },
    prompt: "You help carefully.",
    path: "/repo/.dirgha/agents/helper.md",
    source: "project",
  };
}

async function setup(): Promise<{ cwd: string; store: FileBackgroundJobStore; ctx: AgentsCtx }> {
  const cwd = await mkdtemp(join(tmpdir(), "dirgha-agents-durable-"));
  const store = new FileBackgroundJobStore({ dir: join(cwd, "jobs") });
  createBackgroundJob(store, {
    definition: definition(),
    task: "durable task",
    cwd,
    ownerSessionId: "ses_1",
    knownTools: ["fs_read"],
    now: 1000,
  });
  return { cwd, store, ctx: { cwd, jobStore: store, now: () => 2000 } };
}

function capture(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  return out;
}

describe("dirgha agents durable verbs", () => {
  it("prints the checkpoint and events for watch --from", async () => {
    const { store, ctx } = await setup();
    const job = store.listManifests()[0]!;
    appendJobEvent(store, job.id, { type: "progress", lastLine: "step one" }, { now: 1500 });
    const out = capture();
    const code = await runAgents(["watch", job.id, "--from=1"], ctx);
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain(`job ${job.id} [queued] checkpoint #2`);
    expect(text).toContain("#2 progress step one");
    expect(text).not.toContain("#1 created");
  });

  it("follows new events until the job reaches a terminal state", async () => {
    const { store, ctx } = await setup();
    const job = store.listManifests()[0]!;
    let ticks = 0;
    const sleep = async (): Promise<void> => {
      ticks += 1;
      if (ticks === 1) {
        appendJobEvent(store, job.id, { type: "progress", lastLine: "halfway" }, { now: 2500 });
      }
      if (ticks === 2) {
        appendJobEvent(store, job.id, { type: "state", state: "completed", lastLine: "done" }, { now: 3000 });
      }
    };
    const out = capture();
    const code = await runAgents(["watch", job.id, "--follow", "--interval=10", "--json"], { ...ctx, sleep });
    expect(code).toBe(0);
    const lines = out
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type: string; seq?: number });
    expect(lines[0]!.type).toBe("snapshot");
    expect(lines.filter((line) => line.type === "progress").map((line) => line.seq)).toEqual([2]);
    expect(lines.filter((line) => line.type === "state").map((line) => line.seq)).toEqual([3]);
  });

  it("attaches, reports idempotency and detaches a watcher", async () => {
    const { ctx } = await setup();
    const job = (await ctx.jobStore!.listManifests())[0]!;
    let out = capture();
    expect(await runAgents(["attach", job.id, "--watcher=wat_9", "--label=desktop"], ctx)).toBe(0);
    expect(out.join("")).toContain("Attached watcher wat_9");
    vi.restoreAllMocks();

    out = capture();
    expect(await runAgents(["attach", job.id, "--watcher=wat_9", "--json"], ctx)).toBe(0);
    const parsed = JSON.parse(out.join("")) as { attached: boolean; checkpoint: { state: string } };
    expect(parsed.attached).toBe(false);
    expect(parsed.checkpoint.state).toBe("queued");
    vi.restoreAllMocks();

    out = capture();
    expect(await runAgents(["detach", job.id, "wat_9"], ctx)).toBe(0);
    expect(out.join("")).toContain("Detached watcher wat_9");
    vi.restoreAllMocks();

    out = capture();
    expect(await runAgents(["attach", "missing", "--json"], ctx)).toBe(1);
    expect(out.join("")).toContain("No durable background job matches");
  });

  it("renders federation with local jobs and a degraded remote view", async () => {
    const { ctx } = await setup();
    const remote: ArnikoJobsClient = {
      listJobs: async () => ({
        ok: true,
        jobs: [{ source: "remote", id: "job_r1", name: "Remote scan", state: "running", updatedAt: 5, lastLine: "probing" }],
      }),
      getJob: async () => ({ ok: false, reason: "unavailable" }),
    };
    const out = capture();
    expect(await runAgents(["federation"], { ...ctx, remoteJobs: remote })).toBe(0);
    const text = out.join("");
    expect(text).toContain("[local]");
    expect(text).toContain("[remote] job_r1");
    expect(text).toContain("remote: 1 job(s)");
    vi.restoreAllMocks();

    const down: ArnikoJobsClient = {
      listJobs: async () => ({ ok: false, reason: "credentials-unavailable" }),
      getJob: async () => ({ ok: false, reason: "credentials-unavailable" }),
    };
    const degradedOut = capture();
    expect(await runAgents(["federation", "--json"], { ...ctx, remoteJobs: down })).toBe(0);
    const parsed = JSON.parse(degradedOut.join("")) as { jobs: Array<{ source: string }>; remote: { ok: boolean; reason: string } };
    expect(parsed.jobs.every((job) => job.source === "local")).toBe(true);
    expect(parsed.remote).toEqual({ ok: false, reason: "credentials-unavailable" });
  });

  it("rejects missing ids and invalid --from values", async () => {
    const { ctx } = await setup();
    capture();
    expect(await runAgents(["watch"], ctx)).toBe(1);
    vi.restoreAllMocks();
    capture();
    expect(await runAgents(["watch", "nope", "--from=1"], ctx)).toBe(1);
    vi.restoreAllMocks();
    const out = capture();
    expect(await runAgents(["watch", "nope", "--from=abc"], ctx)).toBe(1);
    expect(out.join("")).toContain("invalid --from");
    vi.restoreAllMocks();
    const decimal = capture();
    expect(await runAgents(["watch", "nope", "--from=1.5"], ctx)).toBe(1);
    expect(decimal.join("")).toContain("invalid --from");
    vi.restoreAllMocks();
    const trailing = capture();
    expect(await runAgents(["watch", "nope", "--from=1abc"], ctx)).toBe(1);
    expect(trailing.join("")).toContain("invalid --from");

    const { store, ctx: watchCtx } = await setup();
    const job = store.listManifests()[0]!;
    vi.restoreAllMocks();
    const badInterval = capture();
    expect(await runAgents(["watch", job.id, "--follow", "--interval=10ms"], watchCtx)).toBe(1);
    expect(badInterval.join("")).toContain("invalid --interval");
  });
});
