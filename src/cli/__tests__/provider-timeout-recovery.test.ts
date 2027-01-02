import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../../bin/dirgha.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("../../../evals/enterprise-parity/lib/fake-services.mjs", import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function startFake(home: string, mode: "hang" | "echo") {
  const portFile = join(home, `${mode}-port.txt`);
  const child = spawn(process.execPath, [FAKE, "--mode", mode, "--hang-ms", "1500", "--port-file", portFile], { stdio: "ignore" });
  try {
    for (let i = 0; i < 150 && !existsSync(portFile); i++) await sleep(30);
    if (!existsSync(portFile)) throw new Error("fake model server did not start");
    return { child, url: `http://127.0.0.1:${readFileSync(portFile, "utf8").trim()}/v1` };
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}

function writeProviders(home: string, url: string) {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(join(home, ".dirgha", "providers.json"), JSON.stringify([
    { id: "local", label: "Battery loopback model", baseUrl: url, apiKey: "dummy-battery-token", defaultModel: "fake-model", supportsTools: true },
  ]));
  writeFileSync(join(home, ".dirgha", "config.json"), JSON.stringify({ model: "local/fake-model" }));
}

function runCli(home: string, prompt: string, timeoutMs?: number) {
  const env = { ...process.env, HOME: home, DIRGHA_NO_INK: "1", NO_COLOR: "1" };
  for (const key of Object.keys(env)) if (/_API_KEY$/.test(key)) delete env[key];
  const args = [CLI, "run", prompt, "--cwd", home, "--mode", "yolo", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"];
  if (timeoutMs !== undefined) args.push("--provider-timeout-ms", String(timeoutMs));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("CLI timed out")); }, 30_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe("provider timeout and graceful recovery", () => {
  it("reports the configured timeout, persists the session, and recovers", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirgha-provider-timeout-"));
    const hang = await startFake(home, "hang");
    try {
      writeProviders(home, hang.url);
      const run = await runCli(home, "hello", 500);
      const result = JSON.parse(run.stdout);
      expect(run.code).toBe(3);
      expect(result).toMatchObject({ ok: false, status: "error" });
      expect(result.error.code).toBe("PROVIDER_TIMEOUT");
      expect(result.error.message).toContain("500ms");
      expect(result.error.message).toMatch(/timed out/i);
      expect(result.error.message).not.toMatch(/check your internet connection/i);
      expect(run.stderr).not.toMatch(/UnhandledPromiseRejection|Unhandled 'error' event/);
      const sessions = join(home, ".dirgha", "sessions");
      const files = readdirSync(sessions).filter((file) => file.endsWith(".jsonl"));
      expect(files.some((file) => readFileSync(join(sessions, file), "utf8").includes("hello"))).toBe(true);
    } finally {
      hang.child.kill("SIGKILL");
    }

    const echo = await startFake(home, "echo");
    try {
      writeProviders(home, echo.url);
      const retry = await runCli(home, "hello again");
      const result = JSON.parse(retry.stdout);
      expect(retry.code).toBe(0);
      expect(result.ok).toBe(true);
      expect(result.text).toContain("FAKEMODEL");
    } finally {
      echo.child.kill("SIGKILL");
      rmSync(home, { recursive: true, force: true });
    }
  }, 40_000);
});
