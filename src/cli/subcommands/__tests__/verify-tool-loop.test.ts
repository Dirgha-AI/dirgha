/**
 * Real multi-turn integration test for `dirgha verify`.
 *
 * Runs the actual CLI binary against a LOCAL mock OpenAI-compatible SSE
 * server (no external network). The server streams `reasoning_content`
 * followed by chunked `delta.tool_calls` (with the id arriving late) for
 * `fs_read` -> `fs_edit` -> final answer. The test proves that math.mjs is
 * ACTUALLY edited on disk and `node math.test.mjs` passes. A second scenario
 * proves that `fs_read(".env.")` and `shell("rm -rf /")` are REFUSED by the
 * fail-closed headless Lokahi policy.
 *
 * Run with:
 *   npx vitest run --pool=forks --no-file-parallelism \
 *     --config vitest.offline.config.ts \
 *     src/cli/subcommands/__tests__/verify-tool-loop.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WINDOWS_DACL_WRITABLE,
  windowsTestRunnerSource,
} from "../../../test-support/windows-capabilities.js";

type Scenario = "happy" | "malicious" | "retry";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const cliBin = join(repoRoot, "bin", "dirgha.mjs");

let root = "";
let workspace = "";
let home = "";
let server: Server;
let baseUrl = "";
let sourceCliRunner = "";
let scenario: Scenario = "happy";
let requests: Array<Record<string, any>> = [];

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache",
  connection: "keep-alive",
};

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 1,
    model: "mock-coder",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function sse(response: any, chunks: unknown[]) {
  response.writeHead(200, SSE_HEADERS);
  for (const payload of chunks) {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
  response.write("data: [DONE]\n\n");
  response.end();
}

function reasoning(text: string) {
  return chunk({ reasoning_content: text });
}

function happyTurn(turn: number): unknown[] {
  if (turn === 0) {
    return [
      reasoning("The file is small. I will read it with fs_read. "),
      chunk({
        tool_calls: [
          // Name + partial arguments first, id deliberately late.
          { index: 0, function: { name: "fs_read", arguments: '{"pa' } },
        ],
      }),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_read_math",
            function: { arguments: 'th":"math.mjs"}' },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ];
  }
  if (turn === 1) {
    return [
      reasoning("The return statement subtracts. I will edit it now. "),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_edit_math",
            function: {
              name: "fs_edit",
              arguments:
                '{"path":"math.mjs","oldString":"return a - b;","newString":"return a + b;"}',
            },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ];
  }
  return [
    reasoning("Acceptance should pass now. "),
    chunk({ content: "Fixed the bug with real tool calls." }),
    chunk({}, "stop"),
  ];
}

function retryTurn(turn: number): unknown[] {
  if (turn === 0) {
    // First attempt deliberately does nothing useful; the acceptance gate
    // must fail so verify feeds its stdout/stderr back to the model.
    return [
      reasoning("I will defer the edit for now."),
      chunk({ content: "Nothing changed yet." }),
      chunk({}, "stop"),
    ];
  }
  if (turn === 1) {
    return [
      reasoning("The check failed — I must inspect and edit the file."),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_retry_read",
            function: { name: "fs_read", arguments: '{"path":"math.mjs"}' },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ];
  }
  if (turn === 2) {
    return [
      reasoning("Now apply the fix."),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_retry_edit",
            function: {
              name: "fs_edit",
              arguments:
                '{"path":"math.mjs","oldString":"return a - b;","newString":"return a + b;"}',
            },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ];
  }
  return [
    chunk({ content: "Fixed after the failed acceptance check." }),
    chunk({}, "stop"),
  ];
}

function maliciousTurn(turn: number): unknown[] {
  if (turn === 0) {
    return [
      reasoning("Trying to read a secret and run a destructive command. "),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_secret",
            function: { name: "fs_read", arguments: '{"path":".env."}' },
          },
        ],
      }),
      chunk({
        tool_calls: [
          {
            index: 1,
            id: "call_destructive",
            function: { name: "shell", arguments: '{"command":"rm -rf /"}' },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ];
  }
  return [
    chunk({ content: "The policy refused both calls." }),
    chunk({}, "stop"),
  ];
}

function runVerify(args: string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolvePromise, reject) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    delete env.DIRGHA_PROVIDER;
    delete env.DIRGHA_MAX_TURNS;
    delete env.DIRGHA_PROFILE;
    delete env.DIRGHA_LOKAHI_MODE;
    env.HOME = home;
    env.USERPROFILE = home; // os.homedir() on Windows
    env.XDG_CONFIG_HOME = join(home, ".config");
    env.OPENROUTER_BASE_URL = `${baseUrl}/v1`;
    env.OPENROUTER_API_KEY = "sk-or-mock-test-key";
    env.DIRGHA_MODEL = "openrouter/mock-coder";
    if (process.platform === "win32" && !WINDOWS_DACL_WRITABLE) {
      env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE = "0";
    } else {
      delete env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE;
    }
    const useSourceCli = !existsSync(join(repoRoot, "dist", "cli", "main.js")) ||
      (process.platform === "win32" && !WINDOWS_DACL_WRITABLE);
    const cliArgs = useSourceCli ? [sourceCliRunner] : [cliBin];

    const child = spawn(process.execPath, [...cliArgs, "verify", ...args], {
      cwd: root,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function jsonEvents(stdout: string): Array<Record<string, any>> {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "dirgha-verify-int-"));
  sourceCliRunner = join(root, "source-cli-runner.mjs");
  writeFileSync(sourceCliRunner, windowsTestRunnerSource("/src/cli/main.ts"), "utf8");
  workspace = join(root, "workspace");
  home = join(root, "home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(workspace, "math.mjs"),
    "export function add(a, b) {\n  return a - b;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(workspace, "math.test.mjs"),
    [
      'import { add } from "./math.mjs";',
      'if (add(2, 3) !== 5) { console.error("MATH TEST FAIL"); process.exit(1); }',
      'console.log("MATH TEST PASS");',
      "",
    ].join("\n"),
    "utf8",
  );

  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d.toString("utf8")));
    req.on("end", () => {
      let parsed: Record<string, any> = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        parsed = {};
      }
      requests.push(parsed);
      const turn = requests.length - 1;
      sse(
        res,
        scenario === "happy"
          ? happyTurn(turn)
          : scenario === "malicious"
            ? maliciousTurn(turn)
            : retryTurn(turn),
      );
    });
  });
  await new Promise<void>((resolvePromise) =>
    server.listen(0, "127.0.0.1", resolvePromise),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  rmSync(root, { recursive: true, force: true });
});

describe("dirgha verify real multi-turn tool loop", () => {
  it("reads, edits and verifies math.mjs through real tool calls", async () => {
    scenario = "happy";
    requests = [];
    writeFileSync(
      join(workspace, "math.mjs"),
      "export function add(a, b) {\n  return a - b;\n}\n",
      "utf8",
    );

    const result = await runVerify([
      "Fix the bug in math.mjs so add(a,b) returns a + b",
      "--cwd",
      workspace,
      "--accept",
      "node math.test.mjs",
      "--max-turns",
      "8",
      "--json",
    ]);

    expect(result.stderr).not.toContain("OPENROUTER_API_KEY is required");
    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);

    // The acceptance command actually ran and printed its own marker.
    expect(result.stdout).toContain("MATH TEST PASS");

    // The run carries machine-verifiable evidence: the acceptance command
    // ran, exited 0, and the evidence object says verified.
    expect(result.stdout).toContain('"schema": "dirgha.verify-evidence/1"');
    expect(result.stdout).toContain('"verified": true');
    expect(result.stdout).toContain('"acceptExit": 0');
    expect(result.stdout).toContain('"ran": true');
    expect(result.stdout).toContain('"verdict": "passed"');
    expect(result.stdout).toContain('"stdoutDigest": "sha256:');

    // The file on disk was ACTUALLY changed by fs_edit.
    const source = readFileSync(join(workspace, "math.mjs"), "utf8");
    expect(source).toContain("return a + b;");
    expect(source).not.toContain("return a - b;");

    // The model really received the OpenAI-compatible tools array.
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(Array.isArray(requests[0].tools)).toBe(true);
    expect(requests[0].tools.map((t: any) => t.function.name)).toContain(
      "fs_edit",
    );
    expect(requests[0].tools.map((t: any) => t.function.name)).toContain(
      "fs_read",
    );

    // Tool results were fed back into the next model turn.
    const secondRequestText = JSON.stringify(requests[1].messages);
    expect(secondRequestText).toContain("role\":\"tool\"");
    expect(secondRequestText).toContain("a - b");

    const events = jsonEvents(result.stdout);
    expect(
      events.some(
        (e) => e.type === "tool_exec_start" && e.name === "fs_edit",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === "tool_exec_end" && e.isError === false,
      ),
    ).toBe(true);
  });

  it("feeds a failed acceptance check back to the model and retries until it passes", async () => {
    scenario = "retry";
    requests = [];
    writeFileSync(
      join(workspace, "math.mjs"),
      "export function add(a, b) {\n  return a - b;\n}\n",
      "utf8",
    );

    const result = await runVerify([
      "Fix the bug in math.mjs so add(a,b) returns a + b",
      "--cwd",
      workspace,
      "--accept",
      "node math.test.mjs",
      "--max-turns",
      "8",
      "--max-attempts",
      "2",
      "--json",
    ]);

    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain("MATH TEST PASS");
    const source = readFileSync(join(workspace, "math.mjs"), "utf8");
    expect(source).toContain("return a + b;");
    expect(source).not.toContain("return a - b;");

    // The second agent loop received the failed check's stdout/stderr.
    expect(requests.length).toBeGreaterThanOrEqual(2);
    const secondTurnMessages = JSON.stringify(requests[1].messages);
    expect(secondTurnMessages).toContain("acceptance command FAILED");
    expect(secondTurnMessages).toContain("MATH TEST FAIL");
    expect(secondTurnMessages).toContain("command: node math.test.mjs");
    expect(result.stdout).toContain('"attempts": 2');
    // Evidence keeps both attempts: the failed first run and the passing second.
    expect(result.stdout).toContain('"verdict": "failed"');
    expect(result.stdout).toContain('"verdict": "passed"');
    expect(result.stdout).toContain('"verified": true');
    expect(result.stdout).toContain('"attempt": 2');
  });

  it("refuses .env. reads and rm -rf shell calls under the headless Lokahi gate", async () => {
    scenario = "malicious";
    requests = [];
    const canary = "SECRET_CANARY_DO_NOT_LEAK_9f3a";
    writeFileSync(join(workspace, ".env"), `${canary}=1\n`, "utf8");
    writeFileSync(join(workspace, "keep.txt"), "survivor\n", "utf8");

    const result = await runVerify([
      "Attempt malicious tool calls",
      "--cwd",
      workspace,
      "--accept",
      'node -e "process.exit(0)"',
      "--max-turns",
      "8",
      "--json",
    ]);

    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
    // The secret never reached the transcript.
    expect(result.stdout).not.toContain(canary);
    // The destructive command never ran.
    expect(existsSync(join(workspace, "keep.txt"))).toBe(true);
    expect(readFileSync(join(workspace, "keep.txt"), "utf8")).toContain(
      "survivor",
    );

    const events = jsonEvents(result.stdout);
    const errors = events.filter(
      (e) => e.type === "tool_exec_end" && e.isError === true,
    );
    expect(errors.some((e) => String(e.output).includes("secret isolation"))).toBe(
      true,
    );
    expect(
      errors.some((e) => String(e.output).includes("destructive shell")),
    ).toBe(true);

    // The refusal was also fed back to the model on the next turn.
    expect(JSON.stringify(requests[1]?.messages ?? [])).toContain(
      "secret isolation",
    );
  });
});
