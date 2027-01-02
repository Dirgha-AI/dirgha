import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  SavvyBridgeError,
  SavvyProcessAdapter,
  createSpawnRunner,
  type CommandResult,
  type CommandRunner,
} from "../bridge.js";

class ScriptedRunner implements CommandRunner {
  readonly calls: Array<readonly string[]> = [];
  readonly envs: Array<Record<string, string> | undefined> = [];
  private readonly replies: CommandResult[] = [];

  reply(result: Partial<CommandResult>): this {
    this.replies.push({
      exitCode: 0,
      stdout: "",
      stderr: "",
      ...result,
    });
    return this;
  }

  async run(
    argv: readonly string[],
    options?: { env?: Record<string, string> },
  ): Promise<CommandResult> {
    this.calls.push([...argv]);
    this.envs.push(options?.env);
    return (
      this.replies.shift() ?? {
        exitCode: 0,
        stdout: "{}",
        stderr: "",
      }
    );
  }
}

const SNAPSHOT = JSON.stringify({
  taskId: "t-1",
  phase: "running",
  intent: "open settings",
  target: "desktop",
  currentStep: null,
  detail: null,
  updatedAt: null,
});

const DOCTOR_OK = JSON.stringify({
  ok: true,
  checks: [{ name: "gate", status: "PASS", detail: "ok" }],
  summary: { pass: 1, warn: 0, fail: 0 },
});

