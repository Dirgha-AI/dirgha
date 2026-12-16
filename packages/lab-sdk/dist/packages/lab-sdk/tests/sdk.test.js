/** Offline SDK and CLI tests. All scratch files stay under this package. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initWorkcell, loadProtocol, loadWorkcell, runCli, runOptimizationCampaign, runShadowRequest, runSimulatedDriverConformance, runSupervisedRequest, validateDriverConformanceReport, certifyDriverReport, createDriverRegistry, createProtocolPackSubmission, loadProtocolPack, reviewProtocolPack, verifyDriverRegistry, verifyEvidenceFile, } from "../src/index.js";
import { protocolTemplate, supervisedRequestTemplate, workcellTemplate } from "../src/templates.js";
const testsDir = fileURLToPath(new URL(".", import.meta.url));
let scratch;
beforeEach(async () => {
    scratch = await mkdtemp(join(testsDir, ".tmp-"));
});
afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
});
async function json(name, value) {
    const path = join(scratch, name);
    await writeFile(path, JSON.stringify(value), "utf8");
    return path;
}
async function cli(args) {
    const lines = [];
    const errors = [];
    const output = { log: (line) => lines.push(line), error: (line) => errors.push(line) };
    const code = await runCli(args, output);
    const raw = [...lines, ...errors].join("\n");
    return {
        code,
        raw,
        stdout: lines.length === 0 ? undefined : JSON.parse(lines.at(-1)),
        stderr: errors.length === 0 ? undefined : JSON.parse(errors.at(-1)),
    };
}
function campaignRequest(overrides = {}) {
    return {
        campaign_id: "quadratic-test",
        objective: {
            metric: "squared_error",
            direction: "minimize",
            bounds: { x: { min: -2, max: 2 }, y: { min: -2, max: 2 } },
            max_experiments: 9,
        },
        policy: "grid",
        seed: 7,
        ...overrides,
    };
}
describe("init and loaders", () => {
    it("writes all four valid starter templates", async () => {
        const result = await initWorkcell(scratch);
        expect(result.ok).toBe(true);
        expect((await readdir(scratch)).sort()).toEqual(["protocol.json", "shadow-request.json", "supervised-request.json", "workcell.json"]);
        expect((await loadWorkcell(join(scratch, "workcell.json"))).provenance).toBe("simulated");
        expect((await loadProtocol(join(scratch, "protocol.json"))).steps).toHaveLength(2);
        const shadow = JSON.parse(await readFile(join(scratch, "shadow-request.json"), "utf8"));
        const supervised = JSON.parse(await readFile(join(scratch, "supervised-request.json"), "utf8"));
        expect(shadow.workcell.instruments).toHaveLength(2);
        expect(supervised.samples[0].sample_id).toBe("sample-1");
        expect(supervised.approval_ref).toBeTruthy();
    });
    it("refuses to overwrite an existing initialization", async () => {
        await initWorkcell(scratch);
        await expect(initWorkcell(scratch)).rejects.toMatchObject({ code: "INIT_FAILED" });
    });
    it("rejects an empty init directory", async () => {
        await expect(initWorkcell("")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });
    it("reports missing workcell and protocol files", async () => {
        await expect(loadWorkcell(join(scratch, "missing.json"))).rejects.toMatchObject({ code: "FILE_READ_FAILED" });
        await expect(loadProtocol(join(scratch, "missing.json"))).rejects.toMatchObject({ code: "FILE_READ_FAILED" });
    });
    it("reports malformed JSON in both loaders", async () => {
        const path = join(scratch, "bad.json");
        await writeFile(path, "{bad", "utf8");
        await expect(loadWorkcell(path)).rejects.toMatchObject({ code: "INVALID_JSON" });
        await expect(loadProtocol(path)).rejects.toMatchObject({ code: "INVALID_JSON" });
    });
    it("rejects contract-invalid workcell and protocol objects", async () => {
        await expect(loadWorkcell(await json("workcell.json", { schema: "wrong" }))).rejects.toMatchObject({ code: "INVALID_INPUT" });
        await expect(loadProtocol(await json("protocol.json", { schema: "wrong" }))).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });
});
describe("high-level execution", () => {
    it("runs a shadow request and returns verifiable evidence", async () => {
        const result = await runShadowRequest({ campaign_id: "shadow-api", workcell: workcellTemplate(), protocol: protocolTemplate() });
        expect(result.ok).toBe(true);
        expect(result.simulation?.simulated).toBe(true);
        expect(result.compiled?.actions).toHaveLength(2);
        expect(result.verification).toMatchObject({ ok: true, trust: "unsigned-dev" });
        expect(result.reservation_ids).toHaveLength(2);
    });
    it("returns a failed shadow report for an unknown action", async () => {
        const protocol = protocolTemplate();
        const result = await runShadowRequest({
            campaign_id: "shadow-bad",
            workcell: workcellTemplate(),
            protocol: { ...protocol, steps: [{ ...protocol.steps[0], action: "unknown" }] },
        });
        expect(result.ok).toBe(false);
        expect(result.errors.join(" ")).toContain("UNKNOWN_ACTION");
    });
    it("runs a supervised request through offline drivers", async () => {
        const request = { ...supervisedRequestTemplate(), campaign_id: "supervised-api" };
        const result = await runSupervisedRequest(request);
        expect(result.ok).toBe(true);
        expect(result.observations).toHaveLength(3);
        expect(result.assay?.qc.passed).toBe(true);
        expect(result.verification?.ok).toBe(true);
    });
    it("refuses supervised execution without approval", async () => {
        const request = { ...supervisedRequestTemplate(), approval_ref: "" };
        const result = await runSupervisedRequest(request);
        expect(result.ok).toBe(false);
        expect(result.errors.join(" ")).toContain("approval_ref");
    });
    it("refuses real workcells in the offline supervised runner", async () => {
        const request = supervisedRequestTemplate();
        const workcell = { ...workcellTemplate(), provenance: "real" };
        await expect(runSupervisedRequest({ ...request, workcell })).rejects.toMatchObject({ code: "OFFLINE_ONLY" });
    });
    it("rejects malformed supervised sample inventory", async () => {
        const request = supervisedRequestTemplate();
        await expect(runSupervisedRequest({ ...request, samples: [{ ...request.samples[0], quantity: -1 }] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });
    it("runs deterministic quadratic campaigns", async () => {
        const first = await runOptimizationCampaign(campaignRequest());
        const second = await runOptimizationCampaign(campaignRequest());
        expect(first.ok).toBe(true);
        expect(first.report.experiments).toHaveLength(9);
        expect(first.report.best_value).toBe(0);
        expect(first.reproducibility).toEqual(second.reproducibility);
        expect(first.report).toEqual(second.report);
        expect(first.verification.ok).toBe(true);
    });
    it("supports maximizing the negative quadratic", async () => {
        const result = await runOptimizationCampaign(campaignRequest({
            objective: { ...campaignRequest().objective, direction: "maximize" },
        }));
        expect(result.ok).toBe(true);
        expect(result.report.best_value).toBe(0);
        expect(result.report.experiments.every((entry) => entry.value <= 0)).toBe(true);
    });
    it("rejects an empty campaign id", async () => {
        await expect(runOptimizationCampaign(campaignRequest({ campaign_id: "" }))).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });
});
describe("CLI", () => {
    it("prints JSON help and exits zero", async () => {
        const result = await cli(["--help"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true });
        expect(result.raw).not.toContain("commands:\n");
    });
    it("returns nonzero JSON for a missing or unknown command", async () => {
        expect((await cli([])).code).toBe(2);
        const unknown = await cli(["explode"]);
        expect(unknown.code).toBe(2);
        expect(unknown.stderr).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
    });
    it("returns nonzero JSON for wrong argument counts", async () => {
        const result = await cli(["compile", "only-one.json"]);
        expect(result.code).toBe(2);
        expect(result.stderr).toMatchObject({ ok: false, error: { code: "USAGE" } });
    });
    it("initializes through the CLI", async () => {
        const result = await cli(["init", scratch]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, directory: scratch });
        expect((await readdir(scratch)).length).toBe(4);
    });
    it("checks a workcell alone and with a protocol", async () => {
        await initWorkcell(scratch);
        const workcell = join(scratch, "workcell.json");
        const protocol = join(scratch, "protocol.json");
        expect((await cli(["check", workcell])).code).toBe(0);
        const checked = await cli(["check", workcell, protocol]);
        expect(checked.code).toBe(0);
        expect(checked.stdout).toMatchObject({ ok: true, compilation: { ok: true } });
    });
    it("fails check for invalid capabilities", async () => {
        const workcell = workcellTemplate();
        const bad = { ...workcell, instruments: [{ ...workcell.instruments[0], health: "unknown" }] };
        const result = await cli(["check", await json("workcell.json", bad)]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    });
    it("compiles through the CLI", async () => {
        const workcell = await json("workcell.json", workcellTemplate());
        const protocol = await json("protocol.json", protocolTemplate());
        const result = await cli(["compile", workcell, protocol]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, protocol: { source: { protocol_id: "thermostability-v1" } } });
    });
    it("returns nonzero for compile-time domain errors", async () => {
        const protocol = protocolTemplate();
        const workcell = await json("workcell.json", workcellTemplate());
        const result = await cli(["compile", workcell, await json("protocol.json", { ...protocol, steps: [{ ...protocol.steps[0], action: "bad" }] })]);
        expect(result.code).toBe(1);
        expect(result.stdout).toMatchObject({ ok: false });
    });
    it("simulates through the CLI", async () => {
        const workcell = await json("workcell.json", workcellTemplate());
        const protocol = await json("protocol.json", protocolTemplate());
        const result = await cli(["simulate", workcell, protocol]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, simulated: true, state: { status: "succeeded" } });
    });
    it("runs shadow through the CLI", async () => {
        const result = await cli(["shadow", await json("shadow.json", { campaign_id: "cli-shadow", workcell: workcellTemplate(), protocol: protocolTemplate() })]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, campaign_id: "cli-shadow", verification: { ok: true } });
    });
    it("returns nonzero for a failed shadow CLI request", async () => {
        const result = await cli(["shadow", await json("shadow.json", { campaign_id: "", workcell: workcellTemplate(), protocol: protocolTemplate() })]);
        expect(result.code).toBe(1);
        expect(result.stdout).toMatchObject({ ok: false });
    });
    it("runs a passing assay through the CLI", async () => {
        const request = {
            campaign_id: "cli-assay",
            protocol_sha256: "a".repeat(64),
            samples: [{ sample_id: "s1", tm_c: 50, replicates: [50, 50] }],
            controls: [],
            provenance: "simulated",
        };
        const result = await cli(["assay", await json("assay.json", request)]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ qc: { passed: true } });
    });
    it("returns nonzero for failed assay QC", async () => {
        const request = {
            campaign_id: "cli-assay",
            protocol_sha256: "a".repeat(64),
            samples: [{ sample_id: "s1", tm_c: 50, replicates: [40, 60] }],
            controls: [],
            provenance: "simulated",
        };
        const result = await cli(["assay", await json("assay.json", request)]);
        expect(result.code).toBe(1);
        expect(result.stdout).toMatchObject({ qc: { passed: false } });
    });
    it("runs campaign through the CLI", async () => {
        const result = await cli(["campaign", await json("campaign.json", campaignRequest({ campaign_id: "cli-campaign" }))]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, report: { best_value: 0, policy: "grid" }, verification: { ok: true } });
    });
    it("returns nonzero JSON for malformed campaign input", async () => {
        const result = await cli(["campaign", await json("campaign.json", { campaign_id: "bad" })]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatchObject({ ok: false });
    });
    it("verifies generated unsigned evidence through the CLI", async () => {
        const shadow = await runShadowRequest({ campaign_id: "verify-shadow", workcell: workcellTemplate(), protocol: protocolTemplate() });
        const result = await cli(["verify", await json("evidence.json", shadow.evidence)]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, trust: "unsigned-dev" });
    });
    it("returns nonzero for tampered evidence", async () => {
        const shadow = await runShadowRequest({ campaign_id: "tamper-shadow", workcell: workcellTemplate(), protocol: protocolTemplate() });
        const evidence = structuredClone(shadow.evidence);
        evidence.events[0].payload.tampered = true;
        const result = await cli(["verify", await json("evidence.json", evidence)]);
        expect(result.code).toBe(1);
        expect(result.stdout).toMatchObject({ ok: false });
    });
    it("returns nonzero JSON for missing CLI files", async () => {
        const result = await cli(["verify", join(scratch, "missing.json")]);
        expect(result.code).toBe(2);
        expect(result.stderr).toMatchObject({ ok: false, error: { code: "FILE_READ_FAILED" } });
    });
    it("returns nonzero JSON for malformed request JSON", async () => {
        const path = join(scratch, "malformed.json");
        await writeFile(path, "[", "utf8");
        const result = await cli(["shadow", path]);
        expect(result.code).toBe(2);
        expect(result.stderr).toMatchObject({ ok: false, error: { code: "INVALID_JSON" } });
    });
    it("rejects extra arguments", async () => {
        const result = await cli(["verify", "one.json", "two.json"]);
        expect(result.code).toBe(2);
        expect(result.stderr).toMatchObject({ ok: false, error: { code: "USAGE" } });
    });
});
describe("driver conformance API and CLI", () => {
    it("runs and validates a simulated driver conformance report", async () => {
        const report = await runSimulatedDriverConformance("simulated-liquid-handler");
        expect(report.passed).toBe(true);
        expect(validateDriverConformanceReport(report)).toEqual([]);
    });
    it("runs conformance through the CLI", async () => {
        const result = await cli(["conformance", "simulated-plate-reader"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ schema: "dirgha.lab.driver-conformance/1", passed: true });
    });
    it("rejects unknown conformance drivers", async () => {
        const result = await cli(["conformance", "real-hardware"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    });
});
describe("protocol pack and driver certification", () => {
    const manifestPath = fileURLToPath(new URL("../../../examples/lab-protocol-pack/protocol-pack.json", import.meta.url));
    it("loads and reviews the reference protocol pack", async () => {
        const manifest = await loadProtocolPack(manifestPath);
        const review = await reviewProtocolPack(manifest);
        expect(review.passed).toBe(true);
        const submission = await createProtocolPackSubmission(manifest);
        expect(submission.status).toBe("ready-for-review");
    });
    it("reviews and bundles a protocol pack through the CLI", async () => {
        const review = await cli(["pack", "review", manifestPath]);
        expect(review.code).toBe(0);
        expect(review.stdout).toMatchObject({ passed: true });
        const bundle = await cli(["pack", "bundle", manifestPath]);
        expect(bundle.code).toBe(0);
        expect(bundle.stdout).toMatchObject({ status: "ready-for-review" });
    });
    it("certifies a conformance report and verifies its registry", async () => {
        const report = await runSimulatedDriverConformance("simulated-liquid-handler");
        const certification = await certifyDriverReport(report);
        const registry = await createDriverRegistry([certification]);
        const result = await verifyDriverRegistry(registry);
        expect(result.passed).toBe(true);
    });
    it("runs certification and registry verification through the CLI", async () => {
        const report = await runSimulatedDriverConformance("simulated-plate-reader");
        const certified = await cli(["certify", await json("conformance.json", report)]);
        expect(certified.code).toBe(0);
        const certification = certified.stdout;
        const registry = await createDriverRegistry([certification]);
        const verified = await cli(["registry", "verify", await json("registry.json", registry)]);
        expect(verified.code).toBe(0);
        expect(verified.stdout).toMatchObject({ passed: true });
    });
    it("rejects malformed pack CLI input", async () => {
        const result = await cli(["pack", "review", await json("bad-pack.json", {})]);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatchObject({ ok: false });
    });
});
describe("evidence verification API", () => {
    it("loads and verifies a bundle file", async () => {
        const campaign = await runOptimizationCampaign(campaignRequest());
        const path = await json("campaign-evidence.json", campaign.evidence);
        await expect(verifyEvidenceFile(path)).resolves.toMatchObject({ ok: true, trust: "unsigned-dev" });
    });
    it("can reject unsigned evidence by policy", async () => {
        const campaign = await runOptimizationCampaign(campaignRequest());
        const path = await json("campaign-evidence.json", campaign.evidence);
        const result = await verifyEvidenceFile(path, { allowUnsigned: false });
        expect(result.ok).toBe(false);
        expect(result.errors.join(" ")).toContain("allowUnsigned");
    });
    it("reports malformed evidence files", async () => {
        await expect(verifyEvidenceFile(await json("bad-evidence.json", {}))).resolves.toMatchObject({ ok: false });
    });
});
