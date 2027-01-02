/**
 * Tests for `dirgha computer setup` — one-step Savvy engine install, model
 * profile, enable and smoke test.
 *
 * Every child process is a scripted CommandRunner and the model-server probe
 * is injected, so the suite stays offline and never installs anything.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandResult, CommandRunner } from "../../../savvy/processAdapter.js";
import { createComputerSubcommand } from "../computer.js";
import {
  DEFAULT_SAVVY_BASE_URL,
  DEFAULT_SAVVY_MODEL,
  SAVVY_PACKAGE,
  SAVVY_PACKAGE_SPEC,
  SAVVY_VERSION,
  formatComputerSetup,
  runComputerSetup,
  type ComputerSetupOptions,
  type ModelServerProbe,
} from "../computer-setup.js";

const scratch: string[] = [];

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dirgha-computer-setup-${label}-`));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ok(stdout = ""): CommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

function failed(stderr: string, exitCode = 1): CommandResult {
  return { exitCode, stdout: "", stderr };
}

function scriptedRunner(
  handler: (argv: string[]) => CommandResult | undefined,
): { runner: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: CommandRunner = {
    async run(argv) {
      calls.push([...argv]);
      return handler([...argv]) ?? ok();
    },
  };
  return { runner, calls };
}

const DOCTOR_OK = JSON.stringify({
  ok: true,
  checks: [
    { name: "python", status: "pass", detail: "3.12.6 (>= 3.11)" },
    { name: "gate", status: "pass", detail: "self-test ok" },
  ],
  summary: { pass: 7, warn: 2, fail: 0 },
});

const PROFILE_JSON = JSON.stringify({
  id: "ui-tars-1.5-7b",
  resolved: "ui-tars-1.5-7b",
  family: "ui-tars",
  coordinate_space: "0-1000",
  licence: "Apache-2.0",
});

const GENERIC_PROFILE_JSON = JSON.stringify({
  id: "generic",
  resolved: "generic",
  family: "qwen3-vl",
  coordinate_space: "0-1000",
  licence: "operator-supplied",
});

const reachable: ModelServerProbe = async () => ({ reachable: true, detail: "HTTP 200" });
const unreachable: ModelServerProbe = async () => ({
  reachable: false,
  detail: "connect ECONNREFUSED 127.0.0.1:8000",
});

function makeSavvyBin(dir: string, name = process.platform === "win32" ? "savvy.exe" : "savvy"): string {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, name);
  writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function readConfig(configPath: string): Record<string, any> {
  return JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
}

async function runCli(argv: string[], setup: ComputerSetupOptions) {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await createComputerSubcommand({ setup }).run(argv, { cwd: process.cwd() });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
}

function jsonLine(out: string): Record<string, any> {
  const lines = out.split("\n").filter((line) => line.trim() !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, any>;
}

describe("dirgha computer setup", () => {
  it("--help lists setup without running anything", async () => {
    const { runner, calls } = scriptedRunner(() => undefined);
    const { code, out } = await runCli(["--help"], { runner, configPath: join(tempDir("help"), "config.json") });
    expect(code).toBe(0);
    expect(out).toContain("setup [--model <id>] [--base-url <url>] [--api-key-env <VAR>] [--dry-run]");
    expect(calls).toHaveLength(0);
  });

  it("dry-run plans the install without running commands or writing config", async () => {
    const dir = tempDir("dry");
    const configPath = join(dir, "config.json");
    const { runner, calls } = scriptedRunner(() => undefined);
    const { code, out } = await runCli(["setup", "--dry-run", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.ok).toBe(true);
    expect(body.data.dryRun).toBe(true);
    expect(body.data.ok).toBe(true);
    expect(body.data.steps.map((step: { status: string }) => step.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(body.data.steps[0].detail).toContain("pip install --user --upgrade dirgha-savvy");
    expect(calls).toHaveLength(0);
    expect(existsSync(configPath)).toBe(false);
  });

  it("pins the pip install to one released dirgha-savvy version", async () => {
    expect(SAVVY_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(SAVVY_PACKAGE_SPEC).toBe(`${SAVVY_PACKAGE}==${SAVVY_VERSION}`);
    const dir = tempDir("pin");
    const { runner } = scriptedRunner(() => undefined);
    const { out } = await runCli(["setup", "--dry-run", "--json"], {
      runner,
      probe: reachable,
      configPath: join(dir, "config.json"),
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(jsonLine(out).data.steps[0].detail).toContain(`dirgha-savvy==${SAVVY_VERSION}`);
  });

  it("passes all four steps when the engine is installed, the model server answers and smoke passes", async () => {
    const dir = tempDir("ready");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner, calls } = scriptedRunner((argv) => {
      if (argv[1] === "models" && argv[2] === "show") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok (9 records) | replay 2/2 | 0 model calls\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.ok).toBe(true);
    expect(body.data.engine).toMatchObject({ installed: true, command: bin, source: "env", installedNow: false });
    expect(body.data.enabled).toBe(true);
    expect(body.data.steps.map((step: { id: string; status: string }) => `${step.id}:${step.status}`)).toEqual([
      "engine:pass",
      "model:pass",
      "enable:pass",
      "smoke:pass",
    ]);
    expect(body.data.steps[3].detail).toContain("7 passed, 2 warnings, 0 failed");
    expect(body.data.steps[3].detail).toContain("demo: PASS: chain ok");
    expect(calls).toEqual([
      [bin, "models", "show", DEFAULT_SAVVY_MODEL, "--json"],
      [bin, "doctor", "--json"],
      [bin, "demo", "--quiet"],
    ]);
    const cfg = readConfig(configPath);
    expect(cfg.savvy).toMatchObject({
      enabled: true,
      model: DEFAULT_SAVVY_MODEL,
      baseUrl: DEFAULT_SAVVY_BASE_URL,
    });
    expect(
      body.data.nextSteps.some(
        (step: string) =>
          step.includes(`--base-url ${DEFAULT_SAVVY_BASE_URL}`) &&
          step.includes(`--model ${DEFAULT_SAVVY_MODEL}`),
      ),
    ).toBe(true);
  });

  it("installs the engine with pip --user, records savvy.bin when the script is outside PATH, then smoke tests", async () => {
    const dir = tempDir("install");
    const configPath = join(dir, ".dirgha", "config.json");
    const scriptsDir = join(dir, "python-scripts");
    mkdirSync(scriptsDir, { recursive: true });
    const installedBin = join(scriptsDir, process.platform === "win32" ? "savvy.exe" : "savvy");
    const { runner, calls } = scriptedRunner((argv) => {
      if (argv[0] === "python3" && argv[1] === "-c" && argv[2]?.includes("sys.prefix")) {
        return ok("3.12\nsystem\n");
      }
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "pip") {
        writeFileSync(installedBin, "#!/bin/sh\nexit 0\n", "utf8");
        if (process.platform !== "win32") chmodSync(installedBin, 0o755);
        return ok("Successfully installed dirgha-savvy-0.2.0\n");
      }
      if (argv[0] === "python3" && argv[1] === "-c" && argv[2]?.includes("sysconfig")) {
        return ok(`${scriptsDir}\n`);
      }
      if (argv[0] === installedBin && argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[0] === installedBin && argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[0] === installedBin && argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: unreachable,
      configPath,
      env: { PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.ok).toBe(true);
    expect(body.data.engine).toMatchObject({ installed: true, command: installedBin, source: "config", installedNow: true });
    expect(body.data.steps[0].detail).toContain("Installed dirgha-savvy");
    expect(body.data.steps[0].detail).toContain("savvy.bin");
    // Model server unreachable is a warning, not a failure.
    expect(body.data.steps[1].status).toBe("warn");
    expect(body.data.steps[1].hint).toContain("No local model runtime found");
    expect(body.data.nextSteps.some((step: string) => step.includes("No local model runtime found"))).toBe(true);
    expect(calls[0][0]).toBe("python3");
    expect(calls[0][1]).toBe("-c");
    expect(calls[0][2]).toContain("sys.version_info");
    expect(calls[0][2]).toContain("sys.prefix");
    expect(calls[1]).toEqual(["python3", "-m", "pip", "install", "--user", "--upgrade", SAVVY_PACKAGE_SPEC]);
    expect(calls.some((argv) => argv[0] === installedBin && argv[1] === "doctor")).toBe(true);
    const cfg = readConfig(configPath);
    expect(cfg.savvy.bin).toBe(installedBin);
    expect(cfg.savvy.enabled).toBe(true);
  });

  it("falls back to a dedicated virtualenv when the system Python refuses user installs", async () => {
    const dir = tempDir("venv");
    const configPath = join(dir, ".dirgha", "config.json");
    const venvDir = join(dir, ".dirgha", "savvy-venv");
    const venvPython = join(venvDir, "bin", "python");
    const venvBin = join(venvDir, "bin", "savvy");
    const { runner, calls } = scriptedRunner((argv) => {
      if (argv[0] === "python3" && argv[1] === "-c" && argv[2]?.includes("sys.prefix")) return ok("3.12\nsystem\n");
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "pip") {
        return failed("error: externally-managed-environment\n\nThis environment is externally managed");
      }
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "venv") {
        mkdirSync(join(venvDir, "bin"), { recursive: true });
        writeFileSync(venvPython, "#!/bin/sh\nexit 0\n", "utf8");
        writeFileSync(venvBin, "#!/bin/sh\nexit 0\n", "utf8");
        chmodSync(venvPython, 0o755);
        chmodSync(venvBin, 0o755);
        return ok();
      }
      if (argv[0] === venvPython && argv[1] === "-m" && argv[2] === "pip") {
        return ok("Successfully installed dirgha-savvy-0.2.0\n");
      }
      if (argv[0] === venvBin && argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[0] === venvBin && argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[0] === venvBin && argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.ok).toBe(true);
    expect(body.data.engine).toMatchObject({ installed: true, command: venvBin, source: "config", installedNow: true });
    expect(body.data.steps[0].detail).toContain("savvy-venv");
    expect(calls.some((argv) => argv[0] === "python3" && argv[1] === "-m" && argv[2] === "venv" && argv[3] === venvDir)).toBe(true);
    expect(calls.some((argv) => argv[0] === venvPython && argv[2] === "pip" && argv.includes(SAVVY_PACKAGE_SPEC))).toBe(true);
    expect(readConfig(configPath).savvy.bin).toBe(venvBin);
  });

  it("fails the engine step when pip and the virtualenv fallback both fail", async () => {
    const dir = tempDir("pipfail");
    const configPath = join(dir, ".dirgha", "config.json");
    const { runner } = scriptedRunner((argv) => {
      if (argv[0] === "python3" && argv[1] === "-c") return ok("3.12\nsystem\n");
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "pip") return failed("ERROR: No matching distribution found for dirgha-savvy");
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "venv") return failed("ensurepip is not available");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.ok).toBe(true);
    expect(body.data.ok).toBe(false);
    expect(body.data.steps[0].status).toBe("fail");
    expect(body.data.steps[0].detail).toContain(`pip install ${SAVVY_PACKAGE_SPEC} failed`);
    expect(body.data.steps[1].status).toBe("skipped");
    expect(body.data.steps[3].status).toBe("fail");
    expect(body.data.nextSteps.length).toBeGreaterThan(0);
  });

  it("fails honestly when the python interpreter cannot be spawned", async () => {
    const dir = tempDir("nopython");
    const configPath = join(dir, "config.json");
    const runner: CommandRunner = {
      async run() {
        return { exitCode: 127, stdout: "", stderr: "", spawnError: "spawn python3 ENOENT" };
      },
    };
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.data.steps[0].status).toBe("fail");
    expect(body.data.steps[0].detail).toContain("Could not run python3");
    expect(body.data.steps[0].hint).toContain("Python 3.11+");
  });

  it("warns on an unknown model id that resolves to the generic profile", async () => {
    const dir = tempDir("generic");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(GENERIC_PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--model", "my-custom-vlm", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.model).toBe("my-custom-vlm");
    expect(body.data.steps[1].status).toBe("warn");
    expect(body.data.steps[1].detail).toContain("Unknown model id my-custom-vlm");
    expect(body.data.steps[1].hint).toContain("savvy models list");
  });

  it("fails the model step when savvy models show fails", async () => {
    const dir = tempDir("modelsfail");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return failed("Traceback: RuntimeError: profile table corrupt");
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.data.ok).toBe(false);
    expect(body.data.steps[1].status).toBe("fail");
    expect(body.data.steps[1].detail).toContain("savvy models show ui-tars-1.5-7b failed");
    expect(body.data.steps[1].hint).toContain("0.2.0");
  });

  it("warns instead of failing when the installed engine predates the savvy models command", async () => {
    const dir = tempDir("oldengine");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") {
        return { exitCode: 2, stdout: "unknown command: models (available: doctor, demo, mcp)\n", stderr: "" };
      }
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.ok).toBe(true);
    expect(body.data.steps[1].status).toBe("warn");
    expect(body.data.steps[1].detail).toContain("does not expose 'savvy models'");
    expect(body.data.steps[1].detail).toContain("model server reachable");
    expect(body.data.steps[1].hint).toContain("Upgrade dirgha-savvy");
    expect(readConfig(configPath).savvy.model).toBe(DEFAULT_SAVVY_MODEL);
  });

  it("fails the smoke step when savvy doctor reports a failing check", async () => {
    const dir = tempDir("doctorfail");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            checks: [{ name: "gate", status: "fail", detail: "gate self-test raised RuntimeError" }],
            summary: { pass: 5, warn: 1, fail: 1 },
          }),
          stderr: "",
        };
      }
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.data.steps[3].status).toBe("fail");
    expect(body.data.steps[3].detail).toContain("gate: gate self-test raised RuntimeError");
  });

  it("fails the smoke step when savvy demo exits non-zero", async () => {
    const dir = tempDir("demofail");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return failed("savvy demo failed: receipt chain does not verify");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.data.steps[3].status).toBe("fail");
    expect(body.data.steps[3].detail).toContain("savvy demo failed");
  });

  it("honours --no-install, --no-enable and --no-smoke", async () => {
    const dir = tempDir("flags");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner, calls } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      return undefined;
    });
    const noInstall = await runCli(["setup", "--no-install", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(noInstall.code).toBe(1);
    expect(jsonLine(noInstall.out).data.steps[0].detail).toContain("--no-install");

    const noEnableConfig = join(dir, "no-enable.json");
    const noEnable = await runCli(["setup", "--no-enable", "--no-smoke", "--json"], {
      runner,
      probe: reachable,
      configPath: noEnableConfig,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(noEnable.code).toBe(0);
    const body = jsonLine(noEnable.out);
    expect(body.data.steps[2].status).toBe("skipped");
    expect(body.data.steps[2].detail).toContain("--no-enable");
    expect(body.data.steps[3].status).toBe("skipped");
    expect(body.data.steps[3].detail).toContain("--no-smoke");
    expect(body.data.enabled).toBe(false);
    expect(existsSync(noEnableConfig)).toBe(false);
    expect(calls.some((argv) => argv[1] === "doctor" || argv[1] === "demo")).toBe(false);
  });

  it("rejects an invalid model id or base URL with INVALID_ARGUMENT", async () => {
    const dir = tempDir("invalid");
    const configPath = join(dir, "config.json");
    const { runner } = scriptedRunner(() => undefined);
    const badModel = await runCli(["setup", "--model", "../evil", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(badModel.code).toBe(1);
    expect(jsonLine(badModel.out).error.code).toBe("INVALID_ARGUMENT");

    const badUrl = await runCli(["setup", "--base-url", "ftp://127.0.0.1:8000/v1", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(badUrl.code).toBe(1);
    expect(jsonLine(badUrl.out).error.code).toBe("INVALID_ARGUMENT");

    const creds = await runCli(["setup", "--base-url", "http://user:pass@127.0.0.1:8000/v1", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: join(dir, "missing"), PATH: "" },
      platform: "linux",
    });
    expect(creds.code).toBe(1);
    expect(jsonLine(creds.out).error.code).toBe("INVALID_ARGUMENT");
  });

  it("preserves unrelated config keys when enabling", async () => {
    const dir = tempDir("preserve");
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ model: "keep-me", savvy: { note: "keep" }, custom: [1, 2] }),
      "utf8",
    );
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const cfg = readConfig(configPath);
    expect(cfg.model).toBe("keep-me");
    expect(cfg.custom).toEqual([1, 2]);
    expect(cfg.savvy.note).toBe("keep");
    expect(cfg.savvy.enabled).toBe(true);
    expect(cfg.savvy.model).toBe(DEFAULT_SAVVY_MODEL);
  });

  it("fails with a plain-language message when Python is older than 3.11", async () => {
    const dir = tempDir("oldpython");
    const configPath = join(dir, "config.json");
    const { runner, calls } = scriptedRunner((argv) => {
      if (argv[0] === "python3" && argv[1] === "-c") return ok("3.9\nsystem\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.data.steps[0].status).toBe("fail");
    expect(body.data.steps[0].detail).toBe("Python 3.11 or newer is required (found 3.9)");
    expect(body.data.steps[0].hint).toContain("Python 3.11+");
    expect(calls.some((argv) => argv.includes("pip"))).toBe(false);
  });

  it("reads a hosted endpoint API key from the named environment variable and never stores it", async () => {
    const dir = tempDir("apikey");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const seenKeys: Array<string | undefined> = [];
    const probe: ModelServerProbe = async (_baseUrl, _timeout, apiKey) => {
      seenKeys.push(apiKey);
      return { reachable: true, detail: "HTTP 200" };
    };
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(
      ["setup", "--base-url", "https://models.example.test/v1", "--api-key-env", "SAVVY_API_KEY", "--json"],
      {
        runner,
        probe,
        configPath,
        env: { SAVVY_BIN: bin, PATH: "", SAVVY_API_KEY: "test-key-value-not-a-secret" },
        platform: "linux",
      },
    );
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.steps[1].status).toBe("pass");
    expect(body.data.steps[1].detail).toContain("API key from SAVVY_API_KEY");
    expect(seenKeys).toEqual(["test-key-value-not-a-secret"]);
    const raw = readFileSync(configPath, "utf8");
    expect(raw).not.toContain("test-key-value-not-a-secret");
    expect(readConfig(configPath).savvy.apiKeyEnv).toBe("SAVVY_API_KEY");
  });

  it("warns when the named API key variable is not set", async () => {
    const dir = tempDir("nokey");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(
      ["setup", "--base-url", "https://models.example.test/v1", "--api-key-env", "SAVVY_API_KEY", "--json"],
      {
        runner,
        probe: unreachable,
        configPath,
        env: { SAVVY_BIN: bin, PATH: "" },
        platform: "linux",
      },
    );
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.steps[1].status).toBe("warn");
    expect(body.data.steps[1].detail).toContain("SAVVY_API_KEY is not set");
    expect(body.data.steps[1].hint).toContain("Set SAVVY_API_KEY");
  });

  it("rejects an invalid --api-key-env name", async () => {
    const dir = tempDir("badkeyenv");
    const { runner } = scriptedRunner(() => undefined);
    const { code, out } = await runCli(["setup", "--api-key-env", "not a var", "--json"], {
      runner,
      probe: reachable,
      configPath: join(dir, "config.json"),
      env: { PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    expect(jsonLine(out).error.code).toBe("INVALID_ARGUMENT");
  });

  it("names the local model runtime it finds on PATH in the serve hint", async () => {
    const dir = tempDir("runtime");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const runtimeDir = join(dir, "runtime-bin");
    mkdirSync(runtimeDir, { recursive: true });
    const llama = join(runtimeDir, "llama-server");
    writeFileSync(llama, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(llama, 0o755);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: unreachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: runtimeDir },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.steps[1].hint).toContain("llama-server found at");
    expect(body.data.steps[1].hint).toContain(llama);
  });

  it("says no local runtime was found when neither llama-server nor vllm is on PATH", async () => {
    const dir = tempDir("noruntime");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: unreachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.steps[1].hint).toContain("No local model runtime found");
    expect(body.data.steps[1].hint).toContain("--api-key-env");
  });

  it("clears a previously recorded apiKeyEnv when re-run without --api-key-env", async () => {
    const dir = tempDir("clear-keyenv");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    writeFileSync(
      configPath,
      JSON.stringify({ savvy: { enabled: true, apiKeyEnv: "OLD_KEY_VAR", note: "keep" } }),
      "utf8",
    );
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(0);
    const cfg = readConfig(configPath);
    expect(cfg.savvy.apiKeyEnv).toBeUndefined();
    expect(cfg.savvy.note).toBe("keep");
  });

  it("uses the Windows venv layout (Scripts/python.exe, Scripts/savvy.exe) on win32", async () => {
    const dir = tempDir("winvenv");
    const configPath = join(dir, ".dirgha", "config.json");
    const venvDir = join(dir, ".dirgha", "savvy-venv");
    const venvPython = join(venvDir, "Scripts", "python.exe");
    const venvBin = join(venvDir, "Scripts", "savvy.exe");
    const { runner, calls } = scriptedRunner((argv) => {
      if (argv[0] === "python" && argv[1] === "-c") return ok("3.12\nsystem\n");
      if (argv[0] === "python" && argv[1] === "-m" && argv[2] === "pip") {
        return failed("error: externally-managed-environment");
      }
      if (argv[0] === "python" && argv[1] === "-m" && argv[2] === "venv") {
        mkdirSync(join(venvDir, "Scripts"), { recursive: true });
        writeFileSync(venvPython, "x", "utf8");
        writeFileSync(venvBin, "x", "utf8");
        return ok();
      }
      if (argv[0] === venvPython && argv[1] === "-m" && argv[2] === "pip") {
        return ok("Successfully installed dirgha-savvy-0.2.0\n");
      }
      if (argv[0] === venvBin && argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[0] === venvBin && argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[0] === venvBin && argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { PATH: "" },
      platform: "win32",
    });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.data.ok).toBe(true);
    expect(body.data.engine).toMatchObject({ installed: true, command: venvBin, source: "config", installedNow: true });
    expect(calls[0][0]).toBe("python");
    expect(calls.some((argv) => argv[0] === venvPython)).toBe(true);
    expect(readConfig(configPath).savvy.bin).toBe(venvBin);
  });

  it("reports the virtualenv creation failure when the fallback cannot start", async () => {
    const dir = tempDir("venvfail");
    const configPath = join(dir, ".dirgha", "config.json");
    const { runner } = scriptedRunner((argv) => {
      if (argv[0] === "python3" && argv[1] === "-c") return ok("3.12\nsystem\n");
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "pip") {
        return failed("error: externally-managed-environment");
      }
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "venv") {
        return failed("ensurepip is not available");
      }
      return undefined;
    });
    const { code, out } = await runCli(["setup", "--json"], {
      runner,
      probe: reachable,
      configPath,
      env: { PATH: "" },
      platform: "linux",
    });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.data.steps[0].status).toBe("fail");
    expect(body.data.steps[0].detail).toContain("externally-managed-environment");
    expect(body.data.steps[0].detail).toContain("virtualenv fallback failed: ensurepip is not available");
  });

  it("formats a human-readable report with step marks and next steps", async () => {
    const dir = tempDir("format");
    const configPath = join(dir, "config.json");
    const bin = makeSavvyBin(dir);
    const { runner } = scriptedRunner((argv) => {
      if (argv[1] === "models") return ok(PROFILE_JSON);
      if (argv[1] === "doctor") return ok(DOCTOR_OK);
      if (argv[1] === "demo") return ok("PASS: chain ok\n");
      return undefined;
    });
    const report = await runComputerSetup({
      runner,
      probe: unreachable,
      configPath,
      env: { SAVVY_BIN: bin, PATH: "" },
      platform: "linux",
    });
    const text = formatComputerSetup(report);
    expect(text).toContain("Dirgha Computer Use setup");
    expect(text).toContain("[pass] engine");
    expect(text).toContain("[warn] model");
    expect(text).toContain("hint: No local model runtime found");
    expect(text).toContain("[pass] enable");
    expect(text).toContain("[pass] smoke");
    expect(text).toContain("Setup complete.");
    expect(text).toContain("Next steps:");
    expect(text).toContain("dirgha computer status --json");
  });
});
