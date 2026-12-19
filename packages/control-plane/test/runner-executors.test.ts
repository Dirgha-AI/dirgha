import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandExecutor, HttpExecutor, MockExecutor } from "../src/runner/executors.ts";
import type { ExecutorInput, ExecutorResult, RunnerAvatar } from "../src/runner/executors.ts";
import type { RelayLegContext } from "../src/runner/types.ts";
import { createExecutorFromConfig, parseArgs } from "../src/runner/cli.ts";

function makeAvatar(overrides: Partial<RunnerAvatar> = {}): RunnerAvatar {
  return {
    id: "avt_test",
    name: "Ada",
    role: "Release Captain",
    instructions: "Always verify every gate before reporting.",
    model: "avatar-model",
    status: "idle",
    ...overrides,
  };
}

function makeInput(prompt: string | null, extra: Partial<ExecutorInput> = {}): ExecutorInput {
  return {
    run: { id: "arun_test" },
    automation: prompt === null ? null : { id: "auto_test", name: "test", prompt },
    checkpoint: null,
    onCheckpoint: async () => {},
    ...extra,
  };
}

test("MockExecutor records calls and returns handler result", async () => {
  const seen: ExecutorInput[] = [];
  const executor = new MockExecutor(async (input) => ({
    status: "succeeded",
    output: `ran:${input.automation?.prompt}`,
  }), seen);
  const input = makeInput("hello");
  const result = await executor.execute(input);
  assert.deepEqual(result, { status: "succeeded", output: "ran:hello" });
  assert.equal(executor.calls.length, 1);
  assert.equal(executor.calls[0], input);
  assert.equal(seen, executor.calls);
});

test("CommandExecutor writes prompt to stdin and captures stdout", async () => {
  const script = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log('GOT:'+d.trim())})";
  const executor = new CommandExecutor({
    command: process.execPath,
    args: ["-e", script],
    promptVia: "stdin",
  });
  const result = await executor.execute(makeInput("hello runner"));
  assert.equal(result.status, "succeeded");
  assert.match(result.output ?? "", /GOT:hello runner/);
});

test("Command and HTTP executors reject missing automations", async () => {
  const commandExecutor = new CommandExecutor({
    command: process.execPath,
    args: ["-e", "process.exit(0)"],
  });
  const commandResult = await commandExecutor.execute(makeInput(null));
  assert.deepEqual(commandResult, {
    status: "failed",
    error: "no_automation",
    errorClass: "no_automation",
    retryable: false,
  });

  const httpExecutor = new HttpExecutor({
    baseUrl: "https://router.example/v1",
    model: "test-model",
    fetchImpl: (async () => {
      throw new Error("should not fetch");
    }) as typeof fetch,
  });
  const httpResult = await httpExecutor.execute(makeInput(null));
  assert.deepEqual(httpResult, {
    status: "failed",
    error: "no_automation",
    errorClass: "no_automation",
    retryable: false,
  });
});

test("CommandExecutor maps non-zero exit to non-retryable command_exit", async () => {
  const executor = new CommandExecutor({
    command: process.execPath,
    args: ["-e", "process.stderr.write('boom');process.exit(3)"],
  });
  const result = await executor.execute(makeInput("please fail"));
  assert.equal(result.status, "failed");
  assert.equal(result.errorClass, "command_exit");
  assert.equal(result.retryable, false);
  assert.match(result.error ?? "", /boom/);
});

test("CommandExecutor times out and kills the child", async () => {
  const executor = new CommandExecutor({
    command: process.execPath,
    args: ["-e", "setTimeout(()=>{}, 5000)"],
    timeoutMs: 50,
  });
  const started = Date.now();
  const result = await executor.execute(makeInput("slow prompt"));
  const elapsed = Date.now() - started;
  assert.equal(result.status, "failed");
  assert.equal(result.errorClass, "timeout");
  assert.equal(result.retryable, true);
  assert.ok(elapsed < 1000, `timeout took ${elapsed}ms`);
});

