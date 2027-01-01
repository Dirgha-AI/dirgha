// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../config.js";
import { MAX_RUN_WALL_CLOCK_MS, parseRunMaxWallClockMs } from "../run-stop.js";

const control = vi.hoisted(() => ({
  order: [] as string[],
  appendStarted: 0,
  appendFinished: 0,
  appendGate: undefined as Promise<void> | undefined,
  closeGate: undefined as Promise<void> | undefined,
  flushGate: undefined as Promise<void> | undefined,
  mcpGate: undefined as Promise<void> | undefined,
  startGate: undefined as Promise<void> | undefined,
  startError: undefined as string | undefined,
}));
vi.mock("../headless-mcp.js", () => ({
  loadHeadlessMcpTools: vi.fn(async () => {
    control.order.push("load-mcp");
    return {
      tools: [],
      shutdown: async () => {
        control.order.push("mcp:start");
        await control.mcpGate;
        control.order.push("mcp:end");
      },
    };
  }),
}));
vi.mock("../../context/session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../context/session.js")>();
  return {
    ...actual,
    createSessionStore: () => ({
    create: async () => {
      control.order.push("create-session");
      return {
      append: async () => {
        control.appendStarted++;
        await control.appendGate;
        control.appendFinished++;
      },
      close: async () => {
        control.order.push("session-close:start");
        await control.closeGate;
        control.order.push("session-close:end");
      },
      };
    },
    }),
  };
});
vi.mock("../../hooks/config-bridge.js", () => ({
  buildAgentHooksFromConfig: () => undefined,
  createHooksRunnerFromConfig: () => ({
    failClosedViolations: [],
    async sessionStart() {
      if (control.startError) throw new Error(control.startError);
      if (control.startGate) {
        control.order.push("session-start:start");
        await control.startGate;
        control.order.push("session-start:end");
      }
      return { event: "session_start", blocked: false };
    },
    async sessionEnd() { return { event: "session_end", blocked: false }; },
    async flush() {
      control.order.push("flush:start");
      await control.flushGate;
      control.order.push("flush:end");
    },
  }),
}));

import { RUN_EXIT_FAILURE, RUN_EXIT_OK, runHeadless } from "../headless-run.js";
import { parseRunStreamLine, validateRunResultDocument } from "../run-stream.js";
import { runSubcommand } from "../subcommands/run.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
}
let releaseMcp: ReturnType<typeof gate>;
let releaseFlush: ReturnType<typeof gate>;
let releaseClose: ReturnType<typeof gate>;
let releaseAppend: ReturnType<typeof gate>;
let releaseStart: ReturnType<typeof gate>;

beforeEach(() => {
  releaseMcp = gate();
  releaseFlush = gate();
  releaseClose = gate();
  releaseAppend = gate();
  releaseStart = gate();
  control.order = [];
  control.appendStarted = 0;
  control.appendFinished = 0;
  control.mcpGate = undefined;
  control.flushGate = undefined;
  control.closeGate = undefined;
  control.appendGate = undefined;
  control.startGate = undefined;
  control.startError = undefined;
});
afterEach(() => {
  releaseMcp.release(); releaseFlush.release(); releaseClose.release(); releaseAppend.release(); releaseStart.release();
  vi.restoreAllMocks();
});

