import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRobot } from "../robot.js";

/**
 * Contract tests for `dirgha robot replay`. The physics and dataset work lives
 * in `plugins/robotics-physical-ai/lerobot_replay.py` and is covered by
 * `plugins/robotics-physical-ai/tests/test_lerobot_replay.py`; these tests pin
 * the CLI side — flag handling, interpreter resolution, and the exit-code and
 * JSON contract — against a stub interpreter so they stay hermetic.
 */

const STUB_LINES = [
  "#!/bin/sh",
  'printf "%s\n" "$@" > "$STUB_ARGS"',
  'if [ "$1" = "-c" ]; then',
  "  exit 0",
  "fi",
  'cat "$STUB_PAYLOAD"',
  'exit "${STUB_EXIT:-0}"',
  "",
];

const BARE_LINES = [
  "#!/bin/sh",
  'if [ "$1" = "-c" ]; then',
  '  case "$2" in',
  "    *importlib*) exit 1 ;;",
  "  esac",
  "fi",
  "exit 0",
  "",
];

const script = (lines: string[]): string => lines.join("\n");

async function stubInterpreter(payload: unknown, exitCode: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-robot-replay-"));
  const stub = join(dir, "python-stub.sh");
  await writeFile(stub, script(STUB_LINES), "utf8");
  await chmod(stub, 0o755);
  const payloadPath = join(dir, "payload.json");
  await writeFile(payloadPath, typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
  const argsPath = join(dir, "args.txt");
  process.env.STUB_PAYLOAD = payloadPath;
  process.env.STUB_EXIT = String(exitCode);
  process.env.STUB_ARGS = argsPath;
  return stub;
}

function captureOutput(): { out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return { out: () => out.join(""), err: () => err.join("") };
}

const report = {
  ok: true,
  verb: "robot replay",
  dataset: "data/lerobot/example",
  episode: 0,
  frames: 140,
  fps: 50,
  trace: {
    algorithm: "blake3",
    recorded_hash: "a".repeat(64),
    stored_hash: "a".repeat(64),
    stored_source: "parquet_column:episode_trace_blake3",
    first_mismatch_frame: null,
  },
  replay: {
    engine: "mujoco",
    version: "4.2.0",
    model: "so101_6dof_arm",
    frames_replayed: 139,
    max_abs_state_error: 0,
    state_match: true,
    deterministic: true,
  },
  trace_match: true,
};

const cwd = process.cwd();

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.STUB_PAYLOAD;
  delete process.env.STUB_EXIT;
  delete process.env.STUB_ARGS;
  delete process.env.DIRGHA_ROBOT_REPLAY_SCRIPT;
  delete process.env.DIRGHA_ROBOT_PYTHON;
});