test("CommandExecutor supports promptVia arg", async () => {
  const script = "console.log('ARG:' + process.argv[1])";
  const executor = new CommandExecutor({
    command: process.execPath,
    args: ["-e", script],
    promptVia: "arg",
  });
  const result = await executor.execute(makeInput("arg prompt"));
  assert.equal(result.status, "succeeded");
  assert.match(result.output ?? "", /ARG:arg prompt/);
});

test("HttpExecutor sends the contract request and parses or truncates content", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  let call = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init: init ?? {} });
    call += 1;
    const content = call === 1 ? "hello from model" : "0123456789abcdef";
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const executor = new HttpExecutor({
    baseUrl: "https://router.example/v1/",
    apiKey: "sk-test-secret",
    model: "test-model",
    systemPrompt: "be brief",
    headers: { "x-extra": "1" },
    fetchImpl,
  });
  const result = await executor.execute(makeInput("hello"));
  assert.deepEqual(result, { status: "succeeded", output: "hello from model" });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://router.example/v1/chat/completions");
  assert.equal(requests[0].init.method, "POST");
  const headers = new Headers(requests[0].init.headers);
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("authorization"), "Bearer sk-test-secret");
  assert.equal(headers.get("x-extra"), "1");
  const body = JSON.parse(String(requests[0].init.body)) as {
    model: string;
    stream: boolean;
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(body.model, "test-model");
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages, [
    { role: "system", content: "be brief" },
    { role: "user", content: "hello" },
  ]);

  const truncating = new HttpExecutor({
    baseUrl: "https://router.example/v1",
    model: "test-model",
    maxOutputChars: 5,
    fetchImpl,
  });
  const truncated = await truncating.execute(makeInput("hello"));
  assert.deepEqual(truncated, { status: "succeeded", output: "01234" });
});

test("HttpExecutor maps 2xx, 429, 400 and 5xx responses safely", async () => {
  const makeExecutor = (status: number, bodyText: string): HttpExecutor =>
    new HttpExecutor({
      baseUrl: "https://router.example/v1",
      apiKey: "sk-test-secret",
      model: "test-model",
      fetchImpl: (async () =>
        new Response(bodyText, { status })) as typeof fetch,
    });

  const tooMany = await makeExecutor(429, "rate limited").execute(makeInput("hi"));
  assert.equal(tooMany.status, "failed");
  assert.equal(tooMany.errorClass, "http_429");
  assert.equal(tooMany.retryable, true);

  const serverError = await makeExecutor(500, "upstream broke").execute(makeInput("hi"));
  assert.equal(serverError.status, "failed");
  assert.equal(serverError.errorClass, "http_500");
  assert.equal(serverError.retryable, true);

  const badRequest = await makeExecutor(
    400,
    "invalid key sk-test-secret rejected",
  ).execute(makeInput("hi"));
  assert.equal(badRequest.status, "failed");
  assert.equal(badRequest.errorClass, "http_400");
  assert.equal(badRequest.retryable, false);
  assert.ok(!(badRequest.error ?? "").includes("sk-test-secret"));
  assert.match(badRequest.error ?? "", /\[redacted\]/);
});

test("HttpExecutor handles bad responses and network errors", async () => {
  const missingChoices = new HttpExecutor({
    baseUrl: "https://router.example/v1",
    model: "test-model",
    fetchImpl: (async () =>
      new Response(JSON.stringify({ choices: [] }), { status: 200 })) as typeof fetch,
  });
  const bad = await missingChoices.execute(makeInput("hi"));
  assert.equal(bad.status, "failed");
  assert.equal(bad.errorClass, "bad_response");
  assert.equal(bad.retryable, true);

  const network = new HttpExecutor({
    baseUrl: "https://router.example/v1",
    apiKey: "sk-test-secret",
    model: "test-model",
    fetchImpl: (async () => {
      throw new Error("connect failed for sk-test-secret");
    }) as typeof fetch,
  });
  const failed: ExecutorResult = await network.execute(makeInput("hi"));
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorClass, "network");
  assert.equal(failed.retryable, true);
  assert.ok(!(failed.error ?? "").includes("sk-test-secret"));
  assert.match(failed.error ?? "", /\[redacted\]/);
});

