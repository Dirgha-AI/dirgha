import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const cli = join(repoRoot, "bin/dirgha.mjs");

type Result = {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
};

function run(args: string[], home: string, extraEnv: NodeJS.ProcessEnv = {}): Result {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (
      name.startsWith("DIRGHA_") ||
      name.startsWith("VITEST") ||
      name.startsWith("XDG_") ||
      name.endsWith("_API_KEY") ||
      name.endsWith("_API_TOKEN") ||
      ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "NODE_OPTIONS", "NODE_ENV", "NPM_CONFIG_USERCONFIG", "ATLASSIAN_SITE", "ATLASSIAN_USER_EMAIL"].includes(name)
    ) {
      delete env[name];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: "",
    HOMEPATH: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    NPM_CONFIG_USERCONFIG: join(home, "npmrc"),
    CI: "1",
    TERM: "dumb",
    NO_COLOR: "1",
    DIRGHA_NO_UPDATE_CHECK: "1",
    ...extraEnv,
  });
  const child = spawnSync(process.execPath, [cli, ...args], {
    cwd: home,
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    code: child.status,
    stdout: child.stdout,
    stderr: child.stderr,
    error: child.error?.message,
  };
}

describe("agent-facing CLI errors", () => {
  beforeAll(() => {
    expect(
      existsSync(join(repoRoot, "dist", "cli", "main.js")),
      "dist/cli/main.js is missing; run npm run build before this real-launcher suite",
    ).toBe(true);
  });
  it("rejects unknown global options on standalone and prompt paths", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      for (const args of [
        ["--definitely-not-a-flag"],
        ["--definitely-not-a-flag", "hello world"],
        ["--definitely-not-a-flag=1"],
        ["--definitely-not-a-flag=1", "hello world"],
      ]) {
        const result = await run(args, home);
        expect(result).toMatchObject({ code: 2 });
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("unknown option: --definitely-not-a-flag");
        expect(result.stderr).toContain("dirgha --help");
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects an invalid gateway port without starting a server", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const result = await run(["gateway", "--port", "not-a-number"], home);
      expect(result).toMatchObject({ code: 2 });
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
      const result = await run(["ask", "Say hello", "--json", "--no-mcp", "--no-lsp"], home);
      expect(result).toMatchObject({ code: 2 });
      expect(result.stderr).toBe("");
      const lines = result.stdout.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ type: "error", reason: "provider" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps first-run guidance out of configured-provider errors", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const result = await run(
        [
          "ask",
          "Say hello",
          "--model",
          "deepseek-v4-pro",
          "--no-mcp",
          "--no-lsp",
        ],
        home,
        { OPENROUTER_API_KEY: "test-not-a-real-key" },
      );
      expect(result).toMatchObject({ code: 2 });
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Stored keys: OPENROUTER_API_KEY");
      expect(result.stderr).not.toContain("New to Dirgha?");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("preserves equals-form global workspace-root diagnostics", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const result = await run(["--add-dir=packages", "Say hello", "--print"], home);
      expect(result).toMatchObject({ code: 2 });
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("not found: packages");
      expect(result.stderr).not.toContain("unknown option");

      await mkdir(join(home, "packages"));
      for (const spelling of ["--definitely-not-a-flag", "--definitely-not-a-flag=1"]) {
        const invalid = await run(["--add-dir=packages", "Say hello", "--print", spelling], home);
        expect(invalid).toMatchObject({ code: 2, stdout: "" });
        expect(invalid.stderr).toContain("unknown option: --definitely-not-a-flag");
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports loop usage errors with exit 2", async () => {
    const home = await mkdtemp(join(tmpdir(), "dirgha-cli-agent-ux-"));
    try {
      const missing = await run(["loop"], home);
      expect(missing).toMatchObject({ code: 2 });
      expect(missing.stdout).toContain("Usage: dirgha loop");
      const unknown = await run(["loop", "definitely-not-a-command"], home);
      expect(unknown).toMatchObject({ code: 2 });
      expect(unknown.stderr).toContain("dirgha loop --help");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
