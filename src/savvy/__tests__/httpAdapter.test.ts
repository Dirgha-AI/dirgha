/**
 * Contract tests for `SavvyHttpAdapter` against the real engine task API.
 *
 * Route/body/error expectations mirror Dirgha-AI/savvy `docs/task-api.md` and
 * `task_http.py` (PR #21). The route table itself is pinned separately by
 * `contract.test.ts` against the copied fixture; these tests pin behaviour.
 */
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SavvyBridgeError,
  SavvyHttpAdapter,
  resolveSavvyEndpoint,
  type FetchLike,
  type FetchResponseLike,
  type ReadableStreamLike,
} from "../bridge.js";

const TOKEN = "local-bearer-token";
const TASK_ID = "t-1";

interface RecordedCall {
  url: string;
  path: string;
  query: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "savvy-http-"));
  tempDirs.push(dir);
  return dir;
}

function tokenFile(contents = `${TOKEN}\n`, mode = 0o600): string {
  const path = join(tempDir(), "token");
  writeFileSync(path, contents, { mode });
  chmodSync(path, mode);
  return path;
}

function jsonResponse(value: unknown, status = 200): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof value === "string" ? value : JSON.stringify(value)),
  };
}

function streamResponse(chunks: readonly string[]): FetchResponseLike {
  let index = 0;
  const body: ReadableStreamLike = {
    getReader: () => ({
      read: async () => {
        if (index >= chunks.length) return { done: true };
        const value = new TextEncoder().encode(chunks[index]!);
        index += 1;
        return { done: false, value };
      },
      releaseLock: () => {},
    }),
  };
  return {
    ok: true,
    status: 200,
    text: async () => chunks.join(""),
    body,
  };
}

function scriptedFetch(
  responder: (call: RecordedCall) => FetchResponseLike | Promise<FetchResponseLike>,
): { fetchFn: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    const call: RecordedCall = {
      url,
      path: parsed.pathname,
      query: parsed.search,
      method: init.method,
      headers: init.headers,
      body: init.body,
    };
    calls.push(call);
    return responder(call);
  };
  return { fetchFn, calls };
}

function engineStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: TASK_ID,
    state: "running",
    status: "running",
    goal: "open settings",
    created_at: 1_700_000_000,
    updated_at: 1_700_000_001,
    event_count: 1,
    event_seq: 0,
    pending_requests: [],
    answered_requests: [],
    action_count: 0,
    screenshot_count: 0,
    ...overrides,
  };
}

function engineEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 1,
    task_id: TASK_ID,
    kind: "task.injected",
    ts: 1_700_000_002,
    data: { message: "focus the address bar" },
    ...overrides,
  };
}

function engineArtifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const sha = "a".repeat(64);
  return {
    seq: 4,
    ts: 1_700_000_003,
    artifact_kind: "screenshot",
    artifact_name: "shot-1",
    media_type: "image/png",
    artifact_sha256: sha,
    sha256: sha,
    artifact_size: 1234,
    artifact_path: "/state/artifacts/screenshots/shot-1.png",
    path: "/state/artifacts/screenshots/shot-1.png",
    relative_path: "screenshots/shot-1.png",
    receipt_hash: "b".repeat(64),
    ...overrides,
  };
}

function actionOutcome(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: TASK_ID,
    state: "running",
    status: "executed",
    code: "",
    reason_code: "",
    reason: "",
    action_hash: "c".repeat(64),
    action_kind: "observe",
    event: engineEvent({ seq: 5, kind: "action.result", data: { status: "executed" } }),
    ...overrides,
  };
}

function adapter(
  fetchFn: FetchLike,
  options: { tokenFile?: string; token?: string; timeoutMs?: number } = {},
): SavvyHttpAdapter {
  return new SavvyHttpAdapter({
    baseUrl: "http://127.0.0.1:8765",
    tokenFile: options.tokenFile,
    token: options.tokenFile ? undefined : (options.token ?? TOKEN),
    fetchFn,
    timeoutMs: options.timeoutMs,
  });
}

