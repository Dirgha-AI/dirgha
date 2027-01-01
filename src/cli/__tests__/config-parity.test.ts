import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getConfigValue,
  loadConfig,
  parseJsonc,
  redactConfigForDisplay,
  runConfigCommand,
  setUserConfigValue,
  substituteConfigVars,
} from "../config.js";

let home: string;
let cwd: string;
const originalHome = process.env.HOME;

function writeUser(text: string, name = "config.json"): void {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(join(home, ".dirgha", name), text, "utf8");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-config-parity-home-"));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-config-parity-cwd-"));
  process.env.HOME = home;
  delete process.env.DIRGHA_MODEL;
  delete process.env.DIRGHA_CLEAN;
  delete process.env.DIRGHA_TEST_MODEL;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe("JSONC config parsing (C-02)", () => {
  it("accepts comments and trailing commas and keeps // inside strings", () => {
    const parsed = parseJsonc(`{
      // a line comment
      "$schema": "https://example.test/config.json",
      "model": "provider/model//not-a-comment", /* block */
      "maxTurns": 12,
    }`) as Record<string, unknown>;
    expect(parsed.model).toBe("provider/model//not-a-comment");
    expect(parsed.maxTurns).toBe(12);
    expect(parsed.$schema).toBe("https://example.test/config.json");
  });

  it("loads a commented user config through loadConfig", async () => {
    writeUser(`{
      // hand-edited
      "$schema": "https://example.test/config.json",
      "theme": "monochrome",
      "maxTurns": 7,
    }`);
    const cfg = await loadConfig(cwd);
    expect(cfg.theme).toBe("monochrome");
    expect(cfg.maxTurns).toBe(7);
    expect("$schema" in (cfg as unknown as Record<string, unknown>)).toBe(false);
  });

  it("reads a project .dirgha/config.jsonc file", async () => {
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "config.jsonc"),
      `{ // project\n "theme": "monochrome" }`,
      "utf8",
    );
    const cfg = await loadConfig(cwd);
    expect(cfg.theme).toBe("monochrome");
  });
});

describe("config variable substitution (C-03)", () => {
  it("expands {env:VAR} and {file:path} recursively", () => {
    const settings = mkdtempSync(join(tmpdir(), "dirgha-config-vars-"));
    writeFileSync(join(settings, "endpoint.txt"), "https://endpoint.test\n");
    const out = substituteConfigVars(
      {
        a: "{env:DIRGHA_TEST_VAR}",
        b: ["{file:endpoint.txt}", 3],
      },
      { configDir: settings, env: { DIRGHA_TEST_VAR: "resolved-value" } },
    );
    expect(out.a).toBe("resolved-value");
    expect(out.b[0]).toBe("https://endpoint.test\n");
    expect(out.b[1]).toBe(3);
    rmSync(settings, { recursive: true, force: true });
  });

  it("warns with the missing name only and never logs values", async () => {
    writeUser(`{ "model": "{env:DIRGHA_MISSING_VAR}" }`);
    const warnings: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        warnings.push(String(chunk));
        return true;
      });
    try {
      const cfg = await loadConfig(cwd);
      expect(cfg.model).toBe("");
      expect(warnings.join("")).toContain("DIRGHA_MISSING_VAR");
    } finally {
      spy.mockRestore();
    }
  });

  it("substitutes configured values when loading user config", async () => {
    process.env.DIRGHA_TEST_MODEL = "openai/test-model";
    writeUser(`{ "model": "{env:DIRGHA_TEST_MODEL}" }`);
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe("openai/test-model");
  });
});

describe("dirgha config show/get/set (C-06)", () => {
  async function captureRun(argv: string[]): Promise<{
    code: number;
    out: string;
    err: string;
  }> {
    const out: string[] = [];
    const err: string[] = [];
    const outSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((c: string | Uint8Array) => {
        out.push(String(c));
        return true;
      });
    const errSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((c: string | Uint8Array) => {
        err.push(String(c));
        return true;
      });
    try {
      const code = await runConfigCommand(argv, { cwd });
      return { code, out: out.join(""), err: err.join("") };
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  it("prints usage for --help without loading config", async () => {
    const res = await captureRun(["--help"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("dirgha config <command>");
    expect(res.err).toBe("");
  });

  it("shows resolved config, masking credential fields", async () => {
    writeUser(
      JSON.stringify({
        theme: "monochrome",
        embeddingsBearerToken: "dummy-marker-token-value",
      }),
    );
    const res = await captureRun(["show", "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out) as {
      ok: boolean;
      data: { theme: string; embeddingsBearerToken: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.theme).toBe("monochrome");
    expect(parsed.data.embeddingsBearerToken).toBe("[REDACTED]");
    expect(res.out).not.toContain("dummy-marker-token-value");
  });

  it("gets a dotted key and fails on an unknown key", async () => {
    writeUser(JSON.stringify({ compaction: { triggerTokens: 4321 } }));
    const okRes = await captureRun(["get", "compaction.triggerTokens"]);
    expect(okRes.code).toBe(0);
    expect(okRes.out.trim()).toBe("4321");
    const missing = await captureRun(["get", "no.such.key", "--json"]);
    expect(missing.code).toBe(1);
    const parsed = JSON.parse(missing.err) as { ok: boolean; error: { code: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("NOT_FOUND");
  });

  it("sets a value in the user config and keeps existing keys", async () => {
    writeUser(`{ // keep me\n "theme": "monochrome", }`);
    const res = await captureRun(["set", "maxTurns", "17"]);
    expect(res.code).toBe(0);
    const written = JSON.parse(
      readFileSync(join(home, ".dirgha", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(written.maxTurns).toBe(17);
    expect(written.theme).toBe("monochrome");
    expect(getConfigValue(written, "maxTurns")).toBe(17);

    const nested = setUserConfigValue("compaction.preserveLastTurns", "9");
    expect(nested.value).toBe(9);
    expect(getConfigValue(JSON.parse(readFileSync(nested.path, "utf8")), "compaction.preserveLastTurns")).toBe(9);
  });

  it("redacts credential-looking keys only", () => {
    const redacted = redactConfigForDisplay({
      keymap: "kept",
      embeddingsBearerToken: "hidden",
    }) as Record<string, unknown>;
    expect(redacted.keymap).toBe("kept");
    expect(redacted.embeddingsBearerToken).toBe("[REDACTED]");
  });
});

describe("unknown verb with --help is refused (C-06)", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "..", "..", "..");
  const cliPath = join(repoRoot, "bin", "dirgha.mjs");

  it("answers config --help and rejects a bogus verb instead of prompting", () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: "1",
      DIRGHA_NO_UPDATE_CHECK: "1",
    };
    delete env.OPENAI_API_KEY;
    delete env.ANTHROPIC_API_KEY;
    delete env.DEEPSEEK_API_KEY;

    const help = spawnSync(process.execPath, [cliPath, "config", "--help"], {
      encoding: "utf8",
      cwd,
      env,
      timeout: 20_000,
      input: "",
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("dirgha config <command>");

    const unknown = spawnSync(
      process.execPath,
      [cliPath, "zzzunknownverb", "--help"],
      { encoding: "utf8", cwd, env, timeout: 20_000, input: "" },
    );
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("unknown command");
    expect(unknown.stdout).not.toContain("zzzunknownverb");
  });
});
