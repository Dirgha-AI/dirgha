/**
 * Headless session persistence after a kill, proven by execution.
 *
 * Spawns the real launcher (`bin/dirgha.mjs`), points a custom OpenAI-
 * compatible provider at a local mock server that stalls mid-stream, SIGKILLs
 * the run once its prompt reached the store, then resumes the same session id
 * with `dirgha resume <id> "<prompt>"` and checks the answer was appended to
 * the same JSONL file. No external network is touched.
 *
 * Prerequisite: a built `dist/` (same as the launcher exit-code suite).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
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
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function sse(chunks: string[]): string[] {
  return chunks.map((chunk) => (chunk === "[DONE]" ? "data: [DONE]\n\n" : `data: ${chunk}\n\n`));
}

async function startMockProvider(): Promise<{
  url: string;
  held: () => ServerResponse | null;
  releaseHeld: () => void;
}> {
  let requests = 0;
  let held: ServerResponse | null = null;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests += 1;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (requests === 1) {
        // Stall the first turn mid-stream; the test kills the process here.
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
        held = res;
        return;
      }
      const body = sse([
        JSON.stringify({ choices: [{ delta: { content: "forty-one plus one is forty-two" } }] }),
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 6 } }),
        "[DONE]",
      ]);
      for (const chunk of body) res.write(chunk);
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    held: () => held,
    releaseHeld: () => {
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

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise((done) => child.once("exit", (code) => done(code)));
}

async function waitForPrompt(sessionsDir: string, needle: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(sessionsDir)) {
      for (const name of readdirSync(sessionsDir)) {
        if (!name.endsWith(".jsonl")) continue;
        const text = readFileSync(join(sessionsDir, name), "utf8");
        if (text.includes(needle)) return name.replace(/\.jsonl$/, "");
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

      const ask = spawn(
        process.execPath,
        [
          launcher,
          "ask",
          "remember the number 41",
          "--json",
          "--no-mcp",
          "--no-lsp",
          "-m",
          "custom/test-model",
          "--max-turns",
          "1",
        ],
        { cwd: root, env: childEnv(root, provider.url), stdio: "ignore" },
      );
      children.push(ask);

      const sessionId = await waitForPrompt(sessionsDir, "remember the number 41", 20_000);
      ask.kill("SIGKILL");
      await waitForExit(ask);
      provider.releaseHeld();

      const afterKill = readFileSync(join(sessionsDir, `${sessionId}.jsonl`), "utf8");
      expect(afterKill).toContain("remember the number 41");

      const resume = spawn(
        process.execPath,
        [
          launcher,
          "resume",
          sessionId,
          "add one",
          "--json",
          "-m",
          "custom/test-model",
        ],
        { cwd: root, env: childEnv(root, provider.url), stdio: ["ignore", "pipe", "pipe"] },
      );
      children.push(resume);
      let stderr = "";
      resume.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const code = await waitForExit(resume);
      expect(stderr).not.toContain("not iterable");
      expect(code).toBe(0);

      const afterResume = readFileSync(join(sessionsDir, `${sessionId}.jsonl`), "utf8");
      expect(afterResume).toContain("add one");
      expect(afterResume).toContain("forty-one plus one is forty-two");

      // The headless verb can also continue a saved session directly.
      const continued = spawn(
        process.execPath,
        [
          launcher,
          "ask",
          "--resume",
          sessionId,
          "and one more",
          "--json",
          "--no-mcp",
          "-m",
          "custom/test-model",
          "--max-turns",
          "1",
        ],
        { cwd: root, env: childEnv(root, provider.url), stdio: "ignore" },
      );
      children.push(continued);
      expect(await waitForExit(continued)).toBe(0);
      const afterContinue = readFileSync(join(sessionsDir, `${sessionId}.jsonl`), "utf8");
      expect(afterContinue).toContain("and one more");
    },
    40_000,
  );
});