describe("resolveSavvyEndpoint", () => {
  it("accepts loopback endpoints and refuses non-local ones by default", () => {
    expect(resolveSavvyEndpoint("http://127.0.0.1:8765/").baseUrl).toBe(
      "http://127.0.0.1:8765",
    );
    expect(resolveSavvyEndpoint("http://localhost:8765").baseUrl).toBe(
      "http://localhost:8765",
    );
    expect(resolveSavvyEndpoint("http://[::1]:8765").loopback).toBe(true);
    expect(() => resolveSavvyEndpoint("http://192.168.1.20:8765")).toThrowError(
      /refusing non-local Savvy endpoint/,
    );
    expect(() => resolveSavvyEndpoint("http://0.0.0.0:8765")).toThrowError(
      /refusing non-local Savvy endpoint/,
    );
    expect(
      resolveSavvyEndpoint("https://savvy.example.com", {
        allowNonLocalEndpoints: true,
      }).loopback,
    ).toBe(false);
  });

  it("refuses credentials in URLs and non-HTTP schemes", () => {
    expect(() => resolveSavvyEndpoint("http://user:pass@127.0.0.1:8765")).toThrowError(
      /credentials/,
    );
    expect(() => resolveSavvyEndpoint("file:///tmp/savvy.sock")).toThrowError(
      /unsupported protocol/,
    );
    expect(() => resolveSavvyEndpoint("not a url")).toThrowError(/not a valid URL/);
  });

  it("refuses to construct against a non-local endpoint", () => {
    expect(
      () =>
        new SavvyHttpAdapter({
          baseUrl: "http://10.0.0.5:8765",
          fetchFn: async () => jsonResponse({}),
        }),
    ).toThrowError(/refusing non-local/);
  });
});

