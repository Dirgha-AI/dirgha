/**
 * Tests for `dirgha savvy status|enable|disable`.
 *
 * The vitest hermetic-home setup points HOME/USERPROFILE at a temp dir, so
 * every ~/.dirgha/config.json write stays inside the sandbox. SAVVY_BIN is
 * pinned per test so detection is deterministic and nothing is executed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findSubcommand } from "../index.js";
import { savvySubcommand } from "../savvy.js";
import { SAVVY_INSTALL_HINT } from "../../../mcp/savvy-mcp.js";

const dirghaDir = join(homedir(), ".dirgha");
const cfgPath = join(dirghaDir, "config.json");

function capture() {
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
  return {
    text: () => out.join(""),
    errText: () => err.join(""),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

async function run(argv: string[]) {
  const cap = capture();
  let code: number;
  try {
    code = await savvySubcommand.run(argv, { cwd: process.cwd() });
  } finally {
    cap.restore();
  }
  return { code, out: cap.text(), err: cap.errText() };
}

function readConfig(): Record<string, any> {
  return JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, any>;
}

function makeSavvyBin(): string {
  const binDir = join(homedir(), "savvy-bin");
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, process.platform === "win32" ? "savvy.exe" : "savvy");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

let savedSavvyBin: string | undefined;
const missingBin = () => join(homedir(), "definitely-not-installed", "savvy");

beforeEach(() => {
  savedSavvyBin = process.env.SAVVY_BIN;
  process.env.SAVVY_BIN = missingBin();
  rmSync(cfgPath, { force: true });
  rmSync(join(homedir(), "savvy-bin"), { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedSavvyBin === undefined) delete process.env.SAVVY_BIN;
  else process.env.SAVVY_BIN = savedSavvyBin;
  rmSync(cfgPath, { force: true });
  rmSync(join(homedir(), "savvy-bin"), { recursive: true, force: true });
});

describe("dirgha savvy subcommand", () => {
  it("is registered in the lazy manifest", async () => {
    expect(savvySubcommand.name).toBe("savvy");
    expect((await findSubcommand("savvy"))?.name).toBe("savvy");
  });

  it("--help prints usage and exits 0 without touching config", async () => {
    const { code, out } = await run(["--help"]);
    expect(code).toBe(0);
    expect(out).toContain("dirgha savvy <status|enable|disable>");
    expect(out).toContain(SAVVY_INSTALL_HINT);
    expect(existsSync(cfgPath)).toBe(false);
  });

  it("unknown subcommand prints usage and exits 1", async () => {
    const { code, out } = await run(["bogus"]);
    expect(code).toBe(1);
    expect(out).toContain("dirgha savvy <status|enable|disable>");
  });

  it("defaults to disabled with no config entry and does not create config", async () => {
    const { code, out } = await run(["status"]);
    expect(code).toBe(0);
    expect(out).toContain("no (default off)");
    expect(out).toContain("installed: no");
    expect(out).toContain(cfgPath);
    expect(out).not.toContain("next step: Savvy is enabled");
    expect(existsSync(cfgPath)).toBe(false);
  });

  it("status --json prints machine-readable JSON", async () => {
    const { code, out } = await run(["status", "--json"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed).toEqual({
      enabled: false,
      installed: false,
      command: null,
      source: null,
      configPath: cfgPath,
      hint: null,
    });
  });

  it("enable persists savvy.enabled=true, preserves other keys, and notes missing binary", async () => {
    mkdirSync(dirghaDir, { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        model: "keep-me",
        telemetry: { enabled: false, endpoint: "https://example.test" },
        savvy: { note: "keep" },
        custom: [1, 2],
      }),
      "utf8",
    );

    const { code, out } = await run(["enable"]);
    expect(code).toBe(0);
    expect(out).toContain("Savvy enabled");
    expect(out).toContain("does not install it automatically");
    expect(out).toContain(SAVVY_INSTALL_HINT);

    const cfg = readConfig();
    expect(cfg.savvy.enabled).toBe(true);
    expect(cfg.savvy.note).toBe("keep");
    expect(cfg.model).toBe("keep-me");
    expect(cfg.telemetry).toEqual({ enabled: false, endpoint: "https://example.test" });
    expect(cfg.custom).toEqual([1, 2]);
  });

  it("enable reports the detected executable when SAVVY_BIN points at one", async () => {
    const bin = makeSavvyBin();
    process.env.SAVVY_BIN = bin;

    const enabled = await run(["enable"]);
    expect(enabled.code).toBe(0);
    expect(enabled.out).toContain(bin);
    expect(enabled.out).toContain("timeoutMs: 120000");
    expect(enabled.out).not.toContain("no Savvy executable was found");

    const status = await run(["status", "--json"]);
    const parsed = JSON.parse(status.out);
    expect(parsed.enabled).toBe(true);
    expect(parsed.installed).toBe(true);
    expect(parsed.command).toBe(bin);
    expect(parsed.source).toBe("env");
    expect(parsed.hint).toBeNull();
  });

  it("status reports the install hint when enabled but the binary is missing", async () => {
    expect((await run(["enable"])).code).toBe(0);

    const json = await run(["status", "--json"]);
    const parsed = JSON.parse(json.out);
    expect(parsed.enabled).toBe(true);
    expect(parsed.installed).toBe(false);
    expect(parsed.hint).toContain(SAVVY_INSTALL_HINT);

    const human = await run(["status"]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("next step:");
    expect(human.out).toContain(SAVVY_INSTALL_HINT);
  });

  it("disable is idempotent and preserves other config keys", async () => {
    mkdirSync(dirghaDir, { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ model: "keep-me" }), "utf8");

    expect((await run(["enable"])).code).toBe(0);
    const first = await run(["disable"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("Savvy disabled");
    expect(readConfig().savvy.enabled).toBe(false);

    const second = await run(["disable"]);
    expect(second.code).toBe(0);
    const cfg = readConfig();
    expect(cfg.savvy.enabled).toBe(false);
    expect(cfg.model).toBe("keep-me");

    const status = await run(["status", "--json"]);
    expect(JSON.parse(status.out).enabled).toBe(false);
  });

  it("tolerates malformed config on status and rewrites it cleanly on enable", async () => {
    mkdirSync(dirghaDir, { recursive: true });
    writeFileSync(cfgPath, "{ this is not json", "utf8");

    const status = await run(["status", "--json"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out).enabled).toBe(false);

    const enabled = await run(["enable"]);
    expect(enabled.code).toBe(0);
    expect(enabled.err).toContain("malformed");
    const cfg = readConfig();
    expect(cfg.savvy.enabled).toBe(true);
  });
});
