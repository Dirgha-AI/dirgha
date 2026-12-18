import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandExecutor, HttpExecutor, MockExecutor } from "../src/runner/executors.ts";
import type { ExecutorInput, ExecutorResult } from "../src/runner/executors.ts";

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