describe("SavvyHttpAdapter: engine verbs", () => {
  it("speaks the exact route, method and body for every documented verb", async () => {
    const { fetchFn, calls } = scriptedFetch((call) => {
      if (call.path === "/task/start") return jsonResponse(engineStatus());
      if (call.path === "/task/status") return jsonResponse(engineStatus());
      if (call.path === "/task/pause") {
        return jsonResponse(engineStatus({ state: "paused", status: "paused" }));
      }
      if (call.path === "/task/resume") return jsonResponse(engineStatus());
      if (call.path === "/task/stop") {
        return jsonResponse(engineStatus({ state: "stopped", status: "stopped" }));
      }
      if (call.path === "/task/inject") {
        return jsonResponse({
          task_id: TASK_ID,
          state: "running",
          status: "running",
          event: engineEvent(),
        });
      }
      if (call.path === "/task/respond") {
        return jsonResponse({
          task_id: TASK_ID,
          request_id: "req-1",
          response: "report.csv",
          state: "running",
          status: "running",
          event: engineEvent({ kind: "task.responded" }),
        });
      }
      if (call.path === "/task/request-input") {
        return jsonResponse({
          task_id: TASK_ID,
          request_id: "req-1",
          state: "running",
          status: "running",
        });
      }
      if (call.path === "/task/events") {
        return jsonResponse({ task_id: TASK_ID, events: [engineEvent()] });
      }
      if (call.path === "/task/screenshots" && call.method === "GET") {
        return jsonResponse({ task_id: TASK_ID, screenshots: [engineArtifact()] });
      }
      if (call.path === "/task/screenshots" && call.method === "POST") {
        return jsonResponse(engineArtifact());
      }
      if (call.path === "/task/action") return jsonResponse(actionOutcome());
      if (call.path === "/task/approval") {
        return jsonResponse({
          approval_id: "ap-123",
          action_hash: "c".repeat(64),
          risk: "mutating",
          gate_decision: "confirm",
          expires_at: 1_700_000_120,
          source: "human",
        });
      }
      return jsonResponse({ error: "not found", code: "not_found" }, 404);
    });
    const client = adapter(fetchFn);

    await client.startTask({ intent: "open settings", taskId: TASK_ID });
    await client.status(TASK_ID);
    await client.pause(TASK_ID);
    await client.resume(TASK_ID);
    await client.stop(TASK_ID);
    await client.inject({ taskId: TASK_ID, text: "focus the address bar" });
    await client.respond({ taskId: TASK_ID, approvalId: "req-1", decision: "approve" });
    await client.requestInput({ taskId: TASK_ID, prompt: "which file?" });
    await client.events(TASK_ID, { after: 3, limit: 10 });
    await client.screenshots(TASK_ID);
    await client.captureScreenshot({ taskId: TASK_ID, name: "shot-1" });
    await client.submitAction({
      taskId: TASK_ID,
      action: { kind: "observe", target: "screen" },
      approvalId: "ap-123",
    });
    await client.issueApproval({ taskId: TASK_ID, action: { kind: "click", text: "save" } });

    expect(
      calls.map((call) => `${call.method} ${call.path}${call.query}`),
    ).toEqual([
      "POST /task/start",
      "GET /task/status?task_id=t-1",
      "POST /task/pause",
      "POST /task/resume",
      "POST /task/stop",
      "POST /task/inject",
      "POST /task/respond",
      "POST /task/request-input",
      "GET /task/events?task_id=t-1&after=3&limit=10",
      "GET /task/screenshots?task_id=t-1",
      "POST /task/screenshots",
      "POST /task/action",
      "POST /task/approval",
    ]);
    expect(calls.map((call) => call.body)).toEqual([
      JSON.stringify({ goal: "open settings", task_id: "t-1" }),
      undefined,
      JSON.stringify({ task_id: "t-1" }),
      JSON.stringify({ task_id: "t-1" }),
      JSON.stringify({ task_id: "t-1" }),
      JSON.stringify({ task_id: "t-1", message: "focus the address bar" }),
      JSON.stringify({ message: "approve", task_id: "t-1", request_id: "req-1" }),
      JSON.stringify({ prompt: "which file?", task_id: "t-1" }),
      undefined,
      undefined,
      JSON.stringify({ name: "shot-1", task_id: "t-1" }),
      JSON.stringify({
        action: { kind: "observe", target: "screen" },
        task_id: "t-1",
        approval_id: "ap-123",
      }),
      JSON.stringify({
        action: { kind: "click", text: "save" },
        source: "human",
        task_id: "t-1",
      }),
    ]);
    // Requests are strict on write: documented snake_case fields only.
    const allowedBodyFields = new Set([
      "goal",
      "task_id",
      "message",
      "request_id",
      "prompt",
      "name",
      "action",
      "approval_id",
      "source",
    ]);
    for (const call of calls) {
      if (!call.body) continue;
      const body = JSON.parse(call.body) as Record<string, unknown>;
      for (const key of Object.keys(body)) {
        expect(allowedBodyFields.has(key)).toBe(true);
      }
    }
  });

  it("maps engine replies onto the surface contract", async () => {
    const { fetchFn } = scriptedFetch((call) => {
      if (call.path === "/task/status") return jsonResponse(engineStatus());
      if (call.path === "/task/events") {
        return jsonResponse({ task_id: TASK_ID, events: [engineEvent()] });
      }
      if (call.path === "/task/screenshots") {
        return jsonResponse({ task_id: TASK_ID, screenshots: [engineArtifact()] });
      }
      if (call.path === "/task/action") return jsonResponse(actionOutcome());
      if (call.path === "/task/approval") {
        return jsonResponse({
          approval_id: "ap-123",
          action_hash: "c".repeat(64),
          risk: "mutating",
          gate_decision: "confirm",
          expires_at: 1_700_000_120,
          source: "human",
        });
      }
      if (call.path === "/task/request-input") {
        return jsonResponse({
          task_id: TASK_ID,
          request_id: "req-9",
          state: "running",
          status: "running",
        });
      }
      return jsonResponse(engineStatus());
    });
    const client = adapter(fetchFn);

    const snapshot = await client.status(TASK_ID);
    expect(snapshot).toEqual({
      taskId: TASK_ID,
      phase: "running",
      intent: "open settings",
      target: null,
      currentStep: null,
      detail: null,
      updatedAt: new Date(1_700_000_001_000).toISOString(),
    });

    const events = await client.events(TASK_ID);
    expect(events[0]).toMatchObject({
      seq: 1,
      taskId: TASK_ID,
      kind: "action",
      message: "focus the address bar",
      at: new Date(1_700_000_002_000).toISOString(),
    });

    const shots = await client.screenshots(TASK_ID);
    expect(shots[0]).toMatchObject({
      id: "a".repeat(64),
      taskId: TASK_ID,
      mediaType: "image/png",
      width: 0,
      height: 0,
      artifactSize: 1234,
      artifactName: "shot-1",
      receiptHash: "b".repeat(64),
    });
    expect(shots[0]!.data.byteLength).toBe(0);

    const outcome = await client.submitAction({
      taskId: TASK_ID,
      action: { kind: "observe" },
    });
    expect(outcome).toMatchObject({
      taskId: TASK_ID,
      state: "running",
      status: "executed",
      actionKind: "observe",
      actionHash: "c".repeat(64),
    });
    expect(outcome.event?.seq).toBe(5);

    const ticket = await client.issueApproval({
      taskId: TASK_ID,
      action: { kind: "click", text: "save" },
    });
    expect(ticket).toMatchObject({
      approvalId: "ap-123",
      risk: "mutating",
      gateDecision: "confirm",
      expiresAt: 1_700_000_120,
      source: "human",
    });

    const request = await client.requestInput({ taskId: TASK_ID, prompt: "which file?" });
    expect(request).toEqual({
      taskId: TASK_ID,
      requestId: "req-9",
      state: "running",
      status: "running",
    });
  });

  it("attributes a latest-task capture to a resolved task id", async () => {
    const { fetchFn, calls } = scriptedFetch((call) => {
      if (call.path === "/task/status") return jsonResponse(engineStatus());
      return jsonResponse(engineArtifact());
    });
    const client = adapter(fetchFn);
    const shot = await client.captureScreenshot();
    expect(shot).toMatchObject({ taskId: TASK_ID, artifactName: "shot-1" });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /task/status",
      "POST /task/screenshots",
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ name: "screenshot", task_id: TASK_ID });
  });

  it("rejects unknown action fields before sending (strict on write)", async () => {
    const { fetchFn, calls } = scriptedFetch(() => jsonResponse(actionOutcome()));
    const client = adapter(fetchFn);
    await expect(
      client.submitAction({
        taskId: TASK_ID,
        action: { kind: "click", sneaky: true } as never,
      }),
    ).rejects.toMatchObject({ code: "invalid_action" });
    await expect(
      client.respond({ taskId: TASK_ID, approvalId: "req-1", decision: "maybe" as never }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(calls).toHaveLength(0);
  });

  it("probes health and capabilities through the authenticated status route", async () => {
    const { fetchFn, calls } = scriptedFetch(() =>
      jsonResponse({ error: "no tasks exist", code: "task_not_found" }, 404),
    );
    const client = adapter(fetchFn);
    expect(await client.health()).toEqual({
      available: true,
      reason: null,
      engine: "savvy",
      version: null,
    });
    const caps = await client.capabilities();
    expect(caps).toMatchObject({
      engine: "savvy",
      taskControl: true,
      approvals: true,
      screenshots: false,
      dryRunDefault: true,
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /task/status",
      "GET /task/status",
    ]);
  });

  it("reports an unreachable engine as an honest unavailable health state", async () => {
    const client = adapter(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8765");
    });
    const health = await client.health();
    expect(health.available).toBe(false);
    expect(health.reason).toContain("Savvy engine unreachable");
    await expect(client.status(TASK_ID)).rejects.toMatchObject({
      code: "engine_unavailable",
    });
  });

  it("reports a timeout when the engine does not answer", async () => {
    const client = adapter(
      (_url, init) =>
        new Promise<FetchResponseLike>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      { timeoutMs: 5 },
    );
    await expect(client.status(TASK_ID)).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("SavvyHttpAdapter: auth", () => {
  it("sends the bearer token from a 0600 file and re-reads it per request", async () => {
    const path = tokenFile();
    const { fetchFn, calls } = scriptedFetch(() => jsonResponse(engineStatus()));
    const client = adapter(fetchFn, { tokenFile: path });
    await client.status(TASK_ID);
    expect(calls[0]!.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);

    writeFileSync(path, "rotated-token\n", { mode: 0o600 });
    await client.status(TASK_ID);
    expect(calls[1]!.headers["Authorization"]).toBe("Bearer rotated-token");
  });

  it("fails closed on a missing, loose, empty or whitespace token file", () => {
    const loose = tokenFile(`${TOKEN}\n`, 0o644);
    expect(() => adapter(async () => jsonResponse({}), { tokenFile: loose })).toThrowError(
      /permissions must be 0600/,
    );

    const empty = tokenFile("\n");
    expect(() => adapter(async () => jsonResponse({}), { tokenFile: empty })).toThrowError(
      /token file is empty/,
    );

    const spaced = tokenFile("two words\n");
    expect(() => adapter(async () => jsonResponse({}), { tokenFile: spaced })).toThrowError(
      /must not contain whitespace/,
    );

    expect(() =>
      adapter(async () => jsonResponse({}), { tokenFile: join(tempDir(), "absent") }),
    ).toThrowError(/token file unavailable/);
  });

  it("refuses a symlinked token file", () => {
    const dir = tempDir();
    const real = join(dir, "real-token");
    writeFileSync(real, `${TOKEN}\n`, { mode: 0o600 });
    chmodSync(real, 0o600);
    const link = join(dir, "token-link");
    symlinkSync(real, link);
    expect(() => adapter(async () => jsonResponse({}), { tokenFile: link })).toThrowError(
      /token file unavailable/,
    );
  });

  it("fails closed when the token file disappears after construction", async () => {
    const path = tokenFile();
    const { fetchFn } = scriptedFetch(() => jsonResponse(engineStatus()));
    const client = adapter(fetchFn, { tokenFile: path });
    rmSync(path);
    await expect(client.status(TASK_ID)).rejects.toMatchObject({
      code: "invalid_token_file",
    });
  });

  it("never echoes the token into an error reason", async () => {
    const path = tokenFile();
    const { fetchFn } = scriptedFetch(() =>
      jsonResponse(`failed with Authorization: Bearer ${TOKEN}`, 500),
    );
    const client = adapter(fetchFn, { tokenFile: path });
    let caught: unknown;
    try {
      await client.status(TASK_ID);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SavvyBridgeError);
    expect((caught as SavvyBridgeError).reason).not.toContain(TOKEN);
    expect((caught as SavvyBridgeError).reason).toContain("[REDACTED]");
  });

  it("maps a 401 body to unauthorized and keeps the status", async () => {
    const { fetchFn } = scriptedFetch(() =>
      jsonResponse(
        { error: "missing or invalid bearer token", code: "unauthorized" },
        401,
      ),
    );
    const client = adapter(fetchFn);
    await expect(client.status(TASK_ID)).rejects.toMatchObject({
      code: "unauthorized",
      status: 401,
      engineCode: "unauthorized",
    });
  });
});

describe("SavvyHttpAdapter: engine error codes", () => {
  const cases: ReadonlyArray<{
    status: number;
    code: string;
    expected: string;
  }> = [
    { status: 401, code: "unauthorized", expected: "unauthorized" },
    { status: 404, code: "task_not_found", expected: "task_not_found" },
    { status: 404, code: "not_found", expected: "not_found" },
    { status: 409, code: "task_exists", expected: "task_exists" },
    { status: 409, code: "invalid_transition", expected: "invalid_transition" },
    { status: 409, code: "approval_required", expected: "approval_required" },
    { status: 409, code: "unknown_request", expected: "unknown_request" },
    {
      status: 409,
      code: "request_already_answered",
      expected: "request_already_answered",
    },
    { status: 403, code: "approval_denied", expected: "approval_denied" },
    { status: 403, code: "gate_block", expected: "gate_block" },
    { status: 501, code: "screenshot_unsupported", expected: "screenshot_unsupported" },
    { status: 501, code: "unsupported_action", expected: "unsupported_action" },
    { status: 400, code: "invalid_action", expected: "invalid_action" },
    { status: 400, code: "invalid_request", expected: "invalid_request" },
    { status: 400, code: "invalid_json", expected: "invalid_json" },
    { status: 400, code: "invalid_body", expected: "invalid_body" },
    { status: 411, code: "length_required", expected: "length_required" },
    { status: 413, code: "payload_too_large", expected: "payload_too_large" },
    { status: 405, code: "method_not_allowed", expected: "method_not_allowed" },
    { status: 500, code: "internal_error", expected: "internal_error" },
  ];

  for (const testCase of cases) {
    it(`surfaces ${testCase.status} ${testCase.code} as ${testCase.expected}`, async () => {
      const { fetchFn } = scriptedFetch(() =>
        jsonResponse({ error: `engine says ${testCase.code}`, code: testCase.code }, testCase.status),
      );
      const client = adapter(fetchFn);
      await expect(client.status(TASK_ID)).rejects.toMatchObject({
        code: testCase.expected,
        status: testCase.status,
        engineCode: testCase.code,
      });
    });
  }

  it("falls back to http_error for an unknown engine code", async () => {
    const { fetchFn } = scriptedFetch(() =>
      jsonResponse({ error: "teapot", code: "some_future_code" }, 418),
    );
    const client = adapter(fetchFn);
    await expect(client.status(TASK_ID)).rejects.toMatchObject({
      code: "http_error",
      status: 418,
      engineCode: "some_future_code",
    });
  });

  it("fails closed on malformed success bodies", async () => {
    const badJson = adapter(scriptedFetch(() => jsonResponse("not json")).fetchFn);
    await expect(badJson.status(TASK_ID)).rejects.toMatchObject({
      code: "invalid_response",
    });

    const badEvents = adapter(
      scriptedFetch(() => jsonResponse({ task_id: TASK_ID, events: "nope" })).fetchFn,
    );
    await expect(badEvents.events(TASK_ID)).rejects.toMatchObject({
      code: "invalid_response",
    });

    const badShots = adapter(
      scriptedFetch(() => jsonResponse({ task_id: TASK_ID, screenshots: {} })).fetchFn,
    );
    await expect(badShots.screenshots(TASK_ID)).rejects.toMatchObject({
      code: "invalid_response",
    });

    const badPhase = adapter(
      scriptedFetch(() => jsonResponse(engineStatus({ state: "flying" }))).fetchFn,
    );
    await expect(badPhase.status(TASK_ID)).rejects.toMatchObject({
      code: "invalid_response",
      reason: expect.stringContaining("unknown phase"),
    });
  });
});

describe("SavvyHttpAdapter: SSE event stream", () => {
  const SSE_DOC_EXAMPLE = [
    ": keepalive\n\n",
    "id: 2\n",
    'event: task.injected\ndata: {"data": {"message": "focus"}, "kind": "task.injected", "seq": 2, "task_id": "t-1", "ts": 1700000002}\n\n',
  ];

  it("parses the documented frame shape and ignores keepalive comments", async () => {
    const { fetchFn, calls } = scriptedFetch(() => streamResponse(SSE_DOC_EXAMPLE));
    const client = adapter(fetchFn);
    const events = [];
    for await (const event of client.streamEvents(TASK_ID, { after: 1 })) {
      events.push(event);
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      seq: 2,
      taskId: TASK_ID,
      kind: "action",
      message: "focus",
    });
    expect(calls[0]!.path).toBe("/task/events/stream");
    expect(calls[0]!.query).toBe("?task_id=t-1&after=1");
    expect(calls[0]!.headers["Accept"]).toBe("text/event-stream");
  });

  it("resumes with Last-Event-ID and reassembles frames split across chunks", async () => {
    const { fetchFn, calls } = scriptedFetch(() =>
      streamResponse([
        "id: 3\nevent: task.paused\nda",
        'ta: {"kind": "task.paused", "seq": 3, "task_id": "t-1", "ts": 1700000003, "data": {}}\n\n',
        "id: 4\nevent: task.resumed\ndata: {\"kind\": \"task.resumed\", \"seq\": 4, \"task_id\": \"t-1\", \"ts\": 1700000004, \"data\": {}}\n\n",
      ]),
    );
    const client = adapter(fetchFn);
    const seqs: number[] = [];
    for await (const event of client.streamEvents(TASK_ID, { lastEventId: "2" })) {
      seqs.push(event.seq);
    }
    expect(seqs).toEqual([3, 4]);
    expect(calls[0]!.headers["Last-Event-ID"]).toBe("2");
    expect(calls[0]!.query).toBe("?task_id=t-1");
  });

  it("fails closed on a stream error or malformed frame data", async () => {
    const rejected = adapter(
      scriptedFetch(() =>
        jsonResponse({ error: "no task", code: "task_not_found" }, 404),
      ).fetchFn,
    );
    await expect(async () => {
      for await (const _event of rejected.streamEvents(TASK_ID)) {
        // no frames
      }
    }).rejects.toMatchObject({ code: "task_not_found" });

    const mismatched = adapter(
      scriptedFetch(() =>
        streamResponse([
          'id: 1\nevent: task.injected\ndata: {"kind": "task.paused", "seq": 1, "task_id": "t-1", "ts": 1, "data": {}}\n\n',
        ]),
      ).fetchFn,
    );
    await expect(async () => {
      for await (const _event of mismatched.streamEvents(TASK_ID)) {
        // no frames
      }
    }).rejects.toMatchObject({ code: "invalid_response" });
  });
});
