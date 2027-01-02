import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { DurableJobKernel, JobKernelError } from "../job-kernel.js";
import { RecoveryTree } from "../recovery-tree.js";
import {
  BRIDGE_COMPACTION_POINTS, MAX_RETAINED_ENTRIES, bridgePointForEvent, compactAtBridgePoint, serializeToolExcerpt,
  type BridgeCompactionState,
} from "../bridge-compaction.js";

const roots: string[] = [];
const tempRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), "w3-kernel-")); roots.push(dir); return dir; };
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

describe("DurableJobKernel (SQLite WAL)", () => {
  it("persists jobs, causal lineage, pinned genesis goal and sessions across reopen", () => {
    const dbPath = join(tempRoot(), "jobs.sqlite");
    const kernel = DurableJobKernel.open(dbPath);
    expect(kernel.journalMode()).toBe("wal");
    expect(kernel.createJob({ id: "root", sessionId: "s1", goal: "ship wave 3", status: "running" })).toMatchObject({ attempt: 1, rootId: "root" });
    kernel.checkpoint("root", { step: 1 });
    kernel.checkpoint("root", {}, { status: "interrupted" });
    const child = kernel.createJob({ id: "child", parentId: "root", sessionId: "s1", goal: "subtask" });
    expect(child).toMatchObject({ rootId: "root", genesisGoal: "ship wave 3", parentId: "root", status: "queued" });
    expect(() => kernel.createJob({ id: "child", sessionId: "s1", goal: "dup" })).toThrow(JobKernelError);
    expect(() => kernel.createJob({ id: "orphan", parentId: "nope", sessionId: "s1", goal: "x" })).toThrow(/Unknown job/);
    kernel.saveSession("acp-1", "store-1");
    kernel.saveSessionHistory("acp-1", [{ role: "user", content: "hi" }]);
    kernel.close();
    const reopened = DurableJobKernel.open(dbPath);
    expect(reopened.journalMode()).toBe("wal");
    expect(reopened.getJob("root")).toMatchObject({ status: "interrupted", checkpoint: { step: 1 } });
    expect(reopened.resume("root")).toMatchObject({ status: "running", attempt: 2 });
    expect(reopened.getJob("child")!.genesisGoal).toBe("ship wave 3");
    expect(reopened.listJobs({ sessionId: "s1" }).map((job) => job.id)).toEqual(["root", "child"]);
    expect(reopened.loadSession("acp-1")).toEqual({ storeId: "store-1", history: [{ role: "user", content: "hi" }] });
    expect(reopened.loadSession("missing")).toBeNull();
    reopened.checkpoint("child", { step: 2 }, { status: "running" });
    expect(reopened.recoverInterrupted().map((job) => job.id).sort()).toEqual(["child", "root"]);
    expect(reopened.listJobs({ sessionId: "s1", status: "interrupted" })).toHaveLength(2);
    reopened.close();
  });

  it("branches JSONL recovery entries by id/parentId and repairs a torn tail", () => {
    const path = join(tempRoot(), "recovery.jsonl");
    const tree = new RecoveryTree(path);
    const at = (n: number) => `2027-01-02T00:00:0${n}.000Z`;
    tree.append({ id: "a", parentId: null, type: "session_open", ts: at(0) });
    tree.append({ id: "b", parentId: "a", type: "branch_one", ts: at(1) });
    tree.append({ id: "c", parentId: "a", type: "branch_two", ts: at(2) });
    tree.append({ id: "d", parentId: "b", type: "leaf_one", ts: at(3) });
    tree.append({ id: "e", parentId: "c", type: "leaf_two", ts: at(4) });
    expect(() => tree.append({ id: "b", parentId: "a", type: "dup" })).toThrow(/duplicate/);
    expect(() => tree.append({ id: "f", parentId: "missing", type: "x" })).toThrow(/unknown parent/);
    expect(() => tree.append({ id: "f", parentId: "f", type: "x" })).toThrow(/parent itself/);
    const forest = tree.load();
    expect(forest.roots.map((node) => node.id)).toEqual(["a"]);
    expect(forest.roots[0]!.children.map((node) => node.id)).toEqual(["b", "c"]);
    expect(forest.leaves.map((node) => node.id)).toEqual(["d", "e"]);
    expect(forest.leaves.find((node) => node.id === "e")!.depth).toBe(2);
    expect(tree.pathTo("d").map((entry) => entry.id)).toEqual(["a", "b", "d"]);
    appendFileSync(path, '{"v":1,"id":"torn","parentId":"e","type":"trunc', "utf8");
    const repaired = new RecoveryTree(path);
    expect(repaired.readAll().map((entry) => entry.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)!).id).toBe("e");
    repaired.append({ id: "f", parentId: "d", type: "after_repair" });
    expect(repaired.pathTo("f").map((entry) => entry.id)).toEqual(["a", "b", "d", "f"]);
  });

  it("compacts at seven bridge points pinning genesis and 2,000-head / 500-tail excerpts", () => {
    expect(BRIDGE_COMPACTION_POINTS).toEqual([
      "session_open", "job_created", "turn_start", "before_tool", "after_tool", "turn_end", "job_settled",
    ]);
    expect(bridgePointForEvent("agent_start")).toBe("session_open");
    expect(bridgePointForEvent("job_created")).toBe("job_created");
    expect(bridgePointForEvent("tool_exec_start")).toBe("before_tool");
    expect(bridgePointForEvent("tool_exec_end")).toBe("after_tool");
    expect(bridgePointForEvent("agent_end")).toBe("job_settled");
    expect(bridgePointForEvent("text_delta")).toBeNull();
    expect(serializeToolExcerpt("short output")).toEqual({ text: "short output", truncated: false });
    const long = Array.from({ length: 400 }, (_, i) => `line ${String(i).padStart(3, "0")} ${"x".repeat(20)}`).join("\n");
    const excerpt = serializeToolExcerpt(long);
    expect(excerpt).toMatchObject({ truncated: true });
    expect(excerpt.text.startsWith(long.slice(0, 2000))).toBe(true);
    expect(excerpt.text.endsWith(long.slice(-500))).toBe(true);
    expect(excerpt.text).toMatch(/\[\.\.\.truncated \d+ chars\.\.\.\]/);
    expect(excerpt.text.length).toBeLessThan(2600);
    let state: BridgeCompactionState | undefined;
    for (let i = 0; i < BRIDGE_COMPACTION_POINTS.length; i += 1) {
      const entries = Array.from({ length: 20 }, (_, n) => ({ id: `${i}-${n}`, parentId: n === 0 ? null : `${i}-${n - 1}`, type: "step" }));
      state = compactAtBridgePoint({
        point: BRIDGE_COMPACTION_POINTS[i]!, genesisGoal: "pinned origin", entries,
        toolOutputs: [{ id: `tool-${i}`, content: i === 3 ? long : "ok" }], previous: state,
      });
    }
    expect(state).toMatchObject({ generation: 7, point: "job_settled", genesisGoal: "pinned origin", droppedEntries: 28 });
    expect(state!.entries).toHaveLength(MAX_RETAINED_ENTRIES);
    expect(state!.entries.at(-1)!.id).toBe("6-19");
    expect(state!.truncatedToolExcerpts).toBe(1);
    expect(state!.toolExcerpts).toHaveLength(7);
    expect(() => compactAtBridgePoint({ point: "turn_start", genesisGoal: "changed", previous: state })).toThrow(
      /genesis goal cannot change/,
    );
  });

  it("survives SIGKILL mid-job and resumes exactly across 500 jobs", async () => {
    const work = tempRoot();
    const source = readFileSync(fileURLToPath(new URL("../job-kernel.ts", import.meta.url)), "utf8");
    writeFileSync(join(work, "job-kernel.mjs"), transpileModule(source, {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
    }).outputText);
    const worker = join(work, "kill-worker.mjs");
    copyFileSync(fixture("kill-worker.mjs"), worker);
    const dbPath = join(work, "kill.sqlite");
    const sentinel = join(work, "sentinel.json");
    const run = (phase: string) => {
      const child = spawn(process.execPath, [worker, dbPath, phase, "500", sentinel], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += String(chunk)));
      child.stderr.on("data", (chunk) => (stderr += String(chunk)));
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      });
      return { child, done, output: () => ({ stdout, stderr }) };
    };
    const first = run("crash");
    const deadline = Date.now() + 30_000;
    while (!existsSync(sentinel)) {
      if (Date.now() > deadline) throw new Error(`worker never reached crash point: ${first.output().stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(JSON.parse(readFileSync(sentinel, "utf8"))).toMatchObject({ job: "job-250", step: 2 });
    first.child.kill("SIGKILL");
    expect((await first.done).signal).toBe("SIGKILL");
    const afterKill = DurableJobKernel.open(dbPath);
    const completedAtKill = afterKill.listJobs({ sessionId: "crash", status: "completed" });
    expect(completedAtKill).toHaveLength(250);
    expect(completedAtKill[249]).toMatchObject({ id: "job-249", parentId: "job-248", attempt: 1 });
    expect(afterKill.getJob("job-250")).toMatchObject({ status: "running", attempt: 1, parentId: "job-249", checkpoint: { step: 2, steps: [1, 2] } });
    expect(afterKill.getJob("job-251")).toBeNull();
    expect(afterKill.recoverInterrupted().map((job) => job.id)).toEqual(["job-250"]);
    afterKill.close();
    const second = run("resume");
    expect(await second.done).toMatchObject({ code: 0, signal: null });
    const summary = JSON.parse(second.output().stdout.trim().split("\n").at(-1)!);
    expect(summary).toMatchObject({ phase: "resume", completedNow: 249, resumedNow: 1, total: 500, completed: 500 });
    const final = DurableJobKernel.open(dbPath);
    const jobs = final.listJobs({ sessionId: "crash" });
    expect(jobs).toHaveLength(500);
    expect(jobs.every((job) => job.status === "completed")).toBe(true);
    expect(jobs.every((job, i) => job.id === `job-${i}` && job.parentId === (i === 0 ? null : `job-${i - 1}`))).toBe(true);
    expect(jobs.every((job) => job.rootId === "job-0" && job.genesisGoal === "genesis goal")).toBe(true);
    expect(final.getJob("job-250")).toMatchObject({
      attempt: 2, checkpoint: { steps: [1, 2, 3, 4, 5] }, result: { data: "result:job-250", steps: [1, 2, 3, 4, 5] },
    });
    expect(final.getJob("job-499")!.checkpoint.steps).toEqual([1, 2, 3, 4, 5]);
    final.close();
  }, 60_000);
});
