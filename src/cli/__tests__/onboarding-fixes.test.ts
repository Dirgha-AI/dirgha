/**
 * First-run / onboarding defect fixes (audit C6–C14, brief w01).
 *
 * Covers: models-cmd unmapped providers must not read as `configured`
 * (C7), `keys set` must refuse unknown env names unless `--force` (C6),
 * desktop must resolve `desktop/dist` from the package root, never the
 * caller's cwd (C9/C10), `DIRGHA_NO_UPDATE_CHECK=1` must gate the
 * background update check (C11), and the sqlite-vec banner must not
 * double the `v` prefix (C13). Doctor/gateway behaviour is covered in
 * `bin/dirgha.test.mjs`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isConfigured,
  providerConfigState,
  runModels,
} from "../models-cmd.js";
import { isKnownKeyName, keysSubcommand } from "../subcommands/keys.js";
import { listEnvVars } from "../../auth/providers.js";
import {
  desktopSubcommand,
  resolveDesktopDistRoot,
  resolvePackageRoot,
} from "../subcommands/desktop.js";
import {
  checkStartupUpdate,
  getUpdateBannerVersion,
  isUpdateCheckDisabled,
} from "../update-check.js";
import { formatVecVersion } from "../../state/vec.js";

const repoRoot = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const keysPath = join(homedir(), ".dirgha", "keys.json");

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("models-cmd provider configuration state (C7)", () => {
  it("marks a mapped provider configured only when its env var is present", () => {
    expect(providerConfigState("anthropic", {})).toBe("unconfigured");
    expect(providerConfigState("anthropic", { ANTHROPIC_API_KEY: "sk-test" })).toBe(
      "configured",
    );
    expect(isConfigured("anthropic", {})).toBe(false);
    expect(isConfigured("anthropic", { ANTHROPIC_API_KEY: "sk-test" })).toBe(true);
  });

  it("marks unmapped providers unknown, never configured", () => {
    expect(providerConfigState("deepseek", {})).toBe("unknown");
    expect(providerConfigState("deepseek", { DEEPSEEK_API_KEY: "sk-test" })).toBe(
      "unknown",
    );
    expect(isConfigured("deepseek", { DEEPSEEK_API_KEY: "sk-test" })).toBe(false);
  });

  it("keeps ollama (explicitly no key required) configured", () => {
    expect(providerConfigState("ollama", {})).toBe("configured");
  });

  it("does not print (configured) for an unmapped provider in runModels output", () => {
    const saved: Record<string, string | undefined> = {};
    for (const env of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "NVIDIA_API_KEY", "OPENROUTER_API_KEY"]) {
      saved[env] = process.env[env];
      delete process.env[env];
    }
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      expect(runModels()).toBe(0);
    } finally {
      spy.mockRestore();
      for (const [env, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[env];
        else process.env[env] = value;
      }
    }
    const output = stripAnsi(chunks.join(""));
    const headerFor = (provider: string) =>
      output
        .split("\n")
        .find((line) => new RegExp(`^${provider}\\s*\\(`).test(line.trim()));
    const deepseekLine = headerFor("deepseek");
    expect(deepseekLine).toBeDefined();
    expect(deepseekLine).toContain("(unknown)");
    expect(deepseekLine).not.toContain("(configured)");
    const anthropicLine = headerFor("anthropic");
    expect(anthropicLine).toBeDefined();
    expect(anthropicLine).toContain("unconfigured");
  });
});

describe("keys set validation (C6)", () => {
  beforeEach(() => {
    rmSync(keysPath, { force: true });
  });

  afterEach(() => {
    rmSync(keysPath, { force: true });
    vi.restoreAllMocks();
  });

  it("recognises the provider env vars from listEnvVars()", () => {
    for (const envVar of listEnvVars()) {
      expect(isKnownKeyName(envVar)).toBe(true);
    }
    expect(isKnownKeyName("OPENAI_API_KEY")).toBe(true);
    expect(isKnownKeyName("BOGUS_KEY")).toBe(false);
  });

  it("refuses an unknown key name with exit 2, lists valid names, and stores nothing", async () => {
    const errChunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk));
      return true;
    });
    const code = await keysSubcommand.run(["set", "BOGUS_KEY", "abc"], { cwd: repoRoot });
    expect(code).toBe(2);
    const stderr = stripAnsi(errChunks.join(""));
    expect(stderr).toContain("BOGUS_KEY");
    expect(stderr).toContain("OPENAI_API_KEY");
    expect(stderr).toContain("--force");
    expect(existsSync(keysPath)).toBe(false);
  });

  it("stores an unknown key name when --force is passed", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await keysSubcommand.run(
      ["set", "BOGUS_KEY", "abc123", "--force"],
      { cwd: repoRoot },
    );
    expect(code).toBe(0);
    const stored = JSON.parse(readFileSync(keysPath, "utf8")) as Record<string, string>;
    expect(stored["BOGUS_KEY"]).toBe("abc123");
  });

  it("stores a known key name without --force", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await keysSubcommand.run(
      ["set", "OPENAI_API_KEY", "sk-test-1234"],
      { cwd: repoRoot },
    );
    expect(code).toBe(0);
    const stored = JSON.parse(readFileSync(keysPath, "utf8")) as Record<string, string>;
    expect(stored["OPENAI_API_KEY"]).toBe("sk-test-1234");
  });
});

describe("desktop bundle resolution (C9/C10)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves desktop/dist relative to the package root, not the cwd", () => {
    expect(resolvePackageRoot()).toBe(repoRoot);
    expect(resolveDesktopDistRoot()).toBe(join(repoRoot, "desktop", "dist"));
  });

  it("reports the package-root dist path (never <cwd>/desktop/dist) when missing", async () => {
    const distRoot = resolveDesktopDistRoot();
    if (existsSync(distRoot)) return; // bundle built: nothing to report
    const cwd = mkdtempSync(join(tmpdir(), "dirgha-desktop-cwd-"));
    const errChunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk));
      return true;
    });
    try {
      const code = await desktopSubcommand.run([], { cwd });
      expect(code).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
    const stderr = stripAnsi(errChunks.join(""));
    expect(stderr).toContain(distRoot);
    expect(stderr.toLowerCase()).toContain("source");
    expect(stderr).not.toContain(join(cwd, "desktop"));
  });

  it("prints usage for --help instead of launching", async () => {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await desktopSubcommand.run(["--help"], { cwd: repoRoot });
    expect(code).toBe(0);
    expect(stripAnsi(chunks.join(""))).toContain("dirgha desktop");
  });
});

describe("update check opt-out (C11/C14)", () => {
  const envKeys = ["DIRGHA_NO_UPDATE_CHECK"] as const;
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = {};
    for (const key of envKeys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is disabled only by DIRGHA_NO_UPDATE_CHECK=1 (or true)", () => {
    expect(isUpdateCheckDisabled({})).toBe(false);
    expect(isUpdateCheckDisabled({ DIRGHA_NO_UPDATE_CHECK: "0" })).toBe(false);
    expect(isUpdateCheckDisabled({ DIRGHA_NO_UPDATE_CHECK: "1" })).toBe(true);
    expect(isUpdateCheckDisabled({ DIRGHA_NO_UPDATE_CHECK: "true" })).toBe(true);
  });

  it("makes no network call when DIRGHA_NO_UPDATE_CHECK=1", async () => {
    process.env.DIRGHA_NO_UPDATE_CHECK = "1";
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(checkStartupUpdate("0.0.1")).resolves.toBeUndefined();
    await expect(getUpdateBannerVersion("0.0.1")).resolves.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("creates ~/.dirgha with mode 0o700 (source-level guarantee)", () => {
    const source = readFileSync(
      join(repoRoot, "src", "cli", "update-check.ts"),
      "utf8",
    );
    expect(source).toContain("mode: 0o700");
    const main = readFileSync(join(repoRoot, "src", "cli", "main.ts"), "utf8");
    expect(main).toContain("DIRGHA_NO_UPDATE_CHECK");
    expect(main).toContain("isUpdateCheckDisabled");
  });
});

describe("sqlite-vec version banner (C13)", () => {
  it("does not double the v prefix", () => {
    expect(formatVecVersion("0.1.9")).toBe("v0.1.9");
    expect(formatVecVersion("v0.1.9")).toBe("v0.1.9");
  });
});

describe("docs: install order and telemetry page (targets 8/C11)", () => {
  it("README orders install -> demo -> doctor", () => {
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
    const install = readme.indexOf("npm install -g @dirgha/code");
    const demo = readme.indexOf("dirgha demo", install);
    const doctor = readme.indexOf("dirgha doctor", demo);
    expect(install).toBeGreaterThan(-1);
    expect(demo).toBeGreaterThan(install);
    expect(doctor).toBeGreaterThan(demo);
  });

  it("telemetry doc names the real endpoint and exact payload fields", () => {
    const doc = readFileSync(
      join(repoRoot, "docs", "privacy", "CLI-TELEMETRY.md"),
      "utf8",
    );
    expect(doc).toContain("https://t.dirgha.ai/v1/cli");
    for (const field of ["api_key", "distinct_id", "properties", "timestamp", "error_class"]) {
      expect(doc).toContain(field);
    }
    expect(doc).not.toContain("defaults to Posthog Cloud");
    expect(doc).toContain("DIRGHA_NO_UPDATE_CHECK=1");
  });
});