describe("dirgha robot replay", () => {
  it("prints help", () => {
    const output = captureOutput();
    expect(runRobot(["--help"], { cwd })).toBe(0);
    expect(output.out()).toContain("dirgha robot replay --dataset <path>");
  });

  it("requires a command", () => {
    const output = captureOutput();
    expect(runRobot([], { cwd })).toBe(2);
    expect(output.err()).toContain("missing command");
  });

  it("rejects an unknown command", () => {
    const output = captureOutput();
    expect(runRobot(["evaluate"], { cwd })).toBe(2);
    expect(output.err()).toContain('unknown command "evaluate"');
  });

  it("requires --dataset", () => {
    const output = captureOutput();
    expect(runRobot(["replay", "--json"], { cwd })).toBe(2);
    expect(output.err()).toContain("--dataset");
  });

  it("rejects a non-integer episode", () => {
    const output = captureOutput();
    expect(runRobot(["replay", "--dataset", "data/x", "--episode=first"], { cwd })).toBe(2);
    expect(output.err()).toContain("--episode must be a non-negative integer");
  });

  it("rejects unknown flags", () => {
    const output = captureOutput();
    expect(runRobot(["replay", "--dataset", "data/x", "--force"], { cwd })).toBe(2);
    expect(output.err()).toContain("unknown flag --force");
  });

  it("prints the JSON report and exits 0 when the trace matches", async () => {
    const python = await stubInterpreter(report, 0);
    const output = captureOutput();
    const code = runRobot(
      ["replay", "--dataset", "data/x", "--episode", "0", "--json", "--python", python],
      { cwd },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(output.out()) as typeof report;
    expect(parsed.trace_match).toBe(true);
    expect(parsed.trace.recorded_hash).toBe(parsed.trace.stored_hash);
    expect(parsed.replay.state_match).toBe(true);
  });

  it("renders a human summary without --json", async () => {
    const python = await stubInterpreter(report, 0);
    const output = captureOutput();
    expect(runRobot(["replay", "--dataset", "data/x", "--python", python], { cwd })).toBe(0);
    expect(output.out()).toContain("trace_match  true");
    expect(output.out()).toContain("so101_6dof_arm");
  });

  it("passes a trace mismatch through as exit 1", async () => {
    const python = await stubInterpreter(
      {
        ...report,
        trace_match: false,
        trace: { ...report.trace, stored_hash: "b".repeat(64), first_mismatch_frame: 12 },
      },
      1,
    );
    const output = captureOutput();
    const code = runRobot(["replay", "--dataset", "data/x", "--json", "--python", python], { cwd });
    expect(code).toBe(1);
    expect((JSON.parse(output.out()) as { trace_match: boolean }).trace_match).toBe(false);
  });

  it("passes an unavailable replay through as exit 4 with its named reason", async () => {
    const python = await stubInterpreter(
      { ok: false, reason: "mujoco_unavailable", detail: "pip install mujoco", trace_match: null },
      4,
    );
    const output = captureOutput();
    const code = runRobot(["replay", "--dataset", "data/x", "--json", "--python", python], { cwd });
    expect(code).toBe(4);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("mujoco_unavailable");
  });

  it("reports a missing replay module as sidecar_not_found", () => {
    process.env.DIRGHA_ROBOT_REPLAY_SCRIPT = join(tmpdir(), "no-such-replay-module.py");
    const output = captureOutput();
    const code = runRobot(["replay", "--dataset", "data/x", "--json"], { cwd });
    expect(code).toBe(4);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("sidecar_not_found");
  });

  it("honours an explicit --python and reports a missing binary as exit 4", () => {
    const output = captureOutput();
    const code = runRobot(
      ["replay", "--dataset", "data/x", "--json", "--python", join(tmpdir(), "no-such-python-binary")],
      { cwd },
    );
    expect(code).toBe(4);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("python_not_found");
  });

  it("reports an interpreter without the replay dependencies as exit 4", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-robot-python-"));
    const bare = join(dir, "bare-python.sh");
    await writeFile(bare, script(BARE_LINES), "utf8");
    await chmod(bare, 0o755);
    const output = captureOutput();
    const code = runRobot(["replay", "--dataset", "data/x", "--json", "--python", bare], { cwd });
    expect(code).toBe(4);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("python_dependencies_missing");
  });

  it("reports unparseable module output as a failure, not a crash", async () => {
    const python = await stubInterpreter("not json at all", 0);
    const output = captureOutput();
    const code = runRobot(["replay", "--dataset", "data/x", "--json", "--python", python], { cwd });
    expect(code).toBe(1);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("sidecar_error");
  });

  it("replays a named task and forwards the registry paths", async () => {
    const python = await stubInterpreter(
      { ...report, task: { id: "ribbon_cable_recovery", trace_matches_expected: true } },
      0,
    );
    const output = captureOutput();
    const code = runRobot(["replay", "--task", "ribbon_cable_recovery", "--json", "--python", python], { cwd });

    expect(code).toBe(0);
    expect(output.out()).toContain("trace_matches_expected");

    const args = (await readFile(process.env.STUB_ARGS as string, "utf8")).trim().split("\n");
    expect(args).toContain("--task");
    expect(args[args.indexOf("--task") + 1]).toBe("ribbon_cable_recovery");
    expect(args[args.indexOf("--tasks-dir") + 1]).toBe(join(cwd, "data", "robots", "tasks"));
    expect(args).toContain("--repo-root");
    expect(args).not.toContain("--dataset");
  });

  it("passes an explicit model bundle through to the sidecar", async () => {
    const python = await stubInterpreter(report, 0);
    captureOutput();
    const bundle = join(cwd, "data", "robots", "models", "so101_rig_v1");
    const code = runRobot(
      ["replay", "--task", "ribbon_cable_recovery", "--model-path", bundle, "--json", "--python", python],
      { cwd },
    );

    expect(code).toBe(0);
    const args = (await readFile(process.env.STUB_ARGS as string, "utf8")).trim().split("\n");
    expect(args[args.indexOf("--model-path") + 1]).toBe(bundle);
  });

  it("refuses --task together with --dataset", () => {
    const output = captureOutput();
    const code = runRobot(["replay", "--task", "ribbon_cable_recovery", "--dataset", "data/x"], { cwd });
    expect(code).toBe(2);
    expect(output.err()).toContain("mutually exclusive");
  });

  it("rejects a malformed task id before resolving an interpreter", () => {
    const output = captureOutput();
    const code = runRobot(["replay", "--task", "../escape"], { cwd });
    expect(code).toBe(2);
    expect(output.err()).toContain("--task");
  });

  it("refuses --mjcf-path together with --model-path", () => {
    const output = captureOutput();
    const code = runRobot(
      ["replay", "--dataset", "data/x", "--mjcf-path", "a.xml", "--model-path", "data/robots/models/so101_rig_v1"],
      { cwd },
    );
    expect(code).toBe(2);
    expect(output.err()).toContain("mutually exclusive");
  });
});
