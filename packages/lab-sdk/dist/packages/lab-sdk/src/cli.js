/** JSON-only command-line interface for the Dirgha Lab SDK. */
import { readFile } from "node:fs/promises";
import { validateCapability, } from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { runThermostabilityAssay } from "../../lab-assay/src/index.js";
import { checkAndCompile, initWorkcell, loadProtocol, loadWorkcell, runOptimizationCampaign, runShadowRequest, runSupervisedRequest, simulateProtocol, runOfflineDemo, runLabBenchmarks, scheduleAssays, runSimulatedDriverConformance, ASSAY_FAMILIES, REFERENCE_PROTOCOL_CATALOG, aggregateFleetHealth, calibrationExpirySweep, getProtocol, listProtocols, certifyDriverReport, createProtocolPackSubmission, applyFleetRelease, loadFleetUpdateState, planRollback, restoreFleetUpdateState, saveFleetUpdateState, sealFleetRelease, verifyFleetRelease, loadProtocolPack, reviewProtocolPack, verifyDriverRegistry, verifyEvidenceFile, validateElnArchive, verifyElnAuditExport, } from "./index.js";
import { LabSdkError, readJsonFile } from "./io.js";
const USAGE = {
    commands: ["init <dir>", "demo <dir>", "check <workcell.json> [protocol.json]", "compile <workcell.json> <protocol.json>", "simulate <workcell.json> <protocol.json>", "shadow <request.json>", "supervise <request.json>", "assay <request.json>", "campaign <request.json>", "verify <evidence.json>", "conformance <simulated-liquid-handler|simulated-plate-reader>", "schedule <workcell.json> <plan.json>", "fleet health <registry.json> <health.json>", "fleet calibration <registry.json> <calibration.json> [horizonDays]", "fleet seal <release.json>", "fleet verify <sealed-release.json>", "fleet rollback <current-release.json> <previous-release.json>", "fleet apply <sealed-release.json> <state.json>", "fleet restore <backup.json> <state.json>", "bench [generated_for]", "protocols list [family]", "protocols show <protocol_id> [version]", "pack review <manifest.json>", "pack bundle <manifest.json>", "certify <conformance-report.json>", "registry verify <registry.json>", "eln validate <archive.eln>", "audit verify <audit.jsonl> <audit-manifest.json>"],
};
function emit(output, value) {
    output.log(JSON.stringify(value));
}
function status(result) {
    return result.ok ? 0 : 1;
}
function requireArity(command, args, min, max = min) {
    if (args.length < min || args.length > max) {
        throw new LabSdkError("USAGE", `${command} expects ${min === max ? min : `${min}-${max}`} argument(s)`);
    }
}
async function loadPair(workcellPath, protocolPath) {
    const [workcell, protocol] = await Promise.all([loadWorkcell(workcellPath), loadProtocol(protocolPath)]);
    return { workcell, protocol };
}
/**
 * Run a command and return its process exit code. All output is JSON. Domain
 * failures (invalid protocols, failed simulation/QC, invalid evidence) exit 1;
 * usage, file and malformed-JSON failures exit 2.
 */
