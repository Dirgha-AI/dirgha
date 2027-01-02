import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalBus } from "../../kernel/types.js";
import {
  SavvyBridgeError,
  SavvyHttpAdapter,
  SavvyProcessAdapter,
  createApprovedSavvyClient,
  createFakeSavvyClient,
  createSavvyClient,
  createUnavailableSavvyClient,
} from "../bridge.js";

class RecordingBus implements ApprovalBus {
  readonly requests: Array<{ id: string; tool: string; summary: string }> = [];
  response: "approve" | "deny" | "approve_once" | "deny_always" = "approve";

  requiresApproval(): boolean {
    return true;
  }

  async request(req: { id: string; tool: string; summary: string }) {
    this.requests.push({ id: req.id, tool: req.tool, summary: req.summary });
    return this.response;
  }
}

describe("createUnavailableSavvyClient", () => {
  it("reports an honest unavailable health state and fails every operation closed", async () => {
    const client = createUnavailableSavvyClient("Savvy executable not found");
    expect(await client.health()).toEqual({
      available: false,
      reason: "Savvy executable not found",
      engine: null,
      version: null,
    });
    const ops: Array<() => Promise<unknown>> = [
      () => client.capabilities(),
      () => client.startTask({ intent: "x" }),
      () => client.pause("t"),
      () => client.stop("t"),
      () => client.inject({ taskId: "t", text: "x" }),
      () => client.respond({ taskId: "t", approvalId: "a", decision: "approve" }),
      () => client.status("t"),
      () => client.events("t"),
      () => client.screenshots("t"),
    ];
    for (const op of ops) {
      await expect(op()).rejects.toMatchObject({
        name: "SavvyBridgeError",
        code: "engine_unavailable",
        reason: "Savvy executable not found",
      });
    }
  });
});

describe("createSavvyClient resolution", () => {
  const scratch: string[] = [];

  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fakeBinDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "savvy-bin-"));
    scratch.push(dir);
    const bin = join(dir, process.platform === "win32" ? "savvy.exe" : "savvy");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") chmodSync(bin, 0o755);
    return dir;
  }

  it("selects the HTTP adapter when a loopback URL is configured", () => {
    const client = createSavvyClient({
      env: { DIRGHA_SAVVY_URL: "http://127.0.0.1:8765" },
    });
    expect(client).toBeInstanceOf(SavvyHttpAdapter);
    expect((client as SavvyHttpAdapter).baseUrl).toBe("http://127.0.0.1:8765");
  });

  it("refuses a non-local URL unless explicitly opted in", () => {
    expect(() =>
      createSavvyClient({ env: { DIRGHA_SAVVY_URL: "http://10.0.0.5:8765" } }),
    ).toThrowError(/refusing non-local/);
    expect(() =>
      createSavvyClient({
        env: { DIRGHA_SAVVY_URL: "http://10.0.0.5:8765", DIRGHA_SAVVY_ALLOW_REMOTE: "1" },
      }),
    ).not.toThrow();
  });

  it("selects the process adapter when a Savvy executable is installed", () => {
    const binDir = fakeBinDir();
    const client = createSavvyClient({
      env: { PATH: binDir, SAVVY_BIN: join(binDir, "savvy") },
    });
    expect(client).toBeInstanceOf(SavvyProcessAdapter);
  });

  it("forwards the configured model selection from ~/.dirgha/config.json to the engine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "savvy-config-"));
    scratch.push(dir);
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        savvy: {
          model: "qwen3-vl-4b",
          baseUrl: "https://models.example.test/v1",
          apiKeyEnv: "MODEL_ENDPOINT_KEY",
        },
      }),
      "utf8",
    );
    let seen: Record<string, string> | undefined;
    const binDir = fakeBinDir();
    const client = createSavvyClient({
      env: { PATH: binDir, SAVVY_BIN: join(binDir, "savvy"), MODEL_ENDPOINT_KEY: "not-a-real-key" },
      configPath,
      runner: {
        async run(_argv, options) {
          seen = options?.env;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ task_id: "t-1", phase: "running", intent: "x" }),
            stderr: "",
          };
        },
      },
    });
    await client.startTask({ intent: "open settings" });
    expect(seen).toEqual({
      SAVVY_GROUNDER_MODEL: "qwen3-vl-4b",
      SAVVY_BASE_URL: "https://models.example.test/v1",
      SAVVY_API_KEY_ENV: "MODEL_ENDPOINT_KEY",
      SAVVY_API_KEY: "not-a-real-key",
    });
  });

  it("returns the unavailable client with an install hint when nothing is found", async () => {
    const empty = mkdtempSync(join(tmpdir(), "empty-path-"));
    scratch.push(empty);
    const client = createSavvyClient({ env: { PATH: empty } });
    const health = await client.health();
    expect(health.available).toBe(false);
    expect(health.reason).toContain("pip install dirgha-savvy");
  });
});