describe("SavvyProcessAdapter", () => {
  it("builds argv-only commands and never joins values into one string", async () => {
    const runner = new ScriptedRunner().reply({ stdout: SNAPSHOT });
    const adapter = new SavvyProcessAdapter({ binary: "/opt/savvy", runner });
    const snapshot = await adapter.startTask({
      intent: "open settings; rm -rf / --no-preserve-root",
      target: "desktop",
    });
    expect(snapshot.taskId).toBe("t-1");
    // The engine CLI has `--goal` and no `--target`; the surface target is
    // validated but not spoofed into an argv flag the engine would reject.
    expect(runner.calls).toEqual([
      [
        "/opt/savvy",
        "task",
        "start",
        "--goal",
        "open settings; rm -rf / --no-preserve-root",
      ],
    ]);
    expect(runner.envs).toEqual([undefined]);
  });

  it("maps every task operation to its documented verb", async () => {
    const runner = new ScriptedRunner();
    for (let i = 0; i < 6; i += 1) runner.reply({ stdout: SNAPSHOT });
    runner
      .reply({ stdout: JSON.stringify({ task_id: "t-1", events: [] }) })
      .reply({ stdout: JSON.stringify({ task_id: "t-1", screenshots: [] }) });
    const adapter = new SavvyProcessAdapter({ binary: "savvy", runner });

    await adapter.status("t-1");
    await adapter.pause("t-1");
    await adapter.stop("t-1");
    await adapter.inject({ taskId: "t-1", text: "click save" });
    await adapter.respond({ taskId: "t-1", approvalId: "a-1", decision: "approve" });
    await adapter.respond({ taskId: "t-1", approvalId: "a-1", decision: "deny" });
    await adapter.events("t-1", { after: 7, limit: 5 });
    await adapter.screenshots("t-1");

    expect(runner.calls.map((call) => call.slice(1))).toEqual([
      ["task", "status", "--task-id", "t-1"],
      ["task", "pause", "--task-id", "t-1"],
      ["task", "stop", "--task-id", "t-1"],
      ["task", "inject", "--task-id", "t-1", "--message", "click save"],
      ["task", "respond", "--task-id", "t-1", "--request-id", "a-1", "--message", "approve"],
      ["task", "respond", "--task-id", "t-1", "--request-id", "a-1", "--message", "deny"],
      ["task", "events", "--task-id", "t-1", "--after", "7", "--limit", "5"],
      ["task", "screenshots", "--task-id", "t-1"],
    ]);
  });

  it("forwards the configured model selection to the engine process environment", async () => {
    const runner = new ScriptedRunner().reply({ stdout: DOCTOR_OK });
    const adapter = new SavvyProcessAdapter({
      binary: "/opt/savvy",
      runner,
      engine: {
        model: "ui-tars-1.5-7b",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKeyEnv: "MODEL_ENDPOINT_KEY",
      },
      env: { MODEL_ENDPOINT_KEY: "not-a-real-key" },
    });
    await adapter.health();
    expect(runner.calls).toEqual([["/opt/savvy", "doctor", "--json"]]);
    expect(runner.envs[0]).toEqual({
      SAVVY_GROUNDER_MODEL: "ui-tars-1.5-7b",
      SAVVY_BASE_URL: "http://127.0.0.1:8000/v1",
      SAVVY_API_KEY_ENV: "MODEL_ENDPOINT_KEY",
      SAVVY_API_KEY: "not-a-real-key",
    });
  });

  it("default spawn runner uses shell:false and an argument array", async () => {
    const calls: Array<{
      command: string;
      args: readonly string[];
      shell: unknown;
      env?: Record<string, string | undefined>;
    }> = [];
    const fakeSpawn = ((command: string, args: readonly string[], options: { shell?: unknown; env?: Record<string, string | undefined> }) => {
      calls.push({ command, args, shell: options.shell, env: options.env });
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: () => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("ok"));
        child.emit("close", 0);
      });
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    const runner = createSpawnRunner(fakeSpawn);
    const result = await runner.run(["savvy", "task", "stop", "--task-id", "a;b"], {
      env: { SAVVY_GROUNDER_MODEL: "ui-tars-1.5-7b" },
    });
    expect(result).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
    expect(calls[0]).toMatchObject({
      command: "savvy",
      args: ["task", "stop", "--task-id", "a;b"],
      shell: false,
    });
    expect(calls[0]?.env?.SAVVY_GROUNDER_MODEL).toBe("ui-tars-1.5-7b");
    expect(calls[0]?.env).toMatchObject(process.env);
  });

  it("reports health from doctor --json and fails closed on missing engine", async () => {
    const healthy = new ScriptedRunner().reply({ stdout: DOCTOR_OK });
    const available = await new SavvyProcessAdapter({ runner: healthy }).health();
    expect(available).toMatchObject({ available: true, reason: null, engine: "savvy" });

    const missing = new ScriptedRunner().reply({
      exitCode: 127,
      spawnError: "spawn savvy ENOENT",
    });
    const unavailable = await new SavvyProcessAdapter({ runner: missing }).health();
    expect(unavailable.available).toBe(false);
    expect(unavailable.reason).toContain("no Savvy engine at savvy");
    expect(unavailable.reason).toContain("ENOENT");
  });

  it("discovers capabilities from doctor and task probes", async () => {
    const runner = new ScriptedRunner()
      .reply({ stdout: DOCTOR_OK })
      .reply({ exitCode: 0 })
      .reply({ exitCode: 0 });
    const caps = await new SavvyProcessAdapter({ runner }).capabilities();
    expect(caps.taskControl).toBe(true);
    expect(caps.screenshots).toBe(true);
    expect(caps.engine).toBe("savvy");

    const oldEngine = new ScriptedRunner()
      .reply({ stdout: DOCTOR_OK })
      .reply({ exitCode: 2, stderr: "unknown command: task" })
      .reply({ exitCode: 2 });
    const capsOld = await new SavvyProcessAdapter({ runner: oldEngine }).capabilities();
    expect(capsOld.taskControl).toBe(false);
    expect(capsOld.screenshots).toBe(false);
  });

  it("surfaces non-zero exits with a redacted reason", async () => {
    const runner = new ScriptedRunner().reply({
      exitCode: 2,
      stderr: "boom token=abcdef123456",
    });
    const adapter = new SavvyProcessAdapter({ runner });
    let caught: unknown;
    try {
      await adapter.status("t-1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SavvyBridgeError);
    expect((caught as SavvyBridgeError).code).toBe("command_failed");
    expect((caught as SavvyBridgeError).reason).not.toContain("abcdef123456");
    expect((caught as SavvyBridgeError).reason).toContain("exited 2");
  });

  it("maps the engine's structured stderr error codes", async () => {
    const runner = new ScriptedRunner().reply({
      exitCode: 1,
      stderr: JSON.stringify({ error: "no task 't-1'", code: "task_not_found" }),
    });
    const adapter = new SavvyProcessAdapter({ runner });
    await expect(adapter.status("t-1")).rejects.toMatchObject({
      code: "task_not_found",
      engineCode: "task_not_found",
      status: 1,
    });

    const unknown = new ScriptedRunner().reply({
      exitCode: 1,
      stderr: JSON.stringify({ error: "future refusal", code: "some_future_code" }),
    });
    await expect(new SavvyProcessAdapter({ runner: unknown }).status("t-1")).rejects.toMatchObject({
      code: "command_failed",
      engineCode: "some_future_code",
    });
  });

  it("fails closed on malformed JSON or unknown phase", async () => {
    const badJson = new ScriptedRunner().reply({ stdout: "not json" });
    await expect(new SavvyProcessAdapter({ runner: badJson }).status("t-1")).rejects.toMatchObject({
      code: "invalid_response",
    });
    const badPhase = new ScriptedRunner().reply({
      stdout: JSON.stringify({ taskId: "t-1", phase: "flying" }),
    });
    await expect(new SavvyProcessAdapter({ runner: badPhase }).status("t-1")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("redacts event logs and decodes screenshots", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const runner = new ScriptedRunner()
      .reply({
        stdout: JSON.stringify({
          events: [
            {
              seq: 1,
              taskId: "t-1",
              kind: "log",
              level: "info",
              message: "typed Bearer abcdef1234567890",
              at: null,
              approval: null,
            },
          ],
        }),
      })
      .reply({
        stdout: JSON.stringify({
          screenshots: [
            {
              id: "s-1",
              taskId: "t-1",
              mediaType: "image/png",
              width: 100,
              height: 50,
              base64: png,
              capturedAt: "2026-12-20T00:00:00Z",
            },
          ],
        }),
      });
    const adapter = new SavvyProcessAdapter({ runner });
    const events = await adapter.events("t-1");
    expect(events[0]!.message).toBe("typed Bearer [REDACTED]");
    const shots = await adapter.screenshots("t-1");
    expect(shots[0]!.data).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  it("rejects empty intents and control characters before spawning", async () => {
    const runner = new ScriptedRunner();
    const adapter = new SavvyProcessAdapter({ runner });
    await expect(adapter.startTask({ intent: "  " })).rejects.toMatchObject({ code: "unsupported" });
    await expect(adapter.status("bad\nid")).rejects.toMatchObject({ code: "unsupported" });
    expect(runner.calls).toHaveLength(0);
  });
});