export async function runCli(argv, output = console) {
    try {
        const [command, ...args] = argv;
        if (command === "--help" || command === "-h") {
            if (args.length !== 0)
                throw new LabSdkError("USAGE", "--help accepts no arguments");
            emit(output, { ok: true, ...USAGE });
            return 0;
        }
        if (command === undefined)
            throw new LabSdkError("USAGE", "A command is required");
        if (args.includes("--help") || args.includes("-h")) {
            emit(output, { ok: true, command, ...USAGE });
            return 0;
        }
        switch (command) {
            case "init": {
                requireArity(command, args, 1);
                const result = await initWorkcell(args[0]);
                emit(output, result);
                return 0;
            }
            case "check": {
                requireArity(command, args, 1, 2);
                const workcell = await loadWorkcell(args[0]);
                const workcellErrors = workcell.instruments.flatMap((instrument, index) => [
                    ...validateCapability(instrument).map((error) => `instruments[${index}]: ${error}`),
                    ...(instrument.health === "healthy" ? [] : [`instruments[${index}]: instrument ${instrument.instrument_id} is ${instrument.health}`]),
                ]);
                const instrumentIds = workcell.instruments.map((instrument) => instrument.instrument_id);
                if (new Set(instrumentIds).size !== instrumentIds.length)
                    workcellErrors.push("instrument IDs must be unique");
                if (workcellErrors.length > 0)
                    throw new LabSdkError("INVALID_INPUT", `Invalid workcell: ${workcellErrors.join("; ")}`);
                let compilation = null;
                if (args[1] !== undefined) {
                    const protocol = await loadProtocol(args[1]);
                    compilation = compileProtocol(protocol, workcell);
                }
                const result = { ok: compilation?.ok !== false, workcell_id: workcell.workcell_id, ...(compilation === null ? {} : { compilation }) };
                emit(output, result);
                return status(result);
            }
            case "compile": {
                requireArity(command, args, 2);
                const { workcell, protocol } = await loadPair(args[0], args[1]);
                const result = checkAndCompile(protocol, workcell);
                emit(output, result);
                return status(result);
            }
            case "simulate": {
                requireArity(command, args, 2);
                const { workcell, protocol } = await loadPair(args[0], args[1]);
                const result = simulateProtocol(protocol, workcell);
                emit(output, result);
                return status(result);
            }
            case "shadow": {
                requireArity(command, args, 1);
                const request = await readJsonFile(args[0]);
                const result = await runShadowRequest(request);
                emit(output, result);
                return status(result);
            }
            case "supervise": {
                requireArity(command, args, 1);
                const request = await readJsonFile(args[0]);
                const result = await runSupervisedRequest(request);
                emit(output, result);
                return status(result);
            }
            case "assay": {
                requireArity(command, args, 1);
                const request = await readJsonFile(args[0]);
                const result = runThermostabilityAssay(request);
                emit(output, result);
                return result.qc.passed ? 0 : 1;
            }
            case "campaign": {
                requireArity(command, args, 1);
                const request = await readJsonFile(args[0]);
                const result = await runOptimizationCampaign(request);
                emit(output, result);
                return status(result);
            }
            case "conformance": {
                requireArity(command, args, 1);
                if (args[0] !== "simulated-liquid-handler" && args[0] !== "simulated-plate-reader") {
                    throw new LabSdkError("INVALID_INPUT", "conformance driver must be simulated-liquid-handler or simulated-plate-reader");
                }
                const result = await runSimulatedDriverConformance(args[0]);
                emit(output, result);
                return result.passed ? 0 : 1;
            }
            case "demo": {
                requireArity(command, args, 1);
                const result = await runOfflineDemo(args[0]);
                emit(output, result);
                return result.ok ? 0 : 1;
            }
            case "schedule": {
                requireArity(command, args, 2);
                const workcell = await loadWorkcell(args[0]);
                const plan = await readJsonFile(args[1]);
                const result = scheduleAssays(workcell, plan);
                emit(output, result);
                return result.ok ? 0 : 1;
            }
            case "bench": {
                requireArity(command, args, 0, 1);
                const result = await runLabBenchmarks(args[0] === undefined ? {} : { generated_for: args[0] });
                emit(output, result);
                return 0;
            }
            case "protocols": {
                const [operation, ...rest] = args;
                if (operation === "list") {
                    requireArity("protocols list", rest, 0, 1);
                    const family = rest[0];
                    if (family !== undefined && !ASSAY_FAMILIES.includes(family)) {
                        throw new LabSdkError("INVALID_INPUT", `Unknown assay family: ${family}`);
                    }
                    emit(output, { ok: true, protocols: listProtocols(REFERENCE_PROTOCOL_CATALOG, family === undefined ? {} : { family: family }) });
                    return 0;
                }
                if (operation === "show") {
                    requireArity("protocols show", rest, 1, 2);
                    emit(output, { ok: true, entry: getProtocol(REFERENCE_PROTOCOL_CATALOG, rest[0], rest[1]) });
                    return 0;
                }
                throw new LabSdkError("USAGE", "protocols expects list [family] or show <protocol_id> [version]");
            }
            case "fleet": {
                const [operation, ...rest] = args;
                if (operation === "health") {
                    requireArity("fleet health", rest, 2);
                    const registry = await readJsonFile(rest[0]);
                    const health = await readJsonFile(rest[1]);
                    const result = aggregateFleetHealth(registry, health, new Date());
                    emit(output, result);
                    return result.passed ? 0 : 1;
                }
                if (operation === "calibration") {
                    requireArity("fleet calibration", rest, 2, 3);
                    const registry = await readJsonFile(rest[0]);
                    const calibration = await readJsonFile(rest[1]);
                    const horizon = rest[2] === undefined ? 30 : Number(rest[2]);
                    if (!Number.isFinite(horizon) || horizon < 0)
                        throw new LabSdkError("USAGE", "horizonDays must be a non-negative number");
                    emit(output, calibrationExpirySweep(registry, calibration, new Date(), horizon));
                    return 0;
                }
                if (operation === "seal") {
                    requireArity("fleet seal", rest, 1);
                    const key = process.env.DIRGHA_FLEET_HMAC_KEY;
                    if (key === undefined || key.length === 0)
                        throw new LabSdkError("USAGE", "fleet seal requires DIRGHA_FLEET_HMAC_KEY");
                    const manifest = await readJsonFile(rest[0]);
                    emit(output, sealFleetRelease(manifest, { hmacKey: key }));
                    return 0;
                }
                if (operation === "verify") {
                    requireArity("fleet verify", rest, 1);
                    const key = process.env.DIRGHA_FLEET_HMAC_KEY;
                    if (key === undefined || key.length === 0)
                        throw new LabSdkError("USAGE", "fleet verify requires DIRGHA_FLEET_HMAC_KEY");
                    const sealed = await readJsonFile(rest[0]);
                    const result = verifyFleetRelease(sealed, { hmacKey: key });
                    emit(output, result);
                    return result.ok ? 0 : 1;
                }
                if (operation === "rollback") {
                    requireArity("fleet rollback", rest, 2);
                    const current = await readJsonFile(rest[0]);
                    const previous = await readJsonFile(rest[1]);
                    emit(output, planRollback(current, previous));
                    return 0;
                }
                if (operation === "apply") {
                    requireArity("fleet apply", rest, 2);
                    const key = process.env.DIRGHA_FLEET_HMAC_KEY;
                    if (key === undefined || key.length === 0)
                        throw new LabSdkError("USAGE", "fleet apply requires DIRGHA_FLEET_HMAC_KEY");
                    const sealed = await readJsonFile(rest[0]);
                    const statePath = rest[1];
                    const state = loadFleetUpdateState(statePath);
                    const result = applyFleetRelease(sealed, { hmacKey: key, state, appliedAt: new Date().toISOString() });
                    if (result.report.ok)
                        saveFleetUpdateState(statePath, result.state);
                    emit(output, result.report);
                    return result.report.ok ? 0 : 1;
                }
                if (operation === "restore") {
                    requireArity("fleet restore", rest, 2);
                    const restored = restoreFleetUpdateState(rest[0], rest[1]);
                    emit(output, { ok: true, state: restored });
                    return 0;
                }
                throw new LabSdkError("USAGE", "fleet expects health, calibration, seal, verify, rollback, apply or restore");
            }
            case "pack": {
                const [operation, manifestPath] = args;
                if (args.length !== 2 || (operation !== "review" && operation !== "bundle")) {
                    throw new LabSdkError("USAGE", "pack expects review <manifest.json> or bundle <manifest.json>");
                }
                const manifest = await loadProtocolPack(manifestPath);
                if (operation === "review") {
                    const result = await reviewProtocolPack(manifest);
                    emit(output, result);
                    return result.passed ? 0 : 1;
                }
                const result = await createProtocolPackSubmission(manifest);
                emit(output, result);
                return result.status === "ready-for-review" ? 0 : 1;
            }
            case "eln": {
                if (args.length !== 2 || args[0] !== "validate")
                    throw new LabSdkError("USAGE", "eln expects validate <archive.eln>");
                let bytes;
                try {
                    bytes = await readFile(args[1]);
                }
                catch (error) {
                    throw new LabSdkError("FILE_READ_FAILED", `Cannot read ${args[1]}: ${error instanceof Error ? error.message : String(error)}`);
                }
                const result = validateElnArchive(new Uint8Array(bytes));
                emit(output, result);
                return result.valid ? 0 : 1;
            }
            case "audit": {
                if (args.length !== 3 || args[0] !== "verify")
                    throw new LabSdkError("USAGE", "audit expects verify <audit.jsonl> <audit-manifest.json>");
                let jsonl;
                try {
                    jsonl = await readFile(args[1], "utf8");
                }
                catch (error) {
                    throw new LabSdkError("FILE_READ_FAILED", `Cannot read ${args[1]}: ${error instanceof Error ? error.message : String(error)}`);
                }
                const manifest = await readJsonFile(args[2]);
                const result = verifyElnAuditExport(jsonl, manifest);
                emit(output, result);
                return result.valid ? 0 : 1;
            }
            case "certify": {
                requireArity(command, args, 1);
                const report = await readJsonFile(args[0]);
                const result = await certifyDriverReport(report);
                emit(output, result);
                return 0;
            }
            case "registry": {
                if (args.length !== 2 || args[0] !== "verify")
                    throw new LabSdkError("USAGE", "registry expects verify <registry.json>");
                const registry = await readJsonFile(args[1]);
                const result = await verifyDriverRegistry(registry);
                emit(output, result);
                return result.passed ? 0 : 1;
            }
            case "verify": {
                requireArity(command, args, 1);
                const bundle = await readJsonFile(args[0]);
                // HMAC/Ed25519 keys can be supplied through the TypeScript API. The CLI
                // verifies unsigned development bundles and refuses signed ones without keys.
                const result = await verifyEvidenceFile(args[0], { allowUnsigned: true });
                if (bundle.receipt?.scheme !== "unsigned-dev") {
                    emit(output, { ...result, ok: false, trust: null, errors: [...result.errors, "Signed evidence requires verifyEvidenceFile with hmacKey or publicKey"] });
                    return 1;
                }
                emit(output, result);
                return status(result);
            }
            default:
                throw new LabSdkError("UNKNOWN_COMMAND", `Unknown command: ${command}`);
        }
    }
    catch (error) {
        const code = error instanceof LabSdkError ? error.code : "COMMAND_FAILED";
        const message = error instanceof Error ? error.message : String(error);
        output.error(JSON.stringify({ ok: false, error: { code, message } }));
        return code === "USAGE" || code === "UNKNOWN_COMMAND" ? 2 : code === "INVALID_JSON" || code === "FILE_READ_FAILED" || code === "INIT_FAILED" ? 2 : 1;
    }
}
