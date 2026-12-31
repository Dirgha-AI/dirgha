// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateRunResultDocument } from "../run-stream.js";

interface Result {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}
const temp: string[] = [];
const children = new Set<ChildProcess>();
const fixture = resolve(import.meta.dirname, "fixtures/run-wall-clock-cli.mjs");

interface ProcessEvent { event: string; pid: number }

async function processEvents(home: string): Promise<ProcessEvent[]> {
  try {
    return (await readFile(join(home, "shell-events.jsonl"), "utf8"))
      .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProcessEvent);
  } catch {
    return [];
  }
}

beforeEach(() => {
  const dir = process.env.RUNNER_TEMP ?? tmpdir();
  return mkdtemp(join(dir, "dirgha-run-stop-cli-")).then((path) => temp.push(path));
});
afterEach(async () => {
  for (const child of children) { if (child.exitCode === null) child.kill("SIGKILL"); }
  await Promise.all(temp.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function run(args: string[], home: string): Promise<Result> & { child: ChildProcess } {
  const child = spawn(process.execPath, ["--no-warnings", fixture, ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: home,
      DIRGHA_NO_NATIVE: "1",
      CI: "1",
      RUN_STOP_SHELL_EVENTS: join(home, "shell-events.jsonl"),
      RUN_STOP_MARKERS: join(home, "cli-events.jsonl"),
      // Defense in depth: the offline provider replaces any configured model.
      ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const promise = new Promise<Result>((resolveResult, reject) => {
    const watchdog = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI did not stop within 15 seconds. stdout=${stdout} stderr=${stderr}`));
    }, 15000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(watchdog);
      children.delete(child);
      resolveResult({ code, signal, stdout, stderr });
    });
  }) as Promise<Result> & { child: ChildProcess };
  promise.child = child;
  return promise;
}

async function config(home: string, more: Record<string, unknown> = {}): Promise<void> {
  await mkdir(join(home, ".dirgha"), { recursive: true });
  await writeFile(join(home, ".dirgha", "config.json"), JSON.stringify({
    model: "offline-cli-fixture", memoryEnabled: false,
    guard: { defaultAllow: true },
    ...more,
  }));
}

describe("source-level run wall-clock CLI subprocess (not bin/dirgha.mjs coverage)", () => {
  it("stops a real shell and faithful stdio MCP server before output and exit", async () => {
    const home = temp[0]!;
    const log = join(home, "mcp-lifecycle.jsonl");
    await config(home, { mcpServers: { "dirgha-sovereign-kernel": {
      command: process.execPath,
      args: [resolve(import.meta.dirname, "fixtures/run-wall-clock-mcp.mjs")],
      env: { DIRGHA_TEST_LIFECYCLE_LOG: log },
    } } });
    const result = await run(["wait", "--max-wall-clock-ms=1800", "--output-format=json"], home);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(3);
    expect(result.signal).toBeNull();
    const doc = JSON.parse(result.stdout);
    expect(doc, JSON.stringify({ doc, stderr: result.stderr, stdout: result.stdout })).toMatchObject({
      v: 1, ok: false, status: "interrupted", stopReason: "timeout",
      error: { code: "RUN_STOPPED" },
    });
    expect(validateRunResultDocument(doc).ok).toBe(true);
    const lifecycle = existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) : [];
    expect(lifecycle.map((entry) => entry.event)).toContain("mcp_ready");
    expect(lifecycle.map((entry) => entry.event).some((event) => String(event).startsWith("mcp_exit_"))).toBe(true);
    const shell = await processEvents(home);
    expect(shell.map((entry) => entry.event)).toEqual(expect.arrayContaining([
      "shell-child-started", "shell-child-sigterm", "descendant-started", "descendant-sigterm",
    ]));
    for (const { pid } of shell) expect(() => process.kill(pid, 0)).toThrow();
  }, 30000);

  it.skipIf(process.platform === "win32")("stops an externally SIGTERM-interrupted shell tree before exit 3", async () => {
    const home = temp[0]!;
    await config(home);
    const pending = run(["wait", "--max-wall-clock-ms=15000", "--output-format=json"], home);
    await vi.waitFor(async () => {
      expect((await processEvents(home)).map((entry) => entry.event)).toEqual(
        expect.arrayContaining(["shell-child-started", "descendant-started"]),
      );
    }, { timeout: 6000 });
    pending.child.kill("SIGTERM");
    const result = await pending;
    const shell = await processEvents(home);
    expect({ code: result.code, signal: result.signal, stdout: result.stdout, stderr: result.stderr, shell }).toMatchObject({ code: 3, signal: null });
    const doc = JSON.parse(result.stdout);
    expect(doc).toMatchObject({ status: "interrupted", stopReason: "interrupted", error: { code: "RUN_STOPPED" } });
    expect(validateRunResultDocument(doc).ok).toBe(true);
    expect(shell.map((entry) => entry.event)).toEqual(expect.arrayContaining(["shell-child-sigterm", "descendant-sigterm"]));
    for (const { pid } of shell) expect(() => process.kill(pid, 0)).toThrow();
    expect(await readFile(join(home, "cli-events.jsonl"), "utf8")).toContain("root-SIGTERM");
  }, 20000);

  it.each(["0", "-1", "1.0", "1e3", "+1", "1junk", "Infinity", "2147483648", "1,2"])(
    "returns legacy INVALID_ARGS and no document for --max-wall-clock-ms=%s", async (value) => {
      const home = temp[0]!;
      await config(home);
      const result = await run(["wait", `--max-wall-clock-ms=${value}`, "--output-format=json"], home);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("--max-wall-clock-ms");
      expect(result.stderr).toContain("dirgha run:");
    }, 15000);

  it.each([
    ["--max-wall-clock-ms=1", "--max-wall-clock-ms=2"],
    ["--max-wall-clock-ms", "1junk"],
    ["--max-wall-clock-ms", ""],
  ])("returns legacy INVALID_ARGS for separated or duplicate deadline values: %s %s", async (first, second) => {
    const home = temp[0]!;
    await config(home);
    const result = await run(["wait", first, second, "--output-format=json"], home);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--max-wall-clock-ms");
    expect(result.stderr).toContain("dirgha run:");
  }, 15000);

  it.each(["1junk", "1.5", "0", "-1", "Infinity", "9007199254740992"])("keeps legacy --max-turns strict at the CLI boundary: %s", async (value) => {
    const home = temp[0]!;
    await config(home);
    const result = await run(["wait", `--max-turns=${value}`], home);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--max-turns");
    expect(result.stderr).toContain("dirgha run:");
  }, 15000);
});