test("HttpExecutor maps timeout aborts to retryable timeout", async () => {
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })) as typeof fetch;

  const executor = new HttpExecutor({
    baseUrl: "https://router.example/v1",
    model: "test-model",
    timeoutMs: 30,
    fetchImpl,
  });
  const started = Date.now();
  const result = await executor.execute(makeInput("hang"));
  const elapsed = Date.now() - started;
  assert.equal(result.status, "failed");
  assert.equal(result.errorClass, "timeout");
  assert.equal(result.retryable, true);
  assert.ok(elapsed < 1000, `timeout took ${elapsed}ms`);
});

test("CommandExecutor prefixes avatar context to the stdin prompt", async () => {
  const script = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log('GOT:'+d)})";
  const executor = new CommandExecutor({
    command: process.execPath,
    args: ["-e", script],
    promptVia: "stdin",
  });
  const avatar = makeAvatar();
  const result = await executor.execute(makeInput("check release", { avatar }));
  assert.equal(result.status, "succeeded");
  assert.equal(
    result.output?.trim(),
    "GOT:You are Ada (Release Captain).\nAlways verify every gate before reporting.\n\nRoutine:\ncheck release",
  );

  const missing = await executor.execute(makeInput(null, { avatar }));
  assert.deepEqual(missing, {
    status: "failed",
    error: "no_automation",
    errorClass: "no_automation",
    retryable: false,
  });
});

test("HttpExecutor uses the avatar model and instructions with fallbacks", async () => {
  const bodies: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const executor = new HttpExecutor({
    baseUrl: "https://router.example/v1",
    model: "fallback-model",
    systemPrompt: "fallback prompt",
    fetchImpl,
  });
  const avatar = makeAvatar();
  const result = await executor.execute(makeInput("routine prompt", { avatar }));
  assert.deepEqual(result, { status: "succeeded", output: "ok" });
  assert.equal(bodies[0].model, "avatar-model");
  assert.deepEqual(bodies[0].messages, [
    { role: "system", content: "Always verify every gate before reporting." },
    { role: "user", content: "routine prompt" },
  ]);

  const blankAvatar = makeAvatar({ model: "", instructions: "" });
  await executor.execute(makeInput("routine prompt", { avatar: blankAvatar }));
  assert.equal(bodies[1].model, "fallback-model");
  assert.deepEqual(bodies[1].messages, [
    { role: "system", content: "fallback prompt" },
    { role: "user", content: "routine prompt" },
  ]);

  await executor.execute(makeInput("routine prompt", { avatar: null }));
  assert.equal(bodies[2].model, "fallback-model");
  assert.deepEqual(bodies[2].messages, [
    { role: "system", content: "fallback prompt" },
    { role: "user", content: "routine prompt" },
  ]);
});

function makeRelay(overrides: Partial<RelayLegContext> = {}): RelayLegContext {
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
    ...overrides,
  };
}

