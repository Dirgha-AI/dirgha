/** Offline SDK and CLI tests. All scratch files stay under this package. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initWorkcell, loadProtocol, loadWorkcell, runCli, runOptimizationCampaign, runShadowRequest, runSimulatedDriverConformance, runSupervisedRequest, runVerifierCli, validateDriverConformanceReport, certifyDriverReport, createDriverRegistry, createFleetRegistry, createFleetUpdateState, loadFleetUpdateState, saveFleetUpdateState, sealFleetRelease, exportAuditLog, createProtocolPackSubmission, loadProtocolPack, reviewProtocolPack, scheduleAssays, validateAssaySchedulePlan, verifyDriverRegistry, verifyEvidenceFile, } from "../src/index.js";
import { protocolTemplate, supervisedRequestTemplate, workcellTemplate } from "../src/templates.js";
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJz7YxUaUx1Ii6222Q1wZydruuf2HRT6szqY9eZQUK1A
-----END PRIVATE KEY-----
`;
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAAfTpXg0XAsCv4esHYITaxXvTRMHjOFTippcdcOPfDyM=
-----END PUBLIC KEY-----
`;
const SEAL = { scheme: "ed25519-v1", key: PRIVATE_KEY, keyId: "sdk-test-key" };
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
        seal: SEAL,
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
        const result = await runShadowRequest({ campaign_id: "shadow-api", workcell: workcellTemplate(), protocol: protocolTemplate(), seal: SEAL });
        expect(result.ok).toBe(true);
        expect(result.simulation?.simulated).toBe(true);
        expect(result.compiled?.actions).toHaveLength(2);
        expect(result.verification).toMatchObject({ ok: true, trust: "ed25519-v1" });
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
        const result = await cli(["shadow", await json("shadow.json", { campaign_id: "cli-shadow", workcell: workcellTemplate(), protocol: protocolTemplate(), seal: SEAL })]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, campaign_id: "cli-shadow", verification: { ok: true, trust: "ed25519-v1" } });
    });
    it("rejects unsigned shadow evidence unless explicitly opted in", async () => {
        const result = await cli(["shadow", await json("shadow.json", { campaign_id: "cli-unsigned", workcell: workcellTemplate(), protocol: protocolTemplate() })]);
        expect(result.code).toBe(1);
        expect(result.stdout).toMatchObject({ ok: false, errors: [expect.stringContaining("Ed25519 sealing requires")] });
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
    it("rejects unsigned evidence by default and accepts it only with --allow-unsigned", async () => {
        const shadow = await runShadowRequest({
            campaign_id: "verify-shadow",
            workcell: workcellTemplate(),
            protocol: protocolTemplate(),
            seal: { scheme: "unsigned-dev" },
        });
        const path = await json("evidence.json", shadow.evidence);
        const rejected = await cli(["verify", path]);
        expect(rejected.code).toBe(1);
        expect(rejected.stdout).toMatchObject({ ok: false, trust: null });
        expect(rejected.stdout.errors.join(" ")).toContain("allowUnsigned");
        const accepted = await cli(["verify", path, "--allow-unsigned"]);
        expect(accepted.code).toBe(0);
        expect(accepted.stdout).toMatchObject({ ok: true, trust: "unsigned-dev" });
    });
    it("verifies Ed25519 evidence through the CLI with a public key or trust store", async () => {
        const shadow = await runShadowRequest({ campaign_id: "verify-signed", workcell: workcellTemplate(), protocol: protocolTemplate(), seal: SEAL });
        const path = await json("evidence.json", shadow.evidence);
        expect((await cli(["verify", path])).code).toBe(1);
        const publicKeyPath = join(scratch, "public.pem");
        await writeFile(publicKeyPath, PUBLIC_KEY, "utf8");
        const verified = await cli(["verify", path, "--public-key", publicKeyPath]);
        expect(verified.code).toBe(0);
        expect(verified.stdout).toMatchObject({ ok: true, trust: "ed25519-v1" });
        const trustStorePath = await json("trust-store.json", {
            schema: "dirgha.lab.trust-store/1",
            keys: [{ key_id: "sdk-test-key", public_key: PUBLIC_KEY, status: "active" }],
        });
        const stored = await cli(["verify", path, "--trust-store", trustStorePath, "--key-id", "sdk-test-key"]);
        expect(stored.code).toBe(0);
        expect(stored.stdout).toMatchObject({ ok: true, trust: "ed25519-v1" });
    });
    it("returns nonzero for tampered evidence", async () => {
        const shadow = await runShadowRequest({ campaign_id: "tamper-shadow", workcell: workcellTemplate(), protocol: protocolTemplate(), seal: { scheme: "unsigned-dev" } });
        const evidence = structuredClone(shadow.evidence);
        evidence.events[0].payload.tampered = true;
        const result = await cli(["verify", await json("evidence.json", evidence), "--allow-unsigned"]);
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
describe("fleet operations and protocol library", () => {
    const base = "2026-01-01T00:00:00.000Z";
    const member = {
        member_id: "member-1",
        workcell_id: "cell-1",
        site: "lab-a",
        software_version: "1.0.0",
        drivers: [{ instrument_id: "inst-1", kind: "simulated-plate-reader" }],
        registered_at: base,
    };
    const release = (version) => ({
        schema: "dirgha.lab.fleet-release/1",
        release_id: `release-${version}`,
        version,
        created_at: base,
        members: [{ member_id: "member-1", workcell_id: "cell-1", from_version: "1.0.0", to_version: version }],
        artifact_sha256: "c".repeat(64),
    });
    it("aggregates fleet health through the CLI", async () => {
        const registry = await createFleetRegistry([member], { updated_at: base });
        const result = await cli([
            "fleet", "health",
            await json("fleet-registry.json", registry),
            await json("fleet-health.json", { "inst-1": { state: "healthy", checked_at: base, message: "ready" } }),
        ]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ passed: true, summary: { members: 1, healthy: 1 } });
    });
    it("fails fleet health when an instrument is unavailable", async () => {
        const registry = await createFleetRegistry([member], { updated_at: base });
        const result = await cli([
            "fleet", "health",
            await json("fleet-registry.json", registry),
            await json("fleet-health.json", { "inst-1": { state: "unavailable", checked_at: base, message: "offline" } }),
        ]);
        expect(result.code).toBe(1);
        expect(result.stdout).toMatchObject({ passed: false });
    });
    it("sweeps calibration through the CLI", async () => {
        const registry = await createFleetRegistry([member], { updated_at: base });
        const result = await cli([
            "fleet", "calibration",
            await json("fleet-registry.json", registry),
            await json("fleet-calibration.json", {
                "inst-1": { instrument_id: "inst-1", status: "valid", calibrated_at: base, valid_until: "2099-01-01T00:00:00.000Z" },
            }),
            "30",
        ]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ valid: 1, expired: 0, expiring: 0, missing: 0 });
    });
    it("seals and verifies an Ed25519 fleet release through the CLI with environment keys", async () => {
        const previousPrivate = process.env.DIRGHA_FLEET_PRIVATE_KEY;
        const previousPublic = process.env.DIRGHA_FLEET_PUBLIC_KEY;
        process.env.DIRGHA_FLEET_PRIVATE_KEY = PRIVATE_KEY;
        process.env.DIRGHA_FLEET_PUBLIC_KEY = PUBLIC_KEY;
        try {
            const sealed = await cli(["fleet", "seal", await json("release.json", release("1.0.1")), "--key-id", "fleet-cli-key"]);
            expect(sealed.code).toBe(0);
            expect(sealed.stdout).toMatchObject({ scheme: "ed25519-v1", key_id: "fleet-cli-key" });
            const verified = await cli(["fleet", "verify", await json("sealed.json", sealed.stdout)]);
            expect(verified.code).toBe(0);
            expect(verified.stdout).toMatchObject({ ok: true });
            const chars = sealed.stdout.signature.split("");
            chars[10] = chars[10] === "A" ? "B" : "A";
            const tampered = { ...sealed.stdout, signature: chars.join("") };
            const rejected = await cli(["fleet", "verify", await json("tampered.json", tampered)]);
            expect(rejected.code).toBe(1);
            expect(rejected.stdout).toMatchObject({ ok: false });
        }
        finally {
            if (previousPrivate === undefined)
                delete process.env.DIRGHA_FLEET_PRIVATE_KEY;
            else
                process.env.DIRGHA_FLEET_PRIVATE_KEY = previousPrivate;
            if (previousPublic === undefined)
                delete process.env.DIRGHA_FLEET_PUBLIC_KEY;
            else
                process.env.DIRGHA_FLEET_PUBLIC_KEY = previousPublic;
        }
    });
    it("gates legacy HMAC fleet sealing and verification behind explicit opt-in", async () => {
        const previousPrivate = process.env.DIRGHA_FLEET_PRIVATE_KEY;
        const previousPublic = process.env.DIRGHA_FLEET_PUBLIC_KEY;
        delete process.env.DIRGHA_FLEET_PRIVATE_KEY;
        delete process.env.DIRGHA_FLEET_PUBLIC_KEY;
        try {
            const refused = await cli(["fleet", "seal", await json("release.json", release("1.0.1")), "--hmac-key", "legacy-key"]);
            expect(refused.code).toBe(2);
            const legacy = await cli(["fleet", "seal", await json("release.json", release("1.0.1")), "--allow-legacy-hmac", "--hmac-key", "legacy-key"]);
            expect(legacy.code).toBe(0);
            expect(legacy.stdout).toMatchObject({ scheme: "hmac-sha256-dev" });
            const legacyPath = await json("legacy.json", legacy.stdout);
            expect((await cli(["fleet", "verify", legacyPath, "--hmac-key", "legacy-key"])).code).toBe(1);
            const verified = await cli(["fleet", "verify", legacyPath, "--allow-legacy-hmac", "--hmac-key", "legacy-key"]);
            expect(verified.code).toBe(0);
            expect(verified.stdout).toMatchObject({ ok: true });
        }
        finally {
            if (previousPrivate !== undefined)
                process.env.DIRGHA_FLEET_PRIVATE_KEY = previousPrivate;
            if (previousPublic !== undefined)
                process.env.DIRGHA_FLEET_PUBLIC_KEY = previousPublic;
        }
    });
    it("refuses to seal without a private key", async () => {
        const previousPrivate = process.env.DIRGHA_FLEET_PRIVATE_KEY;
        const previousPrivateFile = process.env.DIRGHA_FLEET_PRIVATE_KEY_FILE;
        delete process.env.DIRGHA_FLEET_PRIVATE_KEY;
        delete process.env.DIRGHA_FLEET_PRIVATE_KEY_FILE;
        try {
            const result = await cli(["fleet", "seal", await json("release.json", release("1.0.1"))]);
            expect(result.code).toBe(2);
            expect(result.stderr).toMatchObject({ ok: false, error: { code: "USAGE" } });
        }
        finally {
            if (previousPrivate !== undefined)
                process.env.DIRGHA_FLEET_PRIVATE_KEY = previousPrivate;
            if (previousPrivateFile !== undefined)
                process.env.DIRGHA_FLEET_PRIVATE_KEY_FILE = previousPrivateFile;
        }
    });
    it("applies a sealed release to a local state file and restores a backup", async () => {
        const previousPrivate = process.env.DIRGHA_FLEET_PRIVATE_KEY;
        const previousPublic = process.env.DIRGHA_FLEET_PUBLIC_KEY;
        process.env.DIRGHA_FLEET_PRIVATE_KEY = PRIVATE_KEY;
        process.env.DIRGHA_FLEET_PUBLIC_KEY = PUBLIC_KEY;
        try {
            const statePath = join(scratch, "state.json");
            const backupPath = join(scratch, "state.backup.json");
            const initial = createFleetUpdateState([{
                    member_id: "member-1",
                    workcell_id: "cell-1",
                    version: "1.0.0",
                    release_id: "release-1.0.0",
                    applied_at: base,
                }], { updated_at: base });
            saveFleetUpdateState(statePath, initial);
            saveFleetUpdateState(backupPath, initial);
            const sealed = await cli(["fleet", "seal", await json("release.json", release("1.0.1"))]);
            const applied = await cli(["fleet", "apply", await json("sealed.json", sealed.stdout), statePath]);
            expect(applied.code).toBe(0);
            expect(applied.stdout).toMatchObject({ ok: true, action: "apply" });
            expect(loadFleetUpdateState(statePath).members[0]?.version).toBe("1.0.1");
            const restored = await cli(["fleet", "restore", backupPath, statePath]);
            expect(restored.code).toBe(0);
            expect(loadFleetUpdateState(statePath).members[0]?.version).toBe("1.0.0");
        }
        finally {
            if (previousPrivate === undefined)
                delete process.env.DIRGHA_FLEET_PRIVATE_KEY;
            else
                process.env.DIRGHA_FLEET_PRIVATE_KEY = previousPrivate;
            if (previousPublic === undefined)
                delete process.env.DIRGHA_FLEET_PUBLIC_KEY;
            else
                process.env.DIRGHA_FLEET_PUBLIC_KEY = previousPublic;
        }
    });
    it("plans a rollback through the CLI", async () => {
        const result = await cli([
            "fleet", "rollback",
            await json("current.json", release("1.0.1")),
            await json("previous.json", release("1.0.0")),
        ]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ schema: "dirgha.lab.fleet-rollback/1" });
    });
    it("lists and shows protocols through the CLI", async () => {
        const all = await cli(["protocols", "list"]);
        expect(all.code).toBe(0);
        expect(all.stdout.protocols).toHaveLength(60);
        const thermo = await cli(["protocols", "list", "thermostability"]);
        expect(thermo.stdout.protocols).toHaveLength(12);
        const first = thermo.stdout.protocols[0];
        const shown = await cli(["protocols", "show", first.protocol_id, first.version]);
        expect(shown.code).toBe(0);
        expect(shown.stdout.entry.protocol.protocol_id).toBe(first.protocol_id);
    });
    it("rejects unknown protocol families and IDs", async () => {
        expect((await cli(["protocols", "list", "astrology"])).code).toBe(1);
        expect((await cli(["protocols", "show", "missing-protocol"])).code).toBe(1);
    });
});
describe("offline demo", () => {
    it("runs the complete loop in one command", async () => {
        const result = await cli(["demo", join(scratch, "demo")]);
        expect(result.code).toBe(0);
        const report = result.stdout;
        expect(report.schema).toBe("dirgha.lab.demo/1");
        expect(report.ok).toBe(true);
        expect(report.stages.map((stage) => stage.stage)).toEqual([
            "init", "load", "compile", "simulate", "shadow", "verify", "supervise", "campaign", "conformance", "schedule",
        ]);
        expect(report.stages.every((stage) => stage.ok)).toBe(true);
    });
    it("refuses to overwrite an existing demo directory", async () => {
        expect((await cli(["demo", join(scratch, "demo")])).code).toBe(0);
        expect((await cli(["demo", join(scratch, "demo")])).code).toBe(2);
    });
    it("prints subcommand help without creating a directory", async () => {
        const cwd = process.cwd();
        process.chdir(scratch);
        try {
            const result = await cli(["demo", "--help"]);
            expect(result.code).toBe(0);
            expect(result.stdout).toMatchObject({ ok: true, command: "demo" });
            expect(await readdir(scratch)).toEqual([]);
        }
        finally {
            process.chdir(cwd);
        }
    });
});
describe("benchmarks", () => {
    it("runs the deterministic benchmark suite through the CLI", async () => {
        const result = await cli(["bench", "sdk-test"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ schema: "dirgha.lab.benchmark-report/1", generated_for: "sdk-test" });
    });
});
describe("multi-assay scheduling", () => {
    const workcell = () => workcellTemplate();
    const base = "2026-01-01T00:00:00.000Z";
    it("places assays on different instruments concurrently", () => {
        const result = scheduleAssays(workcell(), {
            starts_at: base,
            assays: [
                { assay_id: "dispense", instrument_id: "simulated-liquid-handler", duration_s: 30 },
                { assay_id: "measure", instrument_id: "simulated-plate-reader", duration_s: 60 },
            ],
        });
        expect(validateAssaySchedulePlan(result)).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.reservations.map((entry) => entry.starts_at)).toEqual([base, base]);
    });
    it("serializes assays on the same instrument with a gap", () => {
        const result = scheduleAssays(workcell(), {
            starts_at: base,
            gap_s: 10,
            assays: [
                { assay_id: "first", instrument_id: "simulated-plate-reader", duration_s: 60 },
                { assay_id: "second", instrument_id: "simulated-plate-reader", duration_s: 30 },
            ],
        });
        expect(result.ok).toBe(true);
        expect(Date.parse(result.reservations[1].starts_at)).toBe(Date.parse(base) + 70_000);
    });
    it("rejects unknown instruments as conflicts", () => {
        const result = scheduleAssays(workcell(), {
            starts_at: base,
            assays: [{ assay_id: "ghost", instrument_id: "no-such-instrument", duration_s: 5 }],
        });
        expect(result.ok).toBe(false);
        expect(result.conflicts[0]?.message).toContain("Unknown instrument");
    });
    it("rejects malformed requests", () => {
        expect(() => scheduleAssays(workcell(), { starts_at: "bad", assays: [] })).toThrow(/Invalid schedule request/);
        expect(() => scheduleAssays(workcell(), { starts_at: base, assays: [{ assay_id: "x", instrument_id: "simulated-plate-reader", duration_s: 0 }] })).toThrow(/duration_s/);
    });
    it("runs scheduling through the CLI", async () => {
        const workcellPath = await json("workcell.json", workcellTemplate());
        const planPath = await json("plan.json", {
            starts_at: base,
            assays: [{ assay_id: "read", instrument_id: "simulated-plate-reader", duration_s: 15 }],
        });
        const result = await cli(["schedule", workcellPath, planPath]);
        expect(result.code).toBe(0);
        expect(result.stdout).toMatchObject({ ok: true, workcell_id: "offline-workcell" });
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
    it("loads and verifies a signed bundle file with a public key", async () => {
        const campaign = await runOptimizationCampaign(campaignRequest());
        const path = await json("campaign-evidence.json", campaign.evidence);
        await expect(verifyEvidenceFile(path, { publicKey: PUBLIC_KEY })).resolves.toMatchObject({ ok: true, trust: "ed25519-v1" });
        const missingKey = await verifyEvidenceFile(path);
        expect(missingKey.ok).toBe(false);
        expect(missingKey.errors.join(" ")).toContain("requires a valid public");
    });
    it("rejects unsigned evidence by default and accepts it with explicit opt-in", async () => {
        const campaign = await runOptimizationCampaign(campaignRequest({ seal: { scheme: "unsigned-dev" } }));
        const path = await json("campaign-evidence.json", campaign.evidence);
        const rejected = await verifyEvidenceFile(path);
        expect(rejected.ok).toBe(false);
        expect(rejected.errors.join(" ")).toContain("allowUnsigned");
        await expect(verifyEvidenceFile(path, { allowUnsigned: true })).resolves.toMatchObject({ ok: true, trust: "unsigned-dev" });
    });
    it("reports malformed evidence files", async () => {
        await expect(verifyEvidenceFile(await json("bad-evidence.json", {}))).resolves.toMatchObject({ ok: false });
    });
});
describe("offline verifier CLI", () => {
    async function verifier(args) {
        const lines = [];
        const errors = [];
        const code = await runVerifierCli(args, { log: (line) => lines.push(line), error: (line) => errors.push(line) });
        return {
            code,
            stdout: lines.length === 0 ? undefined : JSON.parse(lines.at(-1)),
            stderr: errors.length === 0 ? undefined : JSON.parse(errors.at(-1)),
        };
    }
    it("cross-verifies evidence, fleet releases and signed audit exports from files", async () => {
        const publicKeyPath = join(scratch, "public.pem");
        await writeFile(publicKeyPath, PUBLIC_KEY, "utf8");
        const trustStorePath = await json("trust-store.json", {
            schema: "dirgha.lab.trust-store/1",
            keys: [{ key_id: "verify-key-1", public_key: PUBLIC_KEY, status: "active" }],
        });
        const shadow = await runShadowRequest({
            campaign_id: "verify-cli",
            workcell: workcellTemplate(),
            protocol: protocolTemplate(),
            seal: { scheme: "ed25519-v1", key: PRIVATE_KEY, keyId: "verify-key-1" },
        });
        const evidencePath = await json("evidence.json", shadow.evidence);
        const evidenceResult = await verifier(["auto", evidencePath, "--trust-store", trustStorePath, "--key-id", "verify-key-1"]);
        expect(evidenceResult.code).toBe(0);
        expect(evidenceResult.stdout).toMatchObject({ ok: true, kind: "evidence", trust: "ed25519-v1" });
        expect((await verifier(["evidence", evidencePath])).code).toBe(1);
        const manifest = {
            schema: "dirgha.lab.fleet-release/1",
            release_id: "release-1.0.1",
            version: "1.0.1",
            created_at: "2026-01-01T00:00:00.000Z",
            members: [{ member_id: "member-1", workcell_id: "cell-1", from_version: "1.0.0", to_version: "1.0.1" }],
            artifact_sha256: "c".repeat(64),
        };
        const sealed = sealFleetRelease(manifest, { privateKey: PRIVATE_KEY, keyId: "verify-key-1" });
        const fleetPath = await json("sealed.json", sealed);
        const fleetResult = await verifier(["fleet", fleetPath, "--trust-store", trustStorePath, "--key-id", "verify-key-1"]);
        expect(fleetResult.code).toBe(0);
        expect(fleetResult.stdout).toMatchObject({ ok: true, kind: "fleet" });
        // Domain separation: a fleet envelope is not accepted as evidence.
        expect((await verifier(["evidence", fleetPath, "--public-key", publicKeyPath])).code).toBe(1);
        const audit = exportAuditLog([{ event: "run.started", seq: 1 }], { signingKey: PRIVATE_KEY, keyId: "verify-key-1" });
        const auditPath = await json("audit-export.json", audit);
        const auditResult = await verifier(["audit", auditPath, "--public-key", publicKeyPath]);
        expect(auditResult.code).toBe(0);
        expect(auditResult.stdout).toMatchObject({ ok: true, kind: "audit" });
        const unsignedAudit = exportAuditLog([{ event: "run.started", seq: 1 }], { allowUnsigned: true });
        const unsignedAuditPath = await json("unsigned-audit.json", unsignedAudit);
        expect((await verifier(["audit", unsignedAuditPath])).code).toBe(1);
        expect((await verifier(["audit", unsignedAuditPath, "--allow-unsigned"])).code).toBe(0);
    });
});
