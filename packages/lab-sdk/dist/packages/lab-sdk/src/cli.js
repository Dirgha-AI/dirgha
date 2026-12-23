/** JSON-only command-line interface for the Dirgha Lab SDK. */
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { validateCapability, } from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { runThermostabilityAssay } from "../../lab-assay/src/index.js";
import { validateTrustStore, } from "../../lab-evidence/src/index.js";
import { checkAndCompile, initWorkcell, loadProtocol, loadWorkcell, runOptimizationCampaign, runShadowRequest, runSupervisedRequest, simulateProtocol, runOfflineDemo, runLabBenchmarks, scheduleAssays, runSimulatedDriverConformance, ASSAY_FAMILIES, REFERENCE_PROTOCOL_CATALOG, aggregateFleetHealth, calibrationExpirySweep, getProtocol, listProtocols, certifyDriverReport, createProtocolPackSubmission, applyFleetRelease, loadFleetUpdateState, planRollback, restoreFleetUpdateState, saveFleetUpdateState, sealFleetRelease, verifyFleetRelease, loadProtocolPack, reviewProtocolPack, verifyDriverRegistry, verifyEvidenceFile, runSweep, validateElnArchive, verifyElnAuditExport, } from "./index.js";
import { LabSdkError, readJsonFile } from "./io.js";
const USAGE = {
    commands: ["init <dir>", "demo <dir>", "check <workcell.json> [protocol.json]", "compile <workcell.json> <protocol.json>", "simulate <workcell.json> <protocol.json>", "shadow <request.json>", "supervise <request.json>", "assay <request.json>", "campaign <request.json>", "verify <evidence.json> [--public-key <pem|file>] [--trust-store <file>] [--key-id <id>] [--allow-unsigned] [--hmac-key <key>]", "conformance <simulated-liquid-handler|simulated-plate-reader>", "schedule <workcell.json> <plan.json>", "fleet health <registry.json> <health.json>", "fleet calibration <registry.json> <calibration.json> [horizonDays]", "fleet seal <release.json> [--private-key <pem|file>] [--key-id <id>]", "fleet verify <sealed-release.json> [--public-key <pem|file>] [--trust-store <file>] [--key-id <id>]", "fleet rollback <current-release.json> <previous-release.json>", "fleet apply <sealed-release.json> <state.json> [--public-key <pem|file>] [--trust-store <file>] [--key-id <id>]", "fleet restore <backup.json> <state.json>", "bench [generated_for]", "protocols list [family]", "protocols show <protocol_id> [version]", "pack review <manifest.json>", "pack bundle <manifest.json>", "certify <conformance-report.json>", "registry verify <registry.json>", "eln validate <archive.eln> [--allow-unsigned]", "audit verify <audit.jsonl> <audit-manifest.json> [--allow-unsigned]", "sweep --spec <sweep.json> [--out <dir>] [--private-key <pem|file>] [--key-id <id>] [--allow-unsigned]"],
};
function parseCliOptions(command, args, valueOptions, flagOptions) {
    const positional = [];
    const values = new Map();
    const flags = new Set();
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (valueOptions.includes(argument)) {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("--"))
                throw new LabSdkError("USAGE", `${command} option ${argument} requires a value`);
            if (values.has(argument))
                throw new LabSdkError("USAGE", `${command} option ${argument} may be given once`);
            values.set(argument, value);
            index += 1;
        }
        else if (flagOptions.includes(argument)) {
            flags.add(argument);
        }
        else if (argument.startsWith("--")) {
            throw new LabSdkError("USAGE", `Unknown option for ${command}: ${argument}`);
        }
        else {
            positional.push(argument);
        }
    }
    return { positional, values, flags };
}
function loadPemOrFile(value, label) {
    if (value.includes("-----BEGIN"))
        return value;
    try {
        return readFileSync(value, "utf8");
    }
    catch (error) {
        throw new LabSdkError("FILE_READ_FAILED", `Cannot read ${label} ${value}: ${error instanceof Error ? error.message : String(error)}`);
    }
}
function loadTrustStoreFile(path) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
    }
    catch (error) {
        throw new LabSdkError("INVALID_JSON", `Cannot load trust store ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const errors = validateTrustStore(parsed);
    if (errors.length > 0)
        throw new LabSdkError("INVALID_INPUT", `Invalid trust store: ${errors.join("; ")}`);
    return parsed;
}
function evidenceVerificationOptions(parsed) {
    const publicKeyValue = parsed.values.get("--public-key");
    const trustStoreValue = parsed.values.get("--trust-store");
    const keyId = parsed.values.get("--key-id");
    const hmacKey = parsed.values.get("--hmac-key");
    return {
        allowUnsigned: parsed.flags.has("--allow-unsigned"),
        ...(publicKeyValue === undefined ? {} : { publicKey: loadPemOrFile(publicKeyValue, "public key") }),
        ...(trustStoreValue === undefined ? {} : { trustStore: loadTrustStoreFile(trustStoreValue) }),
        ...(keyId === undefined ? {} : { keyId }),
        ...(hmacKey === undefined ? {} : { hmacKey }),
    };
}
function fleetVerificationOptions(parsed) {
    const publicKeyValue = parsed.values.get("--public-key")
        ?? process.env.DIRGHA_FLEET_PUBLIC_KEY
        ?? (process.env.DIRGHA_FLEET_PUBLIC_KEY_FILE === undefined ? undefined : loadPemOrFile(process.env.DIRGHA_FLEET_PUBLIC_KEY_FILE, "public key"));
    const trustStoreValue = parsed.values.get("--trust-store") ?? process.env.DIRGHA_FLEET_TRUST_STORE;
    const keyId = parsed.values.get("--key-id");
    const allowLegacyHmac = parsed.flags.has("--allow-legacy-hmac");
    const hmacKey = parsed.values.get("--hmac-key") ?? (allowLegacyHmac ? process.env.DIRGHA_FLEET_HMAC_KEY : undefined);
    return {
        ...(publicKeyValue === undefined ? {} : { publicKey: loadPemOrFile(publicKeyValue, "public key") }),
        ...(trustStoreValue === undefined ? {} : { trustStore: loadTrustStoreFile(trustStoreValue) }),
        ...(keyId === undefined ? {} : { keyId }),
        ...(allowLegacyHmac ? { allowLegacyHmac: true } : {}),
        ...(hmacKey === undefined ? {} : { hmacKey }),
    };
}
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
                    const parsed = parseCliOptions("fleet seal", rest, ["--private-key", "--key-id", "--hmac-key"], ["--allow-legacy-hmac"]);
                    requireArity("fleet seal", parsed.positional, 1);
                    const manifest = await readJsonFile(parsed.positional[0]);
                    const keyId = parsed.values.get("--key-id");
                    const allowLegacyHmac = parsed.flags.has("--allow-legacy-hmac");
                    let sealOptions;
                    if (allowLegacyHmac) {
                        const hmacKey = parsed.values.get("--hmac-key") ?? process.env.DIRGHA_FLEET_HMAC_KEY;
                        if (hmacKey === undefined || hmacKey.length === 0) {
                            throw new LabSdkError("USAGE", "fleet seal --allow-legacy-hmac requires --hmac-key or DIRGHA_FLEET_HMAC_KEY");
                        }
                        sealOptions = { scheme: "hmac-sha256-dev", hmacKey, allowLegacyHmac: true };
                    }
                    else {
                        const privateKeyValue = parsed.values.get("--private-key")
                            ?? process.env.DIRGHA_FLEET_PRIVATE_KEY
                            ?? (process.env.DIRGHA_FLEET_PRIVATE_KEY_FILE === undefined
                                ? undefined
                                : loadPemOrFile(process.env.DIRGHA_FLEET_PRIVATE_KEY_FILE, "private key"));
                        if (privateKeyValue === undefined || privateKeyValue.length === 0) {
                            throw new LabSdkError("USAGE", "fleet seal requires --private-key, DIRGHA_FLEET_PRIVATE_KEY, or DIRGHA_FLEET_PRIVATE_KEY_FILE (Ed25519)");
                        }
                        sealOptions = {
                            scheme: "ed25519-v1",
                            privateKey: loadPemOrFile(privateKeyValue, "private key"),
                            ...(keyId === undefined ? {} : { keyId }),
                        };
                    }
                    emit(output, sealFleetRelease(manifest, sealOptions));
                    return 0;
                }
                if (operation === "verify") {
                    const parsed = parseCliOptions("fleet verify", rest, ["--public-key", "--trust-store", "--key-id", "--hmac-key"], ["--allow-legacy-hmac"]);
                    requireArity("fleet verify", parsed.positional, 1);
                    const sealed = await readJsonFile(parsed.positional[0]);
                    const result = verifyFleetRelease(sealed, fleetVerificationOptions(parsed));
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
                    const parsed = parseCliOptions("fleet apply", rest, ["--public-key", "--trust-store", "--key-id", "--hmac-key"], ["--allow-legacy-hmac"]);
                    requireArity("fleet apply", parsed.positional, 2);
                    const sealed = await readJsonFile(parsed.positional[0]);
                    const statePath = parsed.positional[1];
                    const state = loadFleetUpdateState(statePath);
                    const result = applyFleetRelease(sealed, {
                        ...fleetVerificationOptions(parsed),
                        state,
                        appliedAt: new Date().toISOString(),
                    });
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
                const parsed = parseCliOptions("eln", args, [], ["--allow-unsigned"]);
                if (parsed.positional.length !== 2 || parsed.positional[0] !== "validate") {
                    throw new LabSdkError("USAGE", "eln expects validate <archive.eln> [--allow-unsigned]");
                }
                let bytes;
                try {
                    bytes = await readFile(parsed.positional[1]);
                }
                catch (error) {
                    throw new LabSdkError("FILE_READ_FAILED", `Cannot read ${parsed.positional[1]}: ${error instanceof Error ? error.message : String(error)}`);
                }
                const result = validateElnArchive(new Uint8Array(bytes), { allowUnsigned: parsed.flags.has("--allow-unsigned") });
                emit(output, result);
                return result.valid ? 0 : 1;
            }
            case "audit": {
                const parsed = parseCliOptions("audit", args, [], ["--allow-unsigned"]);
                if (parsed.positional.length !== 3 || parsed.positional[0] !== "verify") {
                    throw new LabSdkError("USAGE", "audit expects verify <audit.jsonl> <audit-manifest.json> [--allow-unsigned]");
                }
                let jsonl;
                try {
                    jsonl = await readFile(parsed.positional[1], "utf8");
                }
                catch (error) {
                    throw new LabSdkError("FILE_READ_FAILED", `Cannot read ${parsed.positional[1]}: ${error instanceof Error ? error.message : String(error)}`);
                }
                const manifest = await readJsonFile(parsed.positional[2]);
                const result = verifyElnAuditExport(jsonl, manifest, { allowUnsigned: parsed.flags.has("--allow-unsigned") });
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
            case "sweep": {
                const parsed = parseCliOptions("sweep", args, ["--spec", "--out", "--private-key", "--key-id"], ["--allow-unsigned"]);
                requireArity("sweep", parsed.positional, 0, 1);
                const specPath = parsed.values.get("--spec") ?? parsed.positional[0];
                if (specPath === undefined)
                    throw new LabSdkError("USAGE", "sweep requires --spec <sweep.json>");
                const spec = await readJsonFile(specPath);
                const privateKey = parsed.values.get("--private-key")
                    ?? process.env.DIRGHA_SWEEP_PRIVATE_KEY
                    ?? (process.env.DIRGHA_SWEEP_PRIVATE_KEY_FILE === undefined
                        ? undefined
                        : loadPemOrFile(process.env.DIRGHA_SWEEP_PRIVATE_KEY_FILE, "private key"));
                if (privateKey === undefined && !parsed.flags.has("--allow-unsigned")) {
                    throw new LabSdkError("USAGE", "sweep evidence must be signed: pass --private-key <pem|file>, DIRGHA_SWEEP_PRIVATE_KEY(_FILE), or --allow-unsigned for development-only evidence");
                }
                const keyId = parsed.values.get("--key-id");
                const seal = privateKey === undefined
                    ? { scheme: "unsigned-dev" }
                    : {
                        scheme: "ed25519-v1",
                        key: loadPemOrFile(privateKey, "private key"),
                        ...(keyId === undefined ? {} : { keyId }),
                    };
                const result = await runSweep(spec, {
                    seal,
                    base_dir: path.dirname(path.resolve(specPath)),
                    ...(parsed.values.get("--out") === undefined ? {} : { output_dir: path.resolve(parsed.values.get("--out")) }),
                });
                emit(output, {
                    ok: result.ok,
                    sweep_id: result.summary.sweep_id,
                    summary: result.paths.summary,
                    plot: result.paths.plot,
                    solver: result.summary.solver,
                    budget: result.summary.budget,
                    best: result.summary.best,
                    verification: result.verification,
                    errors: result.errors,
                });
                return result.ok ? 0 : 1;
            }
            case "verify": {
                const parsed = parseCliOptions("verify", args, ["--public-key", "--trust-store", "--key-id", "--hmac-key"], ["--allow-unsigned"]);
                requireArity("verify", parsed.positional, 1);
                const result = await verifyEvidenceFile(parsed.positional[0], evidenceVerificationOptions(parsed));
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