describe("createApprovedSavvyClient", () => {
  it("requires approval for mutating operations and blocks dispatch when denied", async () => {
    const fake = createFakeSavvyClient();
    const bus = new RecordingBus();
    bus.response = "deny";
    const client = createApprovedSavvyClient(fake, { approvalBus: bus });

    await expect(client.startTask({ intent: "open settings" })).rejects.toMatchObject({
      code: "approval_denied",
    });
    expect(fake.calls).not.toContain("startTask");
    expect(bus.requests[0]!.tool).toBe("savvy_start_task");
    expect(bus.requests[0]!.summary).toContain("open settings");
  });

  it("dispatches mutating operations once approved", async () => {
    const fake = createFakeSavvyClient();
    const bus = new RecordingBus();
    const client = createApprovedSavvyClient(fake, { approvalBus: bus });
    const task = await client.startTask({ intent: "open settings" });
    await client.inject({ taskId: task.taskId, text: "click save" });
    const approvalEvent = fake.emitApprovalRequest(task.taskId, {
      id: "a-1",
      action: "submit form",
      risk: "write",
      summary: "Submit the form",
    });
    expect(approvalEvent.kind).toBe("approval_request");
    await client.respond({ taskId: task.taskId, approvalId: "a-1", decision: "approve" });
    expect(fake.calls).toEqual(["startTask", "inject", "respond"]);
    expect(bus.requests.map((r) => r.tool)).toEqual([
      "savvy_start_task",
      "savvy_inject",
      "savvy_approve_action",
    ]);
  });

  it("never prompts for reads, pause/stop, or denying an engine request", async () => {
    const fake = createFakeSavvyClient();
    const bus = new RecordingBus();
    const client = createApprovedSavvyClient(fake, { approvalBus: bus });
    // Seed a task directly on the fake so only read/safety verbs run gated.
    const seeded = await fake.startTask({ intent: "seed", taskId: "seed-task" });
    fake.emitApprovalRequest(seeded.taskId, {
      id: "a-2",
      action: "delete file",
      risk: "destructive",
      summary: "Delete a file",
    });
    await client.status(seeded.taskId);
    await client.events(seeded.taskId);
    await client.screenshots(seeded.taskId);
    await client.pause(seeded.taskId);
    await client.stop(seeded.taskId);
    await client.respond({ taskId: seeded.taskId, approvalId: "a-2", decision: "deny" });
    expect(bus.requests).toHaveLength(0);
  });

  it("redacts secrets in approval summaries", async () => {
    const fake = createFakeSavvyClient();
    const bus = new RecordingBus();
    const client = createApprovedSavvyClient(fake, { approvalBus: bus });
    await client.startTask({ intent: "type password=hunter2secret" });
    expect(bus.requests[0]!.summary).not.toContain("hunter2secret");
    expect(bus.requests[0]!.summary).toContain("[REDACTED]");
  });
});

describe("FakeSavvyTaskClient", () => {
  it("tracks lifecycle, redacts events, and fails closed when unavailable", async () => {
    const fake = createFakeSavvyClient();
    const task = await fake.startTask({ intent: "fill invoice", target: "browser" });
    expect(task.phase).toBe("running");
    fake.emitEvent(task.taskId, "log", "token=abcdef123456");
    const events = await fake.events(task.taskId);
    expect(events.some((e) => e.message.includes("[REDACTED]"))).toBe(true);
    expect(events.every((e) => !e.message.includes("abcdef123456"))).toBe(true);
    expect((await fake.pause(task.taskId)).phase).toBe("paused");
    expect((await fake.stop(task.taskId)).phase).toBe("stopped");

    const offline = createFakeSavvyClient({
      health: { available: false, reason: "engine offline" },
    });
    expect(await offline.health()).toMatchObject({ available: false, reason: "engine offline" });
    await expect(offline.startTask({ intent: "x" })).rejects.toBeInstanceOf(SavvyBridgeError);
  });
});
