import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandExecutor } from "../src/runner/executors.ts";
import type { ExecutorInput } from "../src/runner/executors.ts";
import type { RelayLegContext } from "../src/runner/types.ts";
import {
  BwrapRunnerSandbox,
  resolveRunnerSandboxPolicy,
  selectRunnerSandbox,
  type RunnerSandboxAdapter,
  type RunnerSandboxExecOptions,
  type RunnerSandboxExecResult,
} from "../src/runner/sandbox.ts";
import { createExecutorFromConfig, parseArgs } from "../src/runner/cli.ts";
import { skipUnlessBwrap } from "./built-cli.ts";

function makeInput(prompt: string | null, extra: Partial<ExecutorInput> = {}): ExecutorInput {
  return {
    run: { id: "arun_test" },
    automation: prompt === null ? null : { id: "auto_test", name: "test", prompt },
    checkpoint: null,
    onCheckpoint: async () => {},
    ...extra,
  };
}

class RecordingRunnerSandbox implements RunnerSandboxAdapter {
  readonly name = "recording";
  calls: RunnerSandboxExecOptions[] = [];
  availableFlag = true;
  reason = "recording adapter ready";
  async availability() {
    return { available: this.availableFlag, reason: this.reason };
  }
  async exec(opts: RunnerSandboxExecOptions): Promise<RunnerSandboxExecResult> {
    this.calls.push(opts);
    return {
      stdout: "sandboxed-ok\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      aborted: false,
      platform: "recording",
    };
  }
}

function makeRelay(): RelayLegContext {
  return {
    runId: "arun_relay",
    relayId: "rly_test",
    legId: "rleg_test",
    legNumber: 1,
    slotIndex: 0,
    goalPrompt: "Minimize the numeric artifact.",
    direction: "minimize",
    targetScore: 50,
    baseScore: 100,
    baseArtifact: { filename: "artifact.txt", content: "100", sha256: "sha_100" },
    avatarId: "avt_test",
    artifactPath: "artifact.txt",
    instructions: "Keep the artifact minimal.",
    model: "relay-model",
  };
}

test("resolveRunnerSandboxPolicy: off default, auto denies network, strict strips allow, env precedence", () => {
  assert.deepEqual(resolveRunnerSandboxPolicy({ env: {} }), {
    mode: "off",
    networkAllowed: false,
  });
  assert.deepEqual(resolveRunnerSandboxPolicy({ mode: "auto", env: {} }), {
    mode: "auto",
    networkAllowed: false,
  });
  assert.deepEqual(
    resolveRunnerSandboxPolicy({ mode: "auto", networkAllowed: true, env: {} }),
    { mode: "auto", networkAllowed: true },
  );
  assert.deepEqual(
    resolveRunnerSandboxPolicy({ mode: "strict", networkAllowed: true, env: {} }),
    { mode: "strict", networkAllowed: false },
  );
  assert.deepEqual(
    resolveRunnerSandboxPolicy({
      env: { DIRGHA_SANDBOX_MODE: "auto", DIRGHA_SANDBOX_NETWORK: "allow" },
    }),
    { mode: "auto", networkAllowed: true },
  );
  assert.deepEqual(
    resolveRunnerSandboxPolicy({
      env: { DIRGHA_SANDBOX_MODE: "strict", DIRGHA_SANDBOX_NETWORK: "allow" },
    }),
    { mode: "strict", networkAllowed: false },
  );
  assert.deepEqual(resolveRunnerSandboxPolicy({ env: { DIRGHA_SANDBOX_MODE: "bogus" } }), {
    mode: "off",
    networkAllowed: false,
  });
});

test("selectRunnerSandbox rejects an unknown adapter name", async () => {
  await assert.rejects(() => selectRunnerSandbox("docker"), /Unknown sandbox "docker"/);
  const noop = await selectRunnerSandbox("noop");
  const avail = await noop.availability();
  assert.equal(avail.available, false);
  assert.match(avail.reason, /no containment/i);
});

