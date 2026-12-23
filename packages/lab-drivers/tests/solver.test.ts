/** External solver adapter tests: contract, fail-closed paths and process seam. */

import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ExternalSolverDriver,
  NGSPICE_INSTRUMENT_ID,
  NGSPICE_VERSION_PATTERN,
  SOLVER_CASE_CAPABILITY,
  createNgspiceSolver,
  formatSolverParameter,
  probeExternalSolver,
  probeNgspice,
  type SolverProcessRequest,
  type SolverProcessResult,
  type SolverRunner,
} from "../src/index.js";

const testsDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const EXAMPLE_CASE = join(repoRoot, "examples", "lab-solver-sweep", "case");
const EXAMPLE_STUB = join(repoRoot, "examples", "lab-solver-sweep", "fake-ngspice.mjs");

const NETLIST = [
  "* divider template",
  "V1 in 0 DC {{vin}}",
  "R1 in out {{r1_ohms}}",
  "R2 out 0 {{r2_ohms}}",
  ".dc V1 {{vin}} {{vin}} 1",
  ".control",
  "run",
  "wrdata divider.csv v(out)",
  ".endc",
  ".end",
  "",
].join("\n");

const realNgspice = await probeNgspice();

let counter = 0;
const created: string[] = [];

async function scratchDir(): Promise<string> {
  counter += 1;
  const dir = await mkdtemp(join(testsDir, `.tmp-solver-${String(counter)}-`));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function templateDir(netlist = NETLIST): Promise<string> {
  const dir = await scratchDir();
  await writeFile(join(dir, "divider.cir"), netlist, "utf8");
  return dir;
}

interface FakeRunnerOptions {
  readonly csv?: string;
  readonly log?: string;
  readonly probe_status?: number;
  readonly status?: number | null;
  readonly timedOut?: boolean;
  readonly error?: { readonly code?: string; readonly message: string };
  readonly probeBanner?: string;
  readonly writeOutput?: boolean;
}

function fakeRunner(options: FakeRunnerOptions = {}): { runner: SolverRunner; calls: SolverProcessRequest[] } {
  const calls: SolverProcessRequest[] = [];
  const runner: SolverRunner = async (request): Promise<SolverProcessResult> => {
    calls.push(request);
    if (request.args.includes("--version")) {
      if (options.error !== undefined) return { status: null, stdout: "", stderr: "", timed_out: false, error: options.error };
      return {
        status: options.probe_status ?? 0,
        stdout: options.probeBanner ?? "** ngspice-42 : Circuit level simulation program\n",
        stderr: "",
        timed_out: false,
      };
    }
    if (options.error !== undefined) {
      return { status: null, stdout: "", stderr: "", timed_out: false, error: options.error };
    }
    if (options.timedOut === true) return { status: null, stdout: "", stderr: "", timed_out: true };
    if (options.writeOutput !== false) {
      await writeFile(join(request.cwd, "divider.csv"), options.csv ?? "1.000000000 0.767441860\n", "utf8");
    }
    if (options.log !== undefined) await writeFile(join(request.cwd, "solver.log"), options.log, "utf8");
    return { status: options.status === undefined ? 0 : options.status, stdout: "done", stderr: "", timed_out: false };
  };
  return { runner, calls };
}

/** Minimal real spawn runner so a missing binary is proven by the OS. */
const spawnRunner: SolverRunner = (request) =>
  new Promise<SolverProcessResult>((resolve) => {
    const child = spawn(request.command, [...request.args], { cwd: request.cwd, stdio: "ignore" });
    child.on("error", (error: NodeJS.ErrnoException) =>
      resolve({
        status: null,
        stdout: "",
        stderr: "",
        timed_out: false,
        error: { message: error.message, ...(error.code === undefined ? {} : { code: error.code }) },
      }),
    );
    child.on("close", (code) => resolve({ status: code, stdout: "", stderr: "", timed_out: false }));
  });

function solver(template: string, runner: SolverRunner, overrides: Partial<ConstructorParameters<typeof ExternalSolverDriver>[0]> = {}): ExternalSolverDriver {
  return new ExternalSolverDriver({
    solver_id: "ngspice",
    kind: "spice-simulator",
    command: "ngspice",
    template_dir: template,
    entry_file: "divider.cir",
    outputs: [{ file: "divider.csv", metric: "v_out" }],
    probe_version_pattern: NGSPICE_VERSION_PATTERN,
    runner,
    ...overrides,
  });
}

describe("solver parameter formatting", () => {
  it("renders finite numbers deterministically and rejects non-finite values", () => {
    expect(formatSolverParameter(1000)).toBe("1000");
    expect(formatSolverParameter(1e-6)).toBe("0.000001");
    expect(formatSolverParameter(-0)).toBe("0");
    expect(() => formatSolverParameter(Number.POSITIVE_INFINITY)).toThrow(/finite/);
    expect(() => formatSolverParameter(Number.NaN)).toThrow(/finite/);
  });
});

describe("ExternalSolverDriver", () => {
  it("materializes the case template and parses the declared output metric", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const { runner, calls } = fakeRunner({ csv: "1.000000000 0.767441860\n" });
    const adapter = solver(template, runner, { outputs: [{ file: "divider.csv", metric: "v_out", aggregate: "last" }] });

    const result = await adapter.run({
      case_id: "run-001",
      work_dir: join(workRoot, "case"),
      parameters: { vin: 1, r1_ohms: 2200, r2_ohms: 3300 },
    });

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.metrics).toEqual({ v_out: 0.76744186 });
    expect(result.outputs[0]?.points).toBe(1);
    expect(result.inputs.map((input) => input.file)).toEqual(["divider.cir"]);
    const rendered = await readFile(join(workRoot, "case", "divider.cir"), "utf8");
    expect(rendered).toContain("R1 in out 2200");
    expect(rendered).toContain("R2 out 0 3300");
    expect(rendered).not.toContain("{{");
    const runCalls = calls.filter((call) => !call.args.includes("--version"));
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]?.cwd).toBe(join(workRoot, "case"));
    expect(runCalls[0]?.args).toEqual(["divider.cir"]);
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("fails closed with SOLVER_NOT_INSTALLED when the binary is missing, without a metric", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const { runner } = fakeRunner({ error: { code: "ENOENT", message: "spawn ngspice ENOENT" } });
    const adapter = solver(template, runner);

    const result = await adapter.run({ case_id: "run-001", work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: 1, r2_ohms: 1 } });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("SOLVER_NOT_INSTALLED");
    expect(result.metrics).toEqual({});
    expect(result.outputs).toEqual([]);
    await expect(readFile(join(workRoot, "case", "divider.csv"), "utf8")).rejects.toThrow();
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("reports a real missing binary honestly through the process seam", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const adapter = solver(template, spawnRunner, { command: "dirgha-solver-absent-9f3c" });
    const result = await adapter.run({ case_id: "run-001", work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: 1, r2_ohms: 1 } });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("SOLVER_NOT_INSTALLED");
    expect(result.metrics).toEqual({});

    const probe = await probeExternalSolver({ command: "dirgha-solver-does-not-exist-9f3c" });
    expect(probe.available).toBe(false);
    expect(probe.error).toMatch(/not installed/);
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("kills a timed-out run with SOLVER_TIMEOUT and reports no metric", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const { runner } = fakeRunner({ timedOut: true });
    const adapter = solver(template, runner);
    const result = await adapter.run({ case_id: "run-001", work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: 1, r2_ohms: 1 }, timeout_ms: 5 });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("SOLVER_TIMEOUT");
    expect(result.metrics).toEqual({});
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("fails on a non-zero exit and keeps the solver log tail for diagnosis", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const { runner } = fakeRunner({ status: 3, log: "Error: singular matrix at node out\n" });
    const adapter = solver(template, runner);
    const result = await adapter.run({ case_id: "run-001", work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: 1, r2_ohms: 1 } });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("SOLVER_FAILED");
    expect(result.exit_status).toBe(3);
    expect(result.log_tail).toContain("singular matrix");
    expect(result.metrics).toEqual({});
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("fails closed when the declared output file is absent", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const { runner } = fakeRunner({ writeOutput: false });
    const adapter = solver(template, runner);
    const result = await adapter.run({ case_id: "run-001", work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: 1, r2_ohms: 1 } });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("SOLVER_OUTPUT_MISSING");
    expect(result.metrics).toEqual({});
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("rejects an undeclared template token instead of running a half-filled case", async () => {
    const template = await templateDir(NETLIST.replace("{{r2_ohms}}", "{{r3_ohms}}"));
    const workRoot = await scratchDir();
    const { runner, calls } = fakeRunner();
    const adapter = solver(template, runner);
    const result = await adapter.run({ case_id: "run-001", work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: 1, r2_ohms: 1 } });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("CASE_TEMPLATE_INVALID");
    expect(result.error?.message).toContain("r3_ohms");
    expect(calls.filter((call) => !call.args.includes("--version"))).toHaveLength(0);
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("refuses non-finite parameters and a non-empty case directory", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const { runner } = fakeRunner();
    const adapter = solver(template, runner);
    const nonFinite = await adapter.run({ case_id: "run-001", work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: Number.NaN, r2_ohms: 1 } });
    expect(nonFinite.error?.code).toBe("INVALID_CASE_PARAMETERS");

    const caseDir = join(workRoot, "case-2");
    await mkdir(caseDir, { recursive: true });
    await writeFile(join(caseDir, "stale.csv"), "1 2\n", "utf8");
    const dirty = await adapter.run({ case_id: "run-002", work_dir: caseDir, parameters: { vin: 1, r1_ohms: 1, r2_ohms: 1 } });
    expect(dirty.error?.code).toBe("CASE_DIR_NOT_EMPTY");
    expect(dirty.metrics).toEqual({});
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });

  it("advertises a simulate-only solve_case capability and honest health", async () => {
    const template = await templateDir();
    const { runner } = fakeRunner();
    const adapter = solver(template, runner);
    const capabilities = adapter.capabilities();
    expect(capabilities.kind).toBe("spice-simulator");
    expect(capabilities.provenance).toBe("simulated");
    expect(capabilities.actions.map((action) => action.name)).toEqual([SOLVER_CASE_CAPABILITY]);
    expect(capabilities.actions[0]?.effect).toBe("simulate");

    const health = await adapter.health();
    expect(health.state).toBe("healthy");
    expect((await adapter.identify()).firmware).toBe("42");
    const status = await adapter.status();
    expect(status.state).toBe("connected");
    expect(status.capability_health).toBe("healthy");
    await adapter.disconnect();
    expect((await adapter.status()).state).toBe("disconnected");

    const missing = solver(template, fakeRunner({ error: { code: "ENOENT", message: "spawn ngspice ENOENT" } }).runner);
    expect((await missing.status()).state).toBe("unavailable");
    expect((await missing.health()).state).toBe("unavailable");
    expect(missing.capabilities().health).toBe("unavailable");
    await rm(template, { recursive: true, force: true });
  });

  it("executes through the LabDriver seam and maps artifacts", async () => {
    const template = await templateDir();
    const workRoot = await scratchDir();
    const { runner } = fakeRunner();
    const adapter = solver(template, runner);
    const result = await adapter.execute({
      id: "run-001",
      capability: SOLVER_CASE_CAPABILITY,
      instrument_id: NGSPICE_INSTRUMENT_ID,
      parameters: { work_dir: join(workRoot, "case"), parameters: { vin: 1, r1_ohms: 1000, r2_ohms: 1000 } },
      effect: "simulate",
      risk: "low",
      reversible: true,
      preconditions: [],
    });
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    await rm(template, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  });
});

