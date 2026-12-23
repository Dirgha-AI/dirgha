/** Sweep orchestrator tests: spec validation, budgets, evidence and determinism. */
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyCampaignBundle } from "../../lab-evidence/src/index.js";
import { SWEEP_SPEC_SCHEMA, expandSweepGrid, renderSweepSvg, runCli, runSweep, validateSweepSpec, } from "../src/index.js";
const testsDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const EXAMPLE_SPEC = join(repoRoot, "examples", "lab-solver-sweep", "sweep.json");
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
const keys = generateKeyPairSync("ed25519");
const PRIVATE_KEY = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_KEY = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const SEAL = { scheme: "ed25519-v1", key: PRIVATE_KEY, keyId: "sweep-test-key" };
let counter = 0;
const created = [];
async function scratchDir() {
    counter += 1;
    const dir = await mkdtemp(join(testsDir, `.tmp-sweep-${String(counter)}-`));
    created.push(dir);
    return dir;
}
afterEach(async () => {
    await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
/** Scratch root with the case template inside `case/` and outputs beside it. */
async function fixture() {
    const root = await scratchDir();
    const template = join(root, "case");
    await mkdir(template, { recursive: true });
    await writeFile(join(template, "divider.cir"), NETLIST, "utf8");
    return template;
}
function outDirFor(template, name = "out") {
    return join(dirname(template), name);
}
async function cleanup(template) {
    await rm(dirname(template), { recursive: true, force: true });
}
/** Deterministic divider solver: v_out = vin * r2 / (r1 + r2). */
function dividerRunner(overrides = {}) {
    const calls = [];
    const runner = async (request) => {
        calls.push(request);
        if (request.args.includes("--version")) {
            return { status: 0, stdout: "** ngspice-42 : stub banner\n", stderr: "", timed_out: false };
        }
        if (overrides.failOn?.(request) === true) {
            return { status: 1, stdout: "", stderr: "solver refused", timed_out: false };
        }
        const netlist = await readFile(join(request.cwd, "divider.cir"), "utf8");
        const read = (name) => {
            const line = new RegExp(`^${name}\\s+.*$`, "m").exec(netlist)?.[0];
            if (line === undefined)
                throw new Error(`netlist is missing ${name}`);
            const tokens = line.trim().split(/\s+/);
            const dc = tokens.findIndex((token) => token.toUpperCase() === "DC");
            const value = Number(dc === -1 ? tokens[3] : tokens[dc + 1]);
            if (!Number.isFinite(value))
                throw new Error(`netlist has no numeric value for ${name}: ${line}`);
            return value;
        };
        const vin = read("V1");
        const vout = (vin * read("R2")) / (read("R1") + read("R2"));
        await writeFile(join(request.cwd, "divider.csv"), `${vin.toPrecision(9)} ${vout.toPrecision(9)}\n`, "utf8");
        await writeFile(join(request.cwd, "ngspice.log"), "stub run complete\n", "utf8");
        return { status: 0, stdout: "done", stderr: "", timed_out: false };
    };
    return { runner, calls };
}
function specFor(template, overrides = {}) {
    return {
        schema: SWEEP_SPEC_SCHEMA,
        sweep_id: "divider-sweep",
        solver: {
            kind: "ngspice",
            command: "ngspice",
            case_template: template,
            entry_file: "divider.cir",
            outputs: [{ file: "divider.csv", metric: "v_out", aggregate: "last" }],
        },
        grid: { r1_ohms: [1000, 2200], r2_ohms: [1000, 3000], vin: [1] },
        objective: { metric: "v_out", direction: "maximize" },
        budget: { max_runs: 4, concurrency: 2 },
        ...overrides,
    };
}
function capture() {
    const lines = [];
    const errors = [];
    return { output: { log: (line) => lines.push(line), error: (line) => errors.push(line) }, lines, errors };
}
describe("sweep spec validation", () => {
    it("accepts the shipped example spec", async () => {
        const raw = JSON.parse(await readFile(EXAMPLE_SPEC, "utf8"));
        expect(validateSweepSpec(raw)).toEqual([]);
    });
    it("reports every structural problem instead of guessing", () => {
        const errors = validateSweepSpec({
            schema: "wrong",
            sweep_id: "../escape",
            solver: { kind: "magic", case_template: "", entry_file: "/abs.cir", outputs: [] },
            grid: { "bad name": [], r1_ohms: [1, 1] },
            objective: { metric: "", direction: "up" },
            budget: { max_runs: 0, concurrency: 99 },
        });
        expect(errors).toEqual(expect.arrayContaining([
            expect.stringContaining("schema must be"),
            expect.stringContaining("sweep_id"),
            expect.stringContaining("solver.kind"),
            expect.stringContaining("solver.case_template"),
            expect.stringContaining("solver.entry_file"),
            expect.stringContaining("solver.outputs"),
            expect.stringContaining("grid.bad name"),
            expect.stringContaining("grid.r1_ohms must not repeat"),
            expect.stringContaining("objective.metric"),
            expect.stringContaining("objective.direction"),
            expect.stringContaining("budget.max_runs"),
            expect.stringContaining("budget.concurrency"),
        ]));
    });
    it("refuses an objective metric that is not declared as an output", async () => {
        const template = await fixture();
        const { runner } = dividerRunner();
        await expect(runSweep(specFor(template, { objective: { metric: "gain", direction: "maximize" } }), {
            seal: SEAL,
            runner,
            base_dir: template,
            output_dir: outDirFor(template),
        })).rejects.toThrow(/not one of the declared metrics/);
        await cleanup(template);
    });
    it("compiles the grid deterministically in sorted parameter order", () => {
        const points = expandSweepGrid(specFor("/tmp/example"));
        expect(points.map((point) => point.run_id)).toEqual([
            "divider-sweep-001",
            "divider-sweep-002",
            "divider-sweep-003",
            "divider-sweep-004",
        ]);
        expect(points.map((point) => point.parameters)).toEqual([
            { r1_ohms: 1000, r2_ohms: 1000, vin: 1 },
            { r1_ohms: 1000, r2_ohms: 3000, vin: 1 },
            { r1_ohms: 2200, r2_ohms: 1000, vin: 1 },
            { r1_ohms: 2200, r2_ohms: 3000, vin: 1 },
        ]);
    });
});
describe("runSweep", () => {
    it("runs the grid, writes verified evidence, a summary and an SVG plot", async () => {
        const template = await fixture();
        const out = outDirFor(template);
        const { runner, calls } = dividerRunner();
        const outcome = await runSweep(specFor(template), { seal: SEAL, runner, base_dir: template, output_dir: out });
        expect(outcome.errors).toEqual([]);
        expect(outcome.ok).toBe(true);
        expect(outcome.summary.runs.map((run) => run.status)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
        expect(outcome.summary.runs[0]?.metrics.v_out).toBeCloseTo(0.5, 9);
        expect(outcome.summary.runs[1]?.metrics.v_out).toBeCloseTo(0.75, 9);
        expect(outcome.summary.best?.run_id).toBe("divider-sweep-002");
        expect(outcome.summary.best?.parameters).toEqual({ r1_ohms: 1000, r2_ohms: 3000, vin: 1 });
        expect(outcome.summary.best?.value ?? 0).toBeCloseTo(0.75, 9);
        expect(outcome.summary.budget).toMatchObject({ planned_runs: 4, executed_runs: 4, failed_runs: 0, skipped_runs: 0, stopped_reason: "completed" });
        expect(outcome.summary.solver).toMatchObject({ kind: "ngspice", id: "ngspice", command: "ngspice", provenance: "simulated" });
        // One probe plus one run per grid point.
        expect(calls.filter((call) => call.args.includes("--version"))).toHaveLength(1);
        expect(calls.filter((call) => !call.args.includes("--version"))).toHaveLength(4);
        const summary = JSON.parse(await readFile(join(out, "summary.json"), "utf8"));
        expect(summary.schema).toBe("dirgha.lab.sweep-summary/1");
        expect(summary.runs.every((run) => run.evidence_verified)).toBe(true);
        const svg = await readFile(join(out, "sweep.svg"), "utf8");
        expect(svg.startsWith("<?xml")).toBe(true);
        expect(svg).toContain("<svg");
        expect(svg).toContain("v_out");
        for (const run of summary.runs) {
            const bundle = JSON.parse(await readFile(join(out, run.evidence_file ?? ""), "utf8"));
            expect(bundle.manifest.campaign_id).toBe("divider-sweep");
            expect(bundle.manifest.provenance).toBe("simulated");
            expect(verifyCampaignBundle(bundle, { publicKey: PUBLIC_KEY })).toEqual({ ok: true, trust: "ed25519-v1", errors: [] });
            expect(bundle.receipt.scheme).toBe("ed25519-v1");
            expect(bundle.artifacts.length).toBeGreaterThanOrEqual(2);
            const tampered = structuredClone(bundle);
            tampered.events.at(-1).payload.metrics = { v_out: 999 };
            expect(verifyCampaignBundle(tampered, { publicKey: PUBLIC_KEY }).ok).toBe(false);
        }
        await cleanup(template);
    });
    it("is deterministic for a deterministic solver: same summary values and identical SVG bytes", async () => {
        const template = await fixture();
        const fixedClock = () => new Date("2026-12-23T00:00:00.000Z");
        const first = await runSweep(specFor(template, { budget: { max_runs: 4, concurrency: 1 } }), {
            seal: SEAL,
            runner: dividerRunner().runner,
            base_dir: template,
            output_dir: outDirFor(template, "out-a"),
            clock: fixedClock,
        });
        const second = await runSweep(specFor(template, { budget: { max_runs: 4, concurrency: 3 } }), {
            seal: SEAL,
            runner: dividerRunner().runner,
            base_dir: template,
            output_dir: outDirFor(template, "out-b"),
            clock: fixedClock,
        });
        const strip = (summary) => ({
            runs: summary.runs.map(({ run_id, status, parameters, metrics, value, evidence_verified, error }) => ({
                run_id,
                status,
                parameters,
                metrics,
                value,
                evidence_verified,
                error,
            })),
            best: summary.best,
            budget: {
                max_runs: summary.budget.max_runs,
                planned_runs: summary.budget.planned_runs,
                executed_runs: summary.budget.executed_runs,
                failed_runs: summary.budget.failed_runs,
                skipped_runs: summary.budget.skipped_runs,
                stopped_reason: summary.budget.stopped_reason,
            },
        });
        expect(strip(second.summary)).toEqual(strip(first.summary));
        expect(await readFile(join(outDirFor(template, "out-b"), "sweep.svg"), "utf8")).toBe(await readFile(join(outDirFor(template, "out-a"), "sweep.svg"), "utf8"));
        await cleanup(template);
    });
    it("refuses to write sweep output inside the case template", async () => {
        const template = await fixture();
        const { runner } = dividerRunner();
        await expect(runSweep(specFor(template), { seal: SEAL, runner, base_dir: template, output_dir: join(template, "out") })).rejects.toThrow(/inside the case template/);
        await cleanup(template);
    });
    it("refuses a grid larger than max_runs before any solver process starts", async () => {
        const template = await fixture();
        const out = outDirFor(template);
        const { runner, calls } = dividerRunner();
        await expect(runSweep(specFor(template, { budget: { max_runs: 3 } }), { seal: SEAL, runner, base_dir: template, output_dir: out })).rejects.toThrow(/budget.max_runs is 3/);
        expect(calls).toHaveLength(0);
        await expect(readdir(out)).rejects.toThrow();
        await cleanup(template);
    });
    it("fails closed when the solver binary is missing and reports no metric", async () => {
        const template = await fixture();
        const out = outDirFor(template);
        const outcome = await runSweep(specFor(template, { solver: { ...specFor(template).solver, command: "dirgha-solver-absent-9f3c" } }), { seal: SEAL, base_dir: template, output_dir: out });
        expect(outcome.ok).toBe(false);
        expect(outcome.summary.runs.every((run) => run.status === "failed")).toBe(true);
        expect(outcome.summary.runs.every((run) => run.error?.code === "SOLVER_NOT_INSTALLED")).toBe(true);
        expect(outcome.summary.runs.every((run) => Object.keys(run.metrics).length === 0)).toBe(true);
        expect(outcome.summary.best).toBeNull();
        expect(outcome.summary.solver.version).toBeNull();
        const svg = await readFile(join(out, "sweep.svg"), "utf8");
        expect(svg).toContain("<svg");
        await cleanup(template);
    });
    it("stops starting runs once the wall-clock budget is spent and marks the rest skipped", async () => {
        const template = await fixture();
        const out = outDirFor(template);
        let tick = 0;
        const base = Date.UTC(2026, 11, 23, 0, 0, 0);
        const nowMs = () => base + tick++ * 300;
        const outcome = await runSweep(specFor(template, { grid: { r1_ohms: [1000, 2200, 4700, 6800], r2_ohms: [1000], vin: [1] }, budget: { max_runs: 4, max_wall_clock_s: 1, concurrency: 1 } }), { seal: SEAL, runner: dividerRunner().runner, base_dir: template, output_dir: out, now_ms: nowMs, clock: () => new Date(base) });
        expect(outcome.summary.budget.stopped_reason).toBe("budget_wallclock");
        expect(outcome.summary.budget.executed_runs).toBe(3);
        expect(outcome.summary.budget.skipped_runs).toBe(1);
        expect(outcome.summary.runs.at(-1)?.status).toBe("skipped");
        expect(outcome.summary.runs.at(-1)?.error?.code).toBe("SWEEP_WALL_CLOCK_EXHAUSTED");
        expect(outcome.ok).toBe(false);
        await cleanup(template);
    });
    it("reports failing runs with their solver error and a null value", async () => {
        const template = await fixture();
        const out = outDirFor(template);
        const { runner } = dividerRunner({ failOn: (request) => request.cwd.includes("divider-sweep-002") });
        const outcome = await runSweep(specFor(template), { seal: SEAL, runner, base_dir: template, output_dir: out });
        expect(outcome.ok).toBe(false);
        const failed = outcome.summary.runs.find((run) => run.run_id === "divider-sweep-002");
        expect(failed.status).toBe("failed");
        expect(failed.value).toBeNull();
        expect(failed.error?.code).toBe("SOLVER_FAILED");
        expect(failed.evidence_verified).toBe(true);
        const bundle = JSON.parse(await readFile(join(out, failed.evidence_file ?? ""), "utf8"));
        expect(bundle.events.some((event) => event.type === "sweep_run_failed")).toBe(true);
        expect(verifyCampaignBundle(bundle, { publicKey: PUBLIC_KEY }).ok).toBe(true);
        expect(outcome.summary.best?.run_id).toBe("divider-sweep-004");
        await cleanup(template);
    });
});
describe("dirgha lab sweep CLI", () => {
    it("runs the shipped example sweep spec end to end through the stub binary", async () => {
        const out = await scratchDir();
        const keyPath = join(out, "key.pem");
        await writeFile(keyPath, PRIVATE_KEY, "utf8");
        const { output, lines, errors } = capture();
        const code = await runCli(["sweep", "--spec", EXAMPLE_SPEC, "--out", join(out, "run"), "--private-key", keyPath], output);
        expect(errors).toEqual([]);
        const firstRun = JSON.parse(await readFile(join(out, "run", "runs", "divider-sweep-001", "evidence.json"), "utf8"));
        expect(firstRun.manifest.campaign_id).toBe("divider-sweep");
        expect(verifyCampaignBundle(firstRun, { publicKey: PUBLIC_KEY }).ok).toBe(true);
        expect(code).toBe(0);
        const payload = JSON.parse(lines.join("\n"));
        expect(payload.ok).toBe(true);
        expect(payload.budget.planned_runs).toBe(6);
        expect(payload.solver.command).toBe("node");
        expect(payload.verification.ok).toBe(true);
        const summary = JSON.parse(await readFile(payload.summary, "utf8"));
        expect(summary.runs.every((run) => run.status === "succeeded")).toBe(true);
        expect(summary.best?.value).toBeCloseTo(3300 / 4300, 6);
        const svg = await readFile(payload.plot, "utf8");
        expect(svg).toContain("<svg");
        await rm(out, { recursive: true, force: true });
    }, 60_000);
    it("requires a signing key or an explicit unsigned opt-in", async () => {
        const { output, errors } = capture();
        const code = await runCli(["sweep", "--spec", EXAMPLE_SPEC], output);
        expect(code).toBe(2);
        expect(errors.join("\n")).toContain("--allow-unsigned");
    });
    it("signs with --private-key and labels unsigned development evidence honestly", async () => {
        const out = await scratchDir();
        const keyPath = join(out, "key.pem");
        await writeFile(keyPath, PRIVATE_KEY, "utf8");
        const signed = capture();
        const signedCode = await runCli(["sweep", "--spec", EXAMPLE_SPEC, "--out", join(out, "signed"), "--private-key", keyPath, "--key-id", "cli-key"], signed.output);
        expect(signed.errors).toEqual([]);
        expect(signedCode).toBe(0);
        const unsigned = capture();
        const unsignedCode = await runCli(["sweep", "--spec", EXAMPLE_SPEC, "--out", join(out, "unsigned"), "--allow-unsigned"], unsigned.output);
        expect(unsigned.errors).toEqual([]);
        expect(unsignedCode).toBe(0);
        const summary = JSON.parse(await readFile(join(out, "signed", "summary.json"), "utf8"));
        const bundle = JSON.parse(await readFile(join(out, "signed", summary.runs[0].evidence_file), "utf8"));
        expect(bundle.receipt.scheme).toBe("ed25519-v1");
        expect(bundle.receipt.key_id).toBe("cli-key");
        const unsignedSummary = JSON.parse(await readFile(join(out, "unsigned", "summary.json"), "utf8"));
        const unsignedBundle = JSON.parse(await readFile(join(out, "unsigned", unsignedSummary.runs[0].evidence_file), "utf8"));
        expect(unsignedBundle.receipt.scheme).toBe("unsigned-dev");
        await rm(out, { recursive: true, force: true });
    }, 90_000);
});
describe("renderSweepSvg", () => {
    it("renders a grouped scatter from the summary alone", () => {
        const summary = {
            schema: "dirgha.lab.sweep-summary/1",
            sweep_id: "svg-unit",
            objective: { metric: "v_out", direction: "maximize" },
            solver: { kind: "ngspice", id: "ngspice", command: "ngspice", version: null, provenance: "simulated" },
            budget: { max_runs: 2, max_wall_clock_s: null, concurrency: 1, planned_runs: 2, executed_runs: 2, failed_runs: 0, skipped_runs: 0, stopped_reason: "completed" },
            best: { run_id: "svg-unit-002", value: 0.7, parameters: { r1_ohms: 2000 } },
            runs: [
                { run_id: "svg-unit-001", status: "succeeded", parameters: { r1_ohms: 1000 }, metrics: { v_out: 0.3 }, value: 0.3, duration_ms: 1, evidence_file: null, evidence_sha256: null, evidence_verified: true, error: null },
                { run_id: "svg-unit-002", status: "succeeded", parameters: { r1_ohms: 2000 }, metrics: { v_out: 0.7 }, value: 0.7, duration_ms: 1, evidence_file: null, evidence_sha256: null, evidence_verified: true, error: null },
            ],
            artifacts: { plot: "sweep.svg" },
            created_at: "2026-12-23T00:00:00.000Z",
        };
        const svg = renderSweepSvg(summary);
        expect(svg).toContain("r1_ohms");
        expect(svg.match(/<circle/g)).toHaveLength(2);
        expect(renderSweepSvg(summary)).toBe(svg);
    });
});