test("CommandExecutor auto runs through the sandbox adapter with clean env, network denied, writable workdir", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "dirgha-runner-sandbox-"));
  const saved = {
    DIRGHA_RUNNER_TOKEN: process.env.DIRGHA_RUNNER_TOKEN,
    SOME_API_KEY: process.env.SOME_API_KEY,
  };
  process.env.DIRGHA_RUNNER_TOKEN = "leak-token";
  process.env.SOME_API_KEY = "leak-key";
  try {
    const adapter = new RecordingRunnerSandbox();
    const executor = new CommandExecutor({
      command: process.execPath,
      args: ["-e", "console.log('hi')"],
      cwd: workspaceDir,
      env: { EXPLICIT_FLAG: "ok" },
      sandboxPolicy: { mode: "auto", networkAllowed: false },
      sandboxAdapter: adapter,
    });
    const result = await executor.execute(makeInput("do the thing"));
    assert.equal(result.status, "succeeded");
    assert.equal(result.output, "sandboxed-ok\n");
    assert.equal(adapter.calls.length, 1);
    const call = adapter.calls[0]!;
    assert.equal(call.cwd, workspaceDir);
    assert.deepEqual(call.writablePaths, [workspaceDir]);
    assert.equal(call.networkAllowed, false);
    assert.equal(call.stdin, "do the thing");
    assert.equal(call.env.EXPLICIT_FLAG, "ok");
    assert.equal(call.env.DIRGHA_RUNNER_TOKEN, undefined, "ambient runner token not passed");
    assert.equal(call.env.SOME_API_KEY, undefined, "ambient API key not passed");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("CommandExecutor strict fails closed when the adapter is unavailable (never spawns)", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "dirgha-runner-strict-"));
  try {
    const marker = join(workspaceDir, "should-not-exist");
    const adapter = new RecordingRunnerSandbox();
    adapter.availableFlag = false;
    adapter.reason = "bubblewrap binary not found or not executable at /usr/bin/bwrap";
    const executor = new CommandExecutor({
      command: "/bin/sh",
      args: ["-c", `touch ${marker}`],
      cwd: workspaceDir,
      sandboxPolicy: { mode: "strict", networkAllowed: false },
      sandboxAdapter: adapter,
    });
    const result = await executor.execute(makeInput("try"));
    assert.equal(result.status, "failed");
    assert.equal(result.errorClass, "sandbox_unavailable");
    assert.equal(result.retryable, false);
    assert.match(result.error ?? "", /Strict sandbox mode refused execution/);
    assert.match(result.error ?? "", /bubblewrap binary not found/);
    assert.equal(adapter.calls.length, 0);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("CommandExecutor auto also fails closed when the adapter is unavailable", async () => {
  const adapter = new RecordingRunnerSandbox();
  adapter.availableFlag = false;
  adapter.reason = "namespaces disabled";
  const executor = new CommandExecutor({
    command: "/bin/echo",
    args: ["hi"],
    sandboxPolicy: { mode: "auto", networkAllowed: false },
    sandboxAdapter: adapter,
  });
  const result = await executor.execute(makeInput("try"));
  assert.equal(result.status, "failed");
  assert.equal(result.errorClass, "sandbox_unavailable");
  assert.match(result.error ?? "", /Sandbox mode refused execution/);
  assert.match(result.error ?? "", /namespaces disabled/);
  assert.equal(adapter.calls.length, 0);
});

test("CommandExecutor strict ignores a network opt-in; auto honours it", async () => {
  const strict = new RecordingRunnerSandbox();
  const strictExec = new CommandExecutor({
    command: "/bin/echo",
    sandboxPolicy: { mode: "strict", networkAllowed: true },
    sandboxAdapter: strict,
  });
  await strictExec.execute(makeInput("hi"));
  assert.equal(strict.calls[0]!.networkAllowed, false);

  const auto = new RecordingRunnerSandbox();
  const autoExec = new CommandExecutor({
    command: "/bin/echo",
    sandboxPolicy: { mode: "auto", networkAllowed: true },
    sandboxAdapter: auto,
  });
  await autoExec.execute(makeInput("hi"));
  assert.equal(auto.calls[0]!.networkAllowed, true);
});

test("CommandExecutor unknown adapter override fails closed (no silent fallback)", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "dirgha-runner-unknown-"));
  const saved = process.env.DIRGHA_SANDBOX;
  process.env.DIRGHA_SANDBOX = "docker";
  try {
    const marker = join(workspaceDir, "should-not-exist");
    const executor = new CommandExecutor({
      command: "/bin/sh",
      args: ["-c", `touch ${marker}`],
      cwd: workspaceDir,
      sandboxPolicy: { mode: "auto", networkAllowed: false },
    });
    const result = await executor.execute(makeInput("try"));
    assert.equal(result.status, "failed");
    assert.equal(result.errorClass, "sandbox_unavailable");
    assert.match(result.error ?? "", /Unknown sandbox "docker"/);
    assert.equal(existsSync(marker), false);
  } finally {
    if (saved === undefined) delete process.env.DIRGHA_SANDBOX;
    else process.env.DIRGHA_SANDBOX = saved;
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("CommandExecutor relay sandbox call receives clean env and returns rewritten artifact", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "dirgha-runner-relay-sandbox-"));
  const saved = process.env.DIRGHA_RUNNER_TOKEN;
  process.env.DIRGHA_RUNNER_TOKEN = "leak-relay-token";
  try {
    writeFileSync(join(workspaceDir, "artifact.txt"), "100", "utf8");
    const adapter = new RecordingRunnerSandbox();
    adapter.exec = async (opts: RunnerSandboxExecOptions) => {
      adapter.calls.push(opts);
      writeFileSync(join(workspaceDir, "artifact.txt"), "90", "utf8");
      return {
        stdout: "ok",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        aborted: false,
        platform: "recording",
      };
    };
    const executor = new CommandExecutor({
      command: process.execPath,
      args: ["-e", "noop"],
      sandboxPolicy: { mode: "strict", networkAllowed: false },
      sandboxAdapter: adapter,
    });
    const result = await executor.execute(
      makeInput("ignored routine", { relay: makeRelay(), workspaceDir }),
    );
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.artifact, { content: "90", filename: "artifact.txt" });
    assert.equal(adapter.calls.length, 1);
    assert.equal(adapter.calls[0]!.env.DIRGHA_RUNNER_TOKEN, undefined);
    assert.equal(adapter.calls[0]!.cwd, workspaceDir);
    assert.equal(readFileSync(join(workspaceDir, "artifact.txt"), "utf8"), "90");
  } finally {
    if (saved === undefined) delete process.env.DIRGHA_RUNNER_TOKEN;
    else process.env.DIRGHA_RUNNER_TOKEN = saved;
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("CommandExecutor explicit off bypasses the sandbox adapter and spawns directly", async () => {
  const adapter = new RecordingRunnerSandbox();
  const executor = new CommandExecutor({
    command: process.execPath,
    args: ["-e", "console.log('direct-ok')"],
    sandboxPolicy: { mode: "off", networkAllowed: false },
    sandboxAdapter: adapter,
  });
  const result = await executor.execute(makeInput("hi"));
  assert.equal(result.status, "succeeded");
  assert.match(result.output ?? "", /direct-ok/);
  assert.equal(adapter.calls.length, 0);
});

test("CLI parses --sandbox-mode and rejects an invalid mode", async () => {
  const parsed = parseArgs(["--workspace", "ws_1", "--sandbox-mode", "strict"], {});
  assert.equal(parsed.flags["--sandbox-mode"], "strict");
  await assert.rejects(
    () => createExecutorFromConfig({ "--sandbox-mode": "banana" }, {}),
    /--sandbox-mode must be off, auto, or strict/,
  );
  const configured = await createExecutorFromConfig(
    { "--command": process.execPath, "--args": "[]", "--sandbox-mode": "strict" },
    {},
  );
  assert.equal(typeof configured.execute, "function");
});

test("BwrapRunnerSandbox integration (skips honestly when unavailable)", async (t) => {
  const sb = new BwrapRunnerSandbox();
  const avail = await sb.availability();
  if (skipUnlessBwrap(t, avail)) return;
  const work = mkdtempSync(join(tmpdir(), "dirgha-runner-bwrap-"));
  const host = mkdtempSync(join(tmpdir(), "dirgha-runner-host-"));
  try {
    const res = await sb.exec({
      command: ["/bin/sh", "-c", "printf ok > out.txt"],
      cwd: work,
      env: { PATH: "/usr/bin:/bin" },
      writablePaths: [work],
      networkAllowed: false,
      timeoutMs: 10_000,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(readFileSync(join(work, "out.txt"), "utf8"), "ok");

    const hostFile = join(host, "ro.txt");
    writeFileSync(hostFile, "keep", "utf8");
    const denied = await sb.exec({
      command: ["/bin/sh", "-c", `printf bad > ${hostFile}`],
      cwd: work,
      env: { PATH: "/usr/bin:/bin" },
      writablePaths: [work],
      networkAllowed: false,
      timeoutMs: 10_000,
    });
    assert.notEqual(denied.exitCode, 0);
    assert.equal(readFileSync(hostFile, "utf8"), "keep");
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(host, { recursive: true, force: true });
  }
});