describe("ngspice adapter", () => {
  it("runs the example case through the stub binary with a real child process", async () => {
    const workRoot = await scratchDir();
    const adapter = createNgspiceSolver({
      template_dir: EXAMPLE_CASE,
      entry_file: "divider.cir",
      command: process.execPath,
      base_args: [EXAMPLE_STUB],
      probe_args: [EXAMPLE_STUB, "--version"],
      outputs: [{ file: "divider.csv", metric: "v_out", aggregate: "last" }],
    });
    const result = await adapter.run({
      case_id: "stub-run-001",
      work_dir: join(workRoot, "case"),
      parameters: { vin: 1, r1_ohms: 1000, r2_ohms: 3000 },
    });
    expect(result.error).toBeNull();
    expect(result.ok).toBe(true);
    expect(result.metrics.v_out).toBeCloseTo(0.75, 6);
    expect(result.outputs[0]?.file).toBe("divider.csv");
    // The stub's own banner is reported verbatim; it never borrows ngspice's version.
    expect(result.solver_version).toContain("fake-ngspice");
    expect((await readFile(join(workRoot, "case", "ngspice.log"), "utf8")).length).toBeGreaterThan(0);
    await rm(workRoot, { recursive: true, force: true });
  });

  it.skipIf(!realNgspice.available)("runs the example case with a real ngspice binary when installed", async () => {
    const workRoot = await scratchDir();
    const adapter = createNgspiceSolver({
      template_dir: EXAMPLE_CASE,
      entry_file: "divider.cir",
      outputs: [{ file: "divider.csv", metric: "v_out", aggregate: "last" }],
      timeout_ms: 30_000,
    });
    const result = await adapter.run({
      case_id: "ngspice-run-001",
      work_dir: join(workRoot, "case"),
      parameters: { vin: 1, r1_ohms: 1000, r2_ohms: 3000 },
    });
    expect(result.ok).toBe(true);
    expect(result.metrics.v_out).toBeCloseTo(0.75, 3);
    await rm(workRoot, { recursive: true, force: true });
  });
});