test("CommandExecutor relay runs in the clean workspace with a minimal env and returns the rewritten artifact", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "dirgha-command-relay-"));
  const saved: Record<string, string | undefined> = {
    OPENCODE_SESSION: process.env.OPENCODE_SESSION,
    DIRGHA_RUNNER_TOKEN: process.env.DIRGHA_RUNNER_TOKEN,
    MODEL_API_KEY: process.env.MODEL_API_KEY,
    SOME_TOKEN: process.env.SOME_TOKEN,
  };
  process.env.OPENCODE_SESSION = "leak-session";
  process.env.DIRGHA_RUNNER_TOKEN = "leak-runner-token";
  process.env.MODEL_API_KEY = "leak-key";
  process.env.SOME_TOKEN = "leak-token";
  try {
    writeFileSync(join(workspaceDir, "artifact.txt"), "100", "utf8");
    const script = [
      "const fs=require('node:fs');",
      "const base=fs.readFileSync('artifact.txt','utf8');",
      "const improved=String(Number(base)-10);",
      "fs.writeFileSync('artifact.txt', improved);",
      "console.log(JSON.stringify({cwd:process.cwd(),home:process.env.HOME,userprofile:process.env.USERPROFILE,tmpdir:process.env.TMPDIR,tmp:process.env.TMP,opencode:process.env.OPENCODE_SESSION??null,dirgha:process.env.DIRGHA_RUNNER_TOKEN??null,apiKey:process.env.MODEL_API_KEY??null,token:process.env.SOME_TOKEN??null,explicit:process.env.EXPLICIT_FLAG??null}));",
    ].join("");
    const executor = new CommandExecutor({
      command: process.execPath,
      args: ["-e", script],
      env: { EXPLICIT_FLAG: "ok" },
    });
    const input = makeInput("automation prompt that must not be used", {
      relay: makeRelay(),
      workspaceDir,
      avatar: makeAvatar(),
    });
    const result = await executor.execute(input);
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual(result.artifact, { content: "90", filename: "artifact.txt" });
    const report = JSON.parse(String(result.output).trim()) as Record<string, unknown>;
    assert.equal(report.cwd, workspaceDir);
    assert.equal(report.home, workspaceDir);
    assert.equal(report.userprofile, workspaceDir);
    assert.equal(report.tmpdir, workspaceDir);
    assert.equal(report.tmp, workspaceDir);
    assert.equal(report.opencode, null, "OPENCODE_* stripped from relay env");
    assert.equal(report.dirgha, null, "DIRGHA_* stripped from relay env");
    assert.equal(report.apiKey, null, "*_API_KEY stripped from relay env");
    assert.equal(report.token, null, "*_TOKEN stripped from relay env");
    assert.equal(report.explicit, "ok", "explicit options.env is kept");
    assert.equal(readFileSync(join(workspaceDir, "artifact.txt"), "utf8"), "90");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("CommandExecutor relay keeps the base prompt/brief clean and falls back to stdout when the artifact is unchanged", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "dirgha-command-relay-"));
  try {
    writeFileSync(join(workspaceDir, "artifact.txt"), "100", "utf8");
    const captureScript = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log(JSON.stringify({prompt:d}))})";
    const capturing = new CommandExecutor({ command: process.execPath, args: ["-e", captureScript] });
    const captured = await capturing.execute(makeInput("ignored routine", { relay: makeRelay(), workspaceDir }));
    assert.equal(captured.status, "succeeded");
    assert.equal(captured.artifact, undefined, "unchanged artifact file is not returned as a candidate");
    const parsed = JSON.parse(String(captured.output).trim()) as { prompt: string };
    assert.match(parsed.prompt, /Minimize the numeric artifact\./);
    assert.match(parsed.prompt, /Objective direction: minimize \(lower is better\)/);
    assert.match(parsed.prompt, /Current best score: 100\./);
    assert.match(parsed.prompt, /Target score: 50\./);
    assert.match(parsed.prompt, /----- BEGIN ARTIFACT -----\n100\n----- END ARTIFACT -----/);
    assert.match(parsed.prompt, /Keep the artifact minimal\./);
    assert.match(parsed.prompt, /Replace `artifact\.txt` with the complete improved artifact/);
    assert.equal(parsed.prompt.includes("ignored routine"), false, "non-relay automation prompt is not used");
    assert.equal(/evaluator_cmd|evaluatorCmd/i.test(parsed.prompt), false);
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("HttpExecutor relay sends the static envelope plus brief and extracts fenced or full artifacts", async () => {
  const bodies: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  const responses = [
    "intro\n<<<ARTIFACT>>>\n{\"x\":40,\"idea\":\"hybrid\"}\n<<<END_ARTIFACT>>>\noutro",
    "  {\"x\":41,\"idea\":\"hybrid\"}  ",
  ];
  let call = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const content = responses[call] ?? "";
    call += 1;
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const executor = new HttpExecutor({
    baseUrl: "https://router.example/v1",
    model: "fallback-model",
    systemPrompt: "fallback prompt",
    fetchImpl,
  });
  const relay = makeRelay({ direction: "minimize", targetScore: 12 });
  const first = await executor.execute(makeInput("ignored routine", { relay, avatar: makeAvatar() }));
  assert.equal(first.status, "succeeded");
  assert.equal(first.artifact?.content, "{\"x\":40,\"idea\":\"hybrid\"}");
  assert.equal(first.artifact?.filename, "artifact.txt");
  assert.equal(bodies[0]?.model, "relay-model");
  assert.equal(bodies[0]?.messages.length, 2);
  assert.equal(bodies[0]?.messages[0]?.role, "system");
  assert.match(bodies[0]?.messages[0]?.content ?? "", /improving a candidate artifact against a numeric score/);
  assert.match(bodies[0]?.messages[0]?.content ?? "", /Target score: 12\./);
  assert.match(bodies[0]?.messages[0]?.content ?? "", /Keep the artifact minimal\./);
  assert.equal(bodies[0]?.messages[1]?.role, "user");
  assert.match(bodies[0]?.messages[1]?.content ?? "", /Minimize the numeric artifact\./);
  assert.match(bodies[0]?.messages[1]?.content ?? "", /<<<ARTIFACT>>>/);
  assert.equal((bodies[0]?.messages[1]?.content ?? "").includes("ignored routine"), false);

  const second = await executor.execute(makeInput("ignored routine", { relay }));
  assert.equal(second.status, "succeeded");
  assert.equal(second.artifact?.content, "{\"x\":41,\"idea\":\"hybrid\"}");
  assert.equal(bodies[1]?.model, "relay-model", "relay snapshot model used without an avatar");
});

