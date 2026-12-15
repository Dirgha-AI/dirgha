/** JSON-only command-line interface for the Dirgha Lab SDK. */
import { validateCapability, } from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { runThermostabilityAssay } from "../../lab-assay/src/index.js";
import { checkAndCompile, initWorkcell, loadProtocol, loadWorkcell, runOptimizationCampaign, runShadowRequest, runSupervisedRequest, simulateProtocol, runSimulatedDriverConformance, certifyDriverReport, createProtocolPackSubmission, loadProtocolPack, reviewProtocolPack, verifyDriverRegistry, verifyEvidenceFile, } from "./index.js";
import { LabSdkError, readJsonFile } from "./io.js";
const USAGE = {
    commands: ["init <dir>", "check <workcell.json> [protocol.json]", "compile <workcell.json> <protocol.json>", "simulate <workcell.json> <protocol.json>", "shadow <request.json>", "supervise <request.json>", "assay <request.json>", "campaign <request.json>", "verify <evidence.json>", "conformance <simulated-liquid-handler|simulated-plate-reader>", "pack review <manifest.json>", "pack bundle <manifest.json>", "certify <conformance-report.json>", "registry verify <registry.json>"],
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
