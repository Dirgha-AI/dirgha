import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSubcommand } from "../index.js";
import { HOOK_EVENTS, hooksSubcommand } from "../hooks.js";

function captureStreams(): { out(): string; err(): string; restore(): void } {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  });
  return {
    out: () => outChunks.join(""),
    err: () => errChunks.join(""),
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const ENV_KEYS = ["HOME", "USERPROFILE"] as const;

let home: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;

function userConfigPath(): string {
  return join(home, ".dirgha", "config.json");
}

function projectConfigPath(): string {
  return join(cwd, ".dirgha", "config.json");
}

function writeUserConfig(hooks: unknown): void {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(userConfigPath(), JSON.stringify({ hooks }), "utf8");
}

function writeProjectConfig(hooks: unknown): void {
  mkdirSync(join(cwd, ".dirgha"), { recursive: true });
  writeFileSync(projectConfigPath(), JSON.stringify({ hooks }), "utf8");
}

/** Same root resolution config.ts uses for the trust store lookup. */
function projectRoot(): string {
  try {
    return readlinkSync(cwd);
  } catch {
    return cwd;
  }
}

function trustProject(): void {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(
    join(home, ".dirgha", "trusted-projects.json"),
    JSON.stringify([projectRoot()]),
    "utf8",
  );
}

/**
 * A marker script + its config command. The bridge spawns with
 * `shell: false` and a whitespace split, so the command must be a bare
 * `node <script>` (asserted space-free like the sibling tests' temp dirs).
 */
function markerFixture(): { marker: string; command: string } {
  const marker = join(cwd, "hook-ran.txt");
  const script = join(cwd, "hook-marker.mjs");
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran\\n'); console.log('marker-ok');\n`,
    "utf8",
  );
  const command = `node ${script}`;
  expect(script).not.toContain(" ");
  return { marker, command };
}