describe("headless cancellation cleanup", () => {
  it("does not abandon MCP shutdown after 1.5 seconds and closes it before lifecycle flush", async () => {
    control.mcpGate = releaseMcp.promise;
    control.flushGate = releaseFlush.promise;
    control.closeGate = releaseClose.promise;
    const out: string[] = [];
    const errors: string[] = [];
    let settled = false;
    const done = runHeadless({
      prompt: "wait", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG), model: "mock",
      provider: new MockProvider([{ type: "text", content: "wait", delayMs: 500 }]),
      maxWallClockMs: 500, outputFormat: "json", stdout: (chunk) => out.push(chunk), stderr: (chunk) => errors.push(chunk),
    });
    void done.catch((error) => { errors.push(String(error)); }).finally(() => { settled = true; });
    await vi.waitFor(() => {
      expect({ settled, control: { order: control.order, errors } }).toMatchObject({
        control: { order: ["create-session", "load-mcp", "mcp:start"] },
      });
    }, { timeout: 3000 }).catch((error) => {
      throw new Error(`MCP gate was not reached: ${JSON.stringify({ settled, out, errors, order: control.order })}; ${String(error)}`);
    });
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(out).toEqual([]);
    expect(control.order.filter((event) => event === "mcp:start" || event === "mcp:end")).toEqual(["mcp:start"]);
    releaseMcp.release();
    await vi.waitFor(() => expect(control.order).toContain("mcp:end"));
    expect(out).toEqual([]);
    releaseClose.release();
    await vi.waitFor(() => expect(control.order).toContain("session-close:end"));
    await vi.waitFor(() => expect(control.order).toContain("flush:start"));
    expect(out).toEqual([]);
    let failWatchdog: ReturnType<typeof setTimeout> | undefined;
    const diagnostic = new Promise<never>((_, reject) => {
      failWatchdog = setTimeout(() => reject(new Error(
        `MCP cleanup did not settle: ${JSON.stringify({ settled, out, errors, order: control.order })}`,
      )), 7000);
    });
    releaseFlush.release();
    let completed: number;
    try {
      completed = await Promise.race([done, diagnostic]);
    } finally {
      if (failWatchdog !== undefined) clearTimeout(failWatchdog);
    }
    expect(completed).toBe(RUN_EXIT_FAILURE);
    const document = JSON.parse(out.join(""));
    expect(document).toMatchObject({
      status: "interrupted", stopReason: "timeout", error: { code: "RUN_STOPPED" },
    });
    expect(validateRunResultDocument(document).ok).toBe(true);
    expect(control.order.filter((event) => event === "mcp:start" || event === "mcp:end")).toEqual(["mcp:start", "mcp:end"]);
    expect(control.order.indexOf("mcp:end")).toBeLessThan(control.order.indexOf("session-close:start"));
    expect(control.order.indexOf("session-close:end")).toBeLessThan(control.order.indexOf("flush:start"));
  }, 10000);

  it("drains session writes and asynchronous session close before the terminal event", async () => {
    control.appendGate = releaseAppend.promise;
    control.flushGate = releaseFlush.promise;
    control.closeGate = releaseClose.promise;
    const out: string[] = [];
    const done = runHeadless({
      prompt: "hello", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG), model: "mock",
      provider: new MockProvider([{ type: "text", content: "hello" }]), mcp: false,
      outputFormat: "stream-json", stdout: (chunk) => out.push(chunk),
    });
    await vi.waitFor(() => expect(control.appendStarted).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(out.join("")).not.toContain('"type":"run_end"');
    releaseAppend.release();
    await vi.waitFor(() => expect(control.order).toContain("session-close:start"));
    expect(out.join("")).not.toContain('"type":"run_end"');
    releaseClose.release();
    await vi.waitFor(() => expect(control.order).toContain("flush:start"));
    expect(out.join("")).not.toContain('"type":"run_end"');
    releaseFlush.release();
    expect(await done).toBe(RUN_EXIT_OK);
    expect(control.appendFinished).toBe(control.appendStarted);
    expect(out.join("")).toContain('"type":"run_end"');
    expect(control.order.indexOf("session-close:end")).toBeLessThan(control.order.indexOf("flush:start"));
  });

  it("keeps a never-settling ancillary write within the two-second drain", async () => {
    control.appendGate = releaseAppend.promise;
    const out: string[] = [];
    const started = Date.now();
    const done = runHeadless({
      prompt: "hello", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG),
      model: "mock", provider: new MockProvider([{ type: "text", content: "done" }]),
      maxWallClockMs: 5000, mcp: false, outputFormat: "json",
      stdout: (chunk) => out.push(chunk),
    });
    await vi.waitFor(() => expect(control.appendStarted).toBeGreaterThan(0));
    expect(control.appendFinished).toBe(0);
    expect(out).toEqual([]);
    expect(await done).toBe(RUN_EXIT_OK);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
    expect(Date.now() - started).toBeLessThan(5000);
    const document = JSON.parse(out.join(""));
    expect(validateRunResultDocument(document).ok).toBe(true);
    expect(document).toMatchObject({ status: "ok", stopReason: "end_turn" });
    expect(control.appendFinished).toBe(0);
  }, 10000);

  it("emits stream error strictly before run_end for a stopped run", async () => {
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "wait", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG), model: "mock",
      provider: new MockProvider([{ type: "text", content: "partial", delayMs: 25 }]),
      maxWallClockMs: 5, mcp: false, outputFormat: "stream-json", stdout: (chunk) => out.push(chunk),
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    const events = out.flatMap((chunk) => {
      const parsed = parseRunStreamLine(chunk.trim());
      expect(parsed.ok).toBe(true);
      return parsed.ok ? [parsed.value] : [];
    });
    const error = events.findIndex((event) => event.type === "error");
    const terminal = events.findIndex((event) => event.type === "run_end");
    expect(error).toBeGreaterThanOrEqual(0);
    expect(terminal).toBeGreaterThan(error);
    expect(events[terminal]?.data).toMatchObject({ status: "interrupted", stopReason: "timeout" });
  });

  it("returns typed interrupted output for a pre-aborted legacy caller", async () => {
    const abort = new AbortController();
    abort.abort();
    const out: string[] = [];
    const code = await runHeadless({
      prompt: "interrupt", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG), model: "mock",
      signal: abort.signal, outputFormat: "json", mcp: false, stdout: (chunk) => out.push(chunk),
    });
    expect(code).toBe(RUN_EXIT_FAILURE);
    const document = JSON.parse(out.join(""));
    expect(document).toMatchObject({
      status: "interrupted", stopReason: "interrupted", error: { code: "RUN_STOPPED" },
    });
    expect(validateRunResultDocument(document).ok).toBe(true);
  });

  it("keeps stream sequence numbers when stopped after run_start during setup", async () => {
    control.startGate = releaseStart.promise;
    const out: string[] = [];
    const done = runHeadless({
      prompt: "wait", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG), model: "mock",
      provider: new MockProvider([{ type: "text", content: "must not start" }]),
      maxWallClockMs: 5, mcp: false, outputFormat: "stream-json", stdout: (chunk) => out.push(chunk),
    });
    await vi.waitFor(() => expect(control.order).toContain("session-start:start"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(out).toHaveLength(1);
    releaseStart.release();
    expect(await done).toBe(RUN_EXIT_FAILURE);
    const events = out.flatMap((chunk) => {
      const parsed = parseRunStreamLine(chunk.trim());
      expect(parsed.ok).toBe(true);
      return parsed.ok ? [parsed.value] : [];
    });
    expect(events.map((event) => event.seq)).toEqual([0, 1, 2]);
    expect(events.map((event) => event.type)).toEqual(["run_start", "error", "run_end"]);
    expect(events[2]?.data).toMatchObject({
      status: "interrupted", stopReason: "timeout", exitCode: RUN_EXIT_FAILURE,
    });
  });

  it("does not mislabel a lifecycle failure before MCP startup as RUN_STOPPED", async () => {
    control.startError = "session-start exploded";
    const out: string[] = [];
    await expect(runHeadless({
      prompt: "wait", cwd: process.cwd(), config: structuredClone(DEFAULT_CONFIG), model: "mock",
      provider: new MockProvider([{ type: "text", content: "must not start" }]),
      maxWallClockMs: 5000, outputFormat: "json", stdout: (chunk) => out.push(chunk),
    })).rejects.toThrow("session-start exploded");
    expect(out).toEqual([]);
    expect(control.order).not.toContain("load-mcp");
  });

  it("rejects overflow, duplicate, and partially numeric deadline and turn values", async () => {
    const invalid = ["0", "-1", "1.0", "1e3", "+1", " 1", "Infinity", "1junk", `${MAX_RUN_WALL_CLOCK_MS + 1}`, "1,2"];
    for (const value of invalid) expect(() => parseRunMaxWallClockMs(value)).toThrow("--max-wall-clock-ms");
    expect(parseRunMaxWallClockMs(undefined)).toBeUndefined();
    expect(parseRunMaxWallClockMs(`${MAX_RUN_WALL_CLOCK_MS}`)).toBe(MAX_RUN_WALL_CLOCK_MS);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const invalidArgv = [
      ["--max-wall-clock-ms=1e3"],
      ["--max-wall-clock-ms=1.0"],
      ["--max-wall-clock-ms=2147483648"],
      ["--max-turns=1junk"],
      ["--max-turns=1.5"],
      ["--max-turns=0"],
      ["--max-turns=-1"],
      ["--max-turns=Infinity"],
      ["--max-turns=9007199254740992"],
      ["--max-wall-clock-ms=1", "--max-wall-clock-ms=2"],
      ["--max-wall-clock-ms"],
    ];
    for (const argv of invalidArgv) {
      const code = await runSubcommand.run(["hello", ...argv, "--output-format=json"], {
        cwd: process.cwd(), env: process.env,
        loadModel: async () => { throw new Error("must not load an invalid deadline"); },
      });
      expect(code, argv.join(" ")).toBe(2);
    }
    expect(err).toHaveBeenCalledTimes(11);
  });
});
