import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SAVVY_HTTP_ROUTE_TABLE,
  parseTaskEvent,
  parseTaskSnapshot,
  parseTaskScreenshot,
  SseParser,
  validateActionInput,
} from "../bridge.js";
import { SAVVY_ERROR_CODES } from "../contract.js";

const here = dirname(fileURLToPath(import.meta.url));

function documentedRoutes(): string[] {
  const fixture = readFileSync(
    join(here, "fixtures", "savvy-task-api-routes.md"),
    "utf8",
  );
  expect(fixture).toContain("Dirgha-AI/savvy `docs/task-api.md`");
  const routes: string[] = [];
  for (const line of fixture.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    const methods = cells[0]!.split("/").map((method) => method.trim());
    if (!methods.every((method) => method === "GET" || method === "POST")) continue;
    const path = cells[1]!.replace(/`/g, "").trim();
    if (!path.startsWith("/task/")) continue;
    for (const method of methods) routes.push(`${method} ${path}`);
  }
  return routes.sort();
}

/**
 * Parse the "stable codes:" paragraph copied from docs/task-api.md. Every
 * backticked identifier in it is a machine code the engine promises.
 */
function documentedErrorCodes(): string[] {
  const fixture = readFileSync(
    join(here, "fixtures", "savvy-task-api-routes.md"),
    "utf8",
  );
  const start = fixture.indexOf("stable codes:");
  expect(start).toBeGreaterThan(-1);
  const paragraph = fixture.slice(start, fixture.indexOf("-->", start));
  return [...paragraph.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]!);
}

describe("engine HTTP route contract", () => {
  it("pins the adapter route table to the fixture copied from docs/task-api.md", () => {
    const adapterRoutes = SAVVY_HTTP_ROUTE_TABLE
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    const engineRoutes = documentedRoutes();
    expect(engineRoutes.length).toBeGreaterThan(0);
    const missingFromAdapter = engineRoutes.filter(
      (route) => !adapterRoutes.includes(route),
    );
    const extraInAdapter = adapterRoutes.filter(
      (route) => !engineRoutes.includes(route),
    );
    expect({ missingFromAdapter, extraInAdapter }).toEqual({
      missingFromAdapter: [],
      extraInAdapter: [],
    });
    expect(adapterRoutes).toEqual(engineRoutes);
  });

  it("covers every documented engine error code in the bridge error union", () => {
    const documented = documentedErrorCodes();
    expect(documented.length).toBeGreaterThan(10);
    const known = new Set<string>(SAVVY_ERROR_CODES);
    const missing = documented.filter((code) => !known.has(code));
    expect(missing).toEqual([]);
  });
});

describe("engine response parsers", () => {
  it("maps an engine snake_case status while tolerating unknown fields", () => {
    const snapshot = parseTaskSnapshot({
      task_id: "t-1",
      state: "running",
      status: "running",
      goal: "open settings",
      created_at: 1700000000,
      updated_at: 1700000001.5,
      event_count: 2,
      event_seq: 1,
      pending_requests: [],
      answered_requests: [],
      action_count: 0,
      screenshot_count: 0,
      future_extension: { nested: true },
    });
    expect(snapshot).toMatchObject({
      taskId: "t-1",
      phase: "running",
      intent: "open settings",
      target: null,
      updatedAt: "2023-11-14T22:13:21.500Z",
    });
  });

  it("maps engine events and unknown event kinds fail safe to log", () => {
    const injected = parseTaskEvent({
      seq: 2,
      task_id: "t-1",
      kind: "task.injected",
      ts: 1700000000,
      data: { message: "focus the address bar", extra: 1 },
      extra_top_level: "ignored",
    });
    expect(injected).toMatchObject({
      seq: 2,
      taskId: "t-1",
      kind: "action",
      level: "info",
      message: "focus the address bar",
      approval: null,
    });
    const unknown = parseTaskEvent({
      seq: 3,
      task_id: "t-1",
      kind: "task.some_future_thing",
      ts: 1700000001,
      data: { foo: "bar" },
    });
    expect(unknown.kind).toBe("log");
  });

  it("maps metadata-only engine screenshots to artifact references", () => {
    const shot = parseTaskScreenshot(
      {
        seq: 4,
        ts: 1700000000,
        artifact_kind: "screenshot",
        artifact_name: "shot-1",
        media_type: "image/png",
        artifact_sha256: "a".repeat(64),
        sha256: "a".repeat(64),
        artifact_size: 123,
        artifact_path: "/tmp/state/artifacts/screenshots/x.png",
        relative_path: "screenshots/x.png",
        receipt_hash: "b".repeat(64),
        extra: "ignored",
      },
      { taskId: "t-1" },
    );
    expect(shot).toMatchObject({
      id: "a".repeat(64),
      taskId: "t-1",
      mediaType: "image/png",
      width: 0,
      height: 0,
      artifactSize: 123,
      artifactName: "shot-1",
      receiptHash: "b".repeat(64),
    });
    expect(shot.data.byteLength).toBe(0);
  });

  it("rejects unknown action fields strictly on write", () => {
    expect(validateActionInput({ kind: "click", text: "save", target: "btn" })).toEqual({
      kind: "click",
      text: "save",
      target: "btn",
    });
    expect(() =>
      validateActionInput({ kind: "click", sneaky: true }),
    ).toThrowError(/unknown fields/);
  });
});

describe("SSE framing", () => {
  it("parses id/event/data frames, keepalive comments and CRLF chunks", () => {
    const parser = new SseParser();
    const frames = [
      ...parser.push(": keepalive\r\n\r\n"),
      ...parser.push(
        "id: 2\r\nevent: task.injected\r\ndata: {\"seq\":2}\r\n\r\nid: 3\n",
      ),
      ...parser.push("event: task.paused\ndata: {\"seq\":3}\n\n"),
      ...parser.end(),
    ];
    expect(frames).toEqual([
      {
        id: "2",
        event: "task.injected",
        data: '{"seq":2}',
        retry: null,
      },
      {
        id: "3",
        event: "task.paused",
        data: '{"seq":3}',
        retry: null,
      },
    ]);
  });

  it("joins multi-line data fields and supports LF-only frames", () => {
    const parser = new SseParser();
    const frames = [
      ...parser.push("event: task.injected\n"),
      ...parser.push("data: {\"seq\":4,\n"),
      ...parser.push("data: \"kind\":\"task.injected\"}\n\n"),
    ];
    expect(frames).toHaveLength(1);
    expect(frames[0]!.data).toBe('{"seq":4,\n"kind":"task.injected"}');
  });
});