test("parseArgs and main config accept --relay-workspace-root and DIRGHA_RUNNER_RELAY_ROOT", () => {
  const fromFlag = parseArgs(["--workspace", "ws_1", "--relay-workspace-root", "/tmp/relay-root"], {});
  assert.equal(fromFlag.relayWorkspaceRoot, "/tmp/relay-root");
  assert.equal(fromFlag.flags["--relay-workspace-root"], "/tmp/relay-root");
  const fromEnv = parseArgs(["--workspace", "ws_1"], { DIRGHA_RUNNER_RELAY_ROOT: "/tmp/env-relay-root" });
  assert.equal(fromEnv.relayWorkspaceRoot, "/tmp/env-relay-root");
  const absent = parseArgs(["--workspace", "ws_1"], {});
  assert.equal(absent.relayWorkspaceRoot, undefined);
});

test("createExecutorFromConfig builds command and http executors without running them", async () => {
  const commandDefault = await createExecutorFromConfig({}, {});
  assert.ok(commandDefault instanceof CommandExecutor);
  assert.equal(typeof commandDefault.execute, "function");

  const commandWithFlags = await createExecutorFromConfig(
    {
      "--executor": "command",
      "--command": process.execPath,
      "--args": JSON.stringify(["-e", "process.exit(0)"]),
      "--cwd": process.cwd(),
      "--timeout-ms": "5000",
    },
    {},
  );
  assert.ok(commandWithFlags instanceof CommandExecutor);

  const httpFromFlags = await createExecutorFromConfig(
    {
      "--executor": "http",
      "--model": "test-model",
      "--model-base-url": "https://router.example/v1",
      "--model-api-key": "sk-test",
      "--system-prompt": "be brief",
      "--timeout-ms": "2500",
    },
    {},
  );
  assert.ok(httpFromFlags instanceof HttpExecutor);

  const httpFromEnv = await createExecutorFromConfig(
    {},
    {
      DIRGHA_RUNNER_EXECUTOR: "http",
      DIRGHA_RUNNER_MODEL: "test-model",
      DIRGHA_MODEL_BASE_URL: "https://router.example/v1",
      DIRGHA_MODEL_API_KEY: "sk-test",
      DIRGHA_RUNNER_SYSTEM_PROMPT: "be brief",
    },
  );
  assert.ok(httpFromEnv instanceof HttpExecutor);

  const httpFromBareFlags = await createExecutorFromConfig(
    { executor: "http", model: "test-model", "model-base-url": "https://router.example/v1" },
    {},
  );
  assert.ok(httpFromBareFlags instanceof HttpExecutor);

  await assert.rejects(() => createExecutorFromConfig({ "--executor": "http" }, {}), /Missing model base URL/);
  await assert.rejects(() => createExecutorFromConfig({ "--executor": "other" }, {}), /command or http/);
  await assert.rejects(
    () => createExecutorFromConfig({ "--executor": "command", "--timeout-ms": "0" }, {}),
    /positive integer/,
  );
});
