/**
 * Headless session persistence after a kill, proven by execution.
 *
 * Spawns the real launcher (`bin/dirgha.mjs`) against a local mock
 * OpenAI-compatible server that stalls mid-stream, SIGKILLs the run once its
 * prompt reached the store, then resumes the same id with `dirgha resume`.
 * No external network.
 * Prerequisite: a built `dist/` (same as the launcher exit-code suite).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const launcher = join(repoRoot, "bin", "dirgha.mjs");
const built = existsSync(join(repoRoot, "dist", "cli", "main.js"));
const STRIPPED_ENV = [
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "NVIDIA_API_KEY",
  "MISTRAL_API_KEY",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "DIRGHA_SESSION_ID",
  "DIRGHA_SESSIONS_DIR",
] as const;

const roots: string[] = [];
const children: ChildProcess[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function startMockProvider(): Promise<{ url: string; release: () => void }> {
  let requests = 0;
  let held: import("node:http").ServerResponse | null = null;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (requests === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
        held = res;
        return;
      }
      const chunks = [
        JSON.stringify({ choices: [{ delta: { content: "forty-one plus one is forty-two" } }] }),
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 6 } }),
        "[DONE]",
      ];
      for (const chunk of chunks) res.write(chunk === "[DONE]" ? "data: [DONE]\n\n" : `data: ${chunk}\n\n`);
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    release: () => {
      held?.end();
      held = null;
    },
  };
}

function childEnv(home: string, baseUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NO_COLOR: "1",
    DIRGHA_NO_UPDATE_CHECK: "1",
    CUSTOM_BASE_URL: baseUrl,
    CUSTOM_API_KEY: "test-key",
    CUSTOM_MODEL: "test-model",
  };
  for (const name of STRIPPED_ENV) delete env[name];
  return env;
}

function launch(args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, [launcher, ...args, "-m", "custom/test-model"], {
    cwd,
    env,
    stdio: "ignore",
  });
  children.push(child);
  return child;
}

const exitOf = (child: ChildProcess) => new Promise<number | null>((done) => child.once("exit", (code) => done(code)));

async function sessionWithPrompt(sessionsDir: string, needle: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (existsSync(sessionsDir)) {
      for (const name of readdirSync(sessionsDir)) {
        if (!name.endsWith(".jsonl")) continue;
        if (readFileSync(join(sessionsDir, name), "utf8").includes(needle)) return name.replace(/\.jsonl$/, "");
      }
    }
    await sleep(100);
  }
  throw new Error(`no session file with "${needle}" appeared in ${sessionsDir}`);
}

describe.skipIf(!built)("headless ask persists a session and resumes after SIGKILL", () => {
  it(
    "writes the prompt before the model call, survives kill -9 and continues",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "dirgha-headless-session-"));
      roots.push(root);
      const sessionsDir = join(root, ".dirgha", "sessions");
      const provider = await startMockProvider();
      const env = childEnv(root, provider.url);

      const ask = launch(
        ["ask", "remember the number 41", "--json", "--no-mcp", "--no-lsp", "--max-turns", "1"],
        root,
        env,
      );
      const sessionId = await sessionWithPrompt(sessionsDir, "remember the number 41");
      ask.kill("SIGKILL");
      await exitOf(ask);
      provider.release();
      expect(readFileSync(join(sessionsDir, `${sessionId}.jsonl`), "utf8")).toContain("remember the number 41");

      const resumed = launch(["resume", sessionId, "add one", "--json"], root, env);
      expect(await exitOf(resumed)).toBe(0);
      const afterResume = readFileSync(join(sessionsDir, `${sessionId}.jsonl`), "utf8");
      expect(afterResume).toContain("add one");
      expect(afterResume).toContain("forty-one plus one is forty-two");
    },
    40_000,
  );
});
