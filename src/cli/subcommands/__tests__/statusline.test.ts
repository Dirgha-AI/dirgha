import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSubcommand } from "../index.js";
import { statuslineSubcommand } from "../statusline.js";

function captureStdout(): { text(): string; restore(): void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

const ENV_KEYS = ["HOME", "USERPROFILE", "DIRGHA_MODEL", "DIRGHA_PROFILE"] as const;

let home: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;

function configPath(): string {
  return join(home, ".dirgha", "config.json");
}

/** Hermetic ~/.dirgha: config, 2 saved sessions, and an audit log whose
 *  only "today" turn-end costs 10k in + 10k out tokens of
 *  claude-sonnet-4-6 ($3/M in, $15/M out) = $0.18. */
function fixture(): void {
  mkdirSync(join(home, ".dirgha", "sessions"), { recursive: true });
  mkdirSync(join(home, ".dirgha", "audit"), { recursive: true });
  writeFileSync(
    configPath(),
    JSON.stringify({ model: "anthropic/claude-sonnet-4-6", profile: "team" }),
    "utf8",
  );
  writeFileSync(join(home, ".dirgha", "sessions", "a.jsonl"), "{}\n", "utf8");
  writeFileSync(join(home, ".dirgha", "sessions", "b.jsonl"), "{}\n", "utf8");
  writeFileSync(join(home, ".dirgha", "sessions", "notes.txt"), "ignored\n", "utf8");

  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    JSON.stringify({ ts: `${today}T01:00:00.000Z`, kind: "turn-end", model: "claude-sonnet-4-6", usage: { inputTokens: 10_000, outputTokens: 10_000, cachedTokens: 0 } }),
    JSON.stringify({ ts: "2000-01-01T01:00:00.000Z", kind: "turn-end", model: "claude-sonnet-4-6", usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    JSON.stringify({ ts: `${today}T02:00:00.000Z`, kind: "other", model: "claude-sonnet-4-6", usage: { inputTokens: 1_000_000 } }),
    "not json",
  ];
  writeFileSync(join(home, ".dirgha", "audit", "events.jsonl"), `${lines.join("\n")}\n`, "utf8");
}

describe("dirgha statusline subcommand", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    home = mkdtempSync(join(tmpdir(), "dirgha-statusline-home-"));
    cwd = mkdtempSync(join(tmpdir(), "dirgha-statusline-cwd-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows
    delete process.env.DIRGHA_MODEL;
    delete process.env.DIRGHA_PROFILE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("is registered", () => {
    expect(findSubcommand("statusline")?.name).toBe("statusline");
  });

  it("--help/-h exit 0 with usage and no config mutation", async () => {
    fixture();
    const before = readFileSync(configPath(), "utf8");

    const out = captureStdout();
    const code = await statuslineSubcommand.run(["--help"], { cwd });
    out.restore();
    expect(code).toBe(0);
    expect(out.text()).toContain("dirgha statusline");
    expect(out.text()).toContain("--json");

    const outShort = captureStdout();
    const codeShort = await statuslineSubcommand.run(["-h"], { cwd });
    outShort.restore();
    expect(codeShort).toBe(0);
    expect(outShort.text()).toContain("dirgha statusline");

    expect(readFileSync(configPath(), "utf8")).toBe(before);
    expect(existsSync(join(cwd, ".dirgha"))).toBe(false);
  });

  it("--json emits {model, profile, todayCostUsd, sessions} with numeric cost/sessions", async () => {
    fixture();
    const out = captureStdout();
    const code = await statuslineSubcommand.run(["--json"], { cwd });
    out.restore();

    expect(code).toBe(0);
    const parsed = JSON.parse(out.text()) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["model", "profile", "sessions", "todayCostUsd"]);
    expect(parsed.model).toBe("anthropic/claude-sonnet-4-6");
    expect(parsed.profile).toBe("team");
    expect(typeof parsed.todayCostUsd).toBe("number");
    expect(parsed.todayCostUsd as number).toBeCloseTo(0.18, 10);
    expect(parsed.sessions).toBe(2);
  });

  it("default output is one 'dirgha · …' line with the short model name", async () => {
    fixture();
    const out = captureStdout();
    const code = await statuslineSubcommand.run([], { cwd });
    out.restore();

    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("dirgha ·");
    expect(text.trim().split("\n")).toHaveLength(1);
    expect(text.trim()).toBe("dirgha · claude-sonnet-4-6 · team · today $0.1800 · 2 sessions");
  });
});