describe("dirgha hooks subcommand", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    home = mkdtempSync(join(tmpdir(), "dirgha-hooks-home-"));
    cwd = mkdtempSync(join(tmpdir(), "dirgha-hooks-cwd-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows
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
    expect(findSubcommand("hooks")?.name).toBe("hooks");
    expect(HOOK_EVENTS).toEqual([
      "before_turn",
      "after_turn",
      "before_tool_call",
      "after_tool_call",
    ]);
  });

  it("list shows configured events/commands and executes nothing", async () => {
    const { marker, command } = markerFixture();
    writeUserConfig({
      before_turn: [{ command }],
      after_tool_call: [{ command: "node audit.mjs", matcher: "^fs_" }],
    });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["list"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(cap.out()).toContain("before_turn");
    expect(cap.out()).toContain(command);
    expect(cap.out()).toContain("after_tool_call");
    expect(cap.out()).toContain("node audit.mjs");
    expect(cap.out()).toContain("matcher: ^fs_");
    expect(cap.out()).not.toContain("\x1b"); // ANSI off-TTY
    expect(existsSync(marker)).toBe(false);
  });

  it("list with no config prints empty guidance, exit 0", async () => {
    const cap = captureStreams();
    const code = await hooksSubcommand.run(["list"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(cap.out()).toContain("No hooks configured");
    expect(cap.out()).toContain("config.json");
    expect(cap.out()).toContain('"hooks"');
    for (const event of HOOK_EVENTS) expect(cap.out()).toContain(event);
  });

  it("list --json emits one object with hooks/events/trust flag", async () => {
    writeUserConfig({
      before_turn: [{ command: "node a.mjs" }],
      after_turn: [{ command: "node b.mjs", matcher: "x" }],
    });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["list", "--json"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    const parsed = JSON.parse(cap.out()) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      "events",
      "hooks",
      "projectHooksDisabledDueToTrust",
    ]);
    expect(parsed.events).toEqual([...HOOK_EVENTS]);
    expect(parsed.projectHooksDisabledDueToTrust).toBe(false);
    expect(parsed.hooks).toEqual({
      before_turn: [{ command: "node a.mjs" }],
      after_turn: [{ command: "node b.mjs", matcher: "x" }],
    });
  });

  it("test dry-run reports commands and executes nothing (marker absent)", async () => {
    const { marker, command } = markerFixture();
    writeUserConfig({ before_turn: [{ command }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["test", "before_turn"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(cap.out()).toContain(command);
    expect(cap.out()).toContain("--execute");
    expect(existsSync(marker)).toBe(false);
  });

  it("test dry-run --json reports dryRun/executed=false and runs nothing", async () => {
    const { marker, command } = markerFixture();
    writeUserConfig({ before_turn: [{ command }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["test", "before_turn", "--json"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    const parsed = JSON.parse(cap.out()) as Record<string, unknown>;
    expect(parsed.event).toBe("before_turn");
    expect(parsed.dryRun).toBe(true);
    expect(parsed.executed).toBe(false);
    expect(parsed.commands).toEqual([{ command }]);
    expect(parsed.results).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("test with no hooks for the event says so, exit 0", async () => {
    const cap = captureStreams();
    const code = await hooksSubcommand.run(["test", "after_turn"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(cap.out()).toContain("No hooks configured for after_turn");
  });

  it("test --execute runs the marker command and reports exit 0", async () => {
    const { marker, command } = markerFixture();
    writeUserConfig({ before_turn: [{ command }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["test", "before_turn", "--execute"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(cap.out()).toContain("exit 0");
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("ran\n");
  });

  it("test --execute --json reports per-command exit/stdout", async () => {
    const { marker, command } = markerFixture();
    writeUserConfig({ before_turn: [{ command }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(
      ["test", "before_turn", "--execute", "--json"],
      { cwd },
    );
    cap.restore();

    expect(code).toBe(0);
    const parsed = JSON.parse(cap.out()) as {
      executed: boolean;
      results: Array<{ command: string; exit: number; stdout: string }>;
    };
    expect(parsed.executed).toBe(true);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0].command).toBe(command);
    expect(parsed.results[0].exit).toBe(0);
    expect(parsed.results[0].stdout).toContain("marker-ok");
    expect(existsSync(marker)).toBe(true);
  });

  it("test --execute with a non-zero hook exits 1", async () => {
    writeUserConfig({ before_turn: [{ command: "node -e process.exit(3)" }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["test", "before_turn", "--execute"], { cwd });
    cap.restore();

    expect(code).toBe(1);
    expect(cap.out()).toContain("exit 3");
  });

  it("unknown event is a usage error, exit 2, executes nothing", async () => {
    const { marker, command } = markerFixture();
    writeUserConfig({ before_turn: [{ command }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["test", "bogus"], { cwd });
    cap.restore();

    expect(code).toBe(2);
    expect(cap.out()).toBe("");
    expect(cap.err()).toContain('unknown event "bogus"');
    expect(cap.err()).toContain("before_turn");
    expect(existsSync(marker)).toBe(false);
  });

  it("missing event and unknown subcommand are usage errors, exit 2", async () => {
    const cap = captureStreams();
    const missing = await hooksSubcommand.run(["test"], { cwd });
    const unknownSub = await hooksSubcommand.run(["bogus"], { cwd });
    cap.restore();

    expect(missing).toBe(2);
    expect(unknownSub).toBe(2);
    expect(cap.err()).toContain("missing <event>");
    expect(cap.err()).toContain('unknown subcommand "bogus"');
  });

  it("--help for hooks/list/test exits 0 and runs no marker command", async () => {
    const { marker, command } = markerFixture();
    writeUserConfig({ before_turn: [{ command }] });
    const before = readFileSync(userConfigPath(), "utf8");

    for (const argv of [["--help"], ["list", "--help"], ["test", "--help"], ["test", "-h"]]) {
      const cap = captureStreams();
      const code = await hooksSubcommand.run(argv, { cwd });
      cap.restore();
      expect(code).toBe(0);
      expect(cap.out()).toContain("dirgha hooks");
      expect(cap.err()).toBe("");
    }

    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(userConfigPath(), "utf8")).toBe(before);
  });

  it("untrusted project hooks are reported disabled and not listed", async () => {
    writeProjectConfig({ before_turn: [{ command: "node project-only.mjs" }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["list"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(cap.out()).toContain("No hooks configured");
    expect(cap.out()).toContain("disabled");
    expect(cap.out()).toContain("not trusted");
    expect(cap.out()).not.toContain("project-only.mjs");

    const capJson = captureStreams();
    const jsonCode = await hooksSubcommand.run(["list", "--json"], { cwd });
    capJson.restore();
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(capJson.out()) as Record<string, unknown>;
    expect(parsed.hooks).toEqual({});
    expect(parsed.projectHooksDisabledDueToTrust).toBe(true);
  });

  it("trusted project hooks are listed (project wins per event)", async () => {
    trustProject();
    writeUserConfig({
      before_turn: [{ command: "node user.mjs" }],
      after_turn: [{ command: "node user-after.mjs" }],
    });
    writeProjectConfig({ before_turn: [{ command: "node project.mjs" }] });

    const cap = captureStreams();
    const code = await hooksSubcommand.run(["list"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(cap.out()).toContain("node project.mjs");
    expect(cap.out()).toContain("node user-after.mjs");
    expect(cap.out()).not.toContain("node user.mjs");
    expect(cap.out()).not.toContain("disabled");
  });
});
