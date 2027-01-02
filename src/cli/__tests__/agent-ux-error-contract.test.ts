import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = resolve(fileURLToPath(new URL("../../..", import.meta.url)), "bin/dirgha.mjs");

type Result = { code: number | null; stdout: string; stderr: string };

function run(args: string[], home: string): Promise<Result> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: home,
      env: {
        ...process.env,
        HOME: home,
        CI: "1",
        NO_COLOR: "1",
        // Never read provider credentials from a developer shell.
        DEEPSEEK_API_KEY: "",
        OPENROUTER_API_KEY: "",
        OPENAI_API_KEY: "",
        ANTHROPIC_API_KEY: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(deadline); reject(error); });
    child.on("close", (code) => {
      clearTimeout(deadline);
      resolveRun({ code, stdout, stderr });
    });
  });
}

describe("agent-facing CLI errors", () => {
  it("rejects an unknown standalone global option with usage on stderr", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const result = await run(["--definitely-not-a-flag"], home);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("unknown option: --definitely-not-a-flag");
      expect(result.stderr).toContain("dirgha --help");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects an invalid gateway port without starting a server", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const result = await run(["gateway", "--port", "not-a-number"], home);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Invalid value for --port");
      expect(result.stderr).toContain("1 to 65535");
      expect(result.stderr).not.toContain("Gateway listening");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("emits a single structured provider error without human stderr", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const result = await run(["ask", "Say hello", "--json"], home);
      expect(result.code).toBe(2);
      expect(result.stderr).toBe("");
      const lines = result.stdout.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ type: "error", reason: "provider" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports loop usage errors with exit 2", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const missing = await run(["loop"], home);
      expect(missing.code).toBe(2);
      expect(missing.stdout).toContain("Usage: dirgha loop");
      const unknown = await run(["loop", "definitely-not-a-command"], home);
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain("dirgha loop --help");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
