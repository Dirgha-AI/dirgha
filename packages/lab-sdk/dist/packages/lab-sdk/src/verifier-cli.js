#!/usr/bin/env node
/**
 * Offline verifier CLI for Dirgha Lab evidence bundles, fleet releases and
 * signed audit exports. No network access; keys and trust stores are local
 * files or inline PEM. Unsigned-dev artifacts are refused unless
 * `--allow-unsigned` is explicitly supplied (development-only).
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CAMPAIGN_BUNDLE_SCHEMA } from "../../lab-contracts/src/index.js";
import { verifyCampaignBundle, validateTrustStore } from "../../lab-evidence/src/index.js";
import { verifyFleetRelease } from "../../lab-fleet/src/index.js";
import { verifyAuditExport } from "../../lab-ops/src/index.js";
const USAGE = {
    usage: "dirgha-lab-verify <evidence|fleet|audit|auto> <artifact.json> [options]",
    options: [
        "--public-key <pem|file>",
        "--trust-store <file>",
        "--key-id <id>",
        "--hmac-key <value>",
        "--allow-unsigned",
        "--allow-legacy-hmac",
        "--jsonl <file>",
        "--manifest <file>",
    ],
    note: "Ed25519 is required by default; unsigned-dev and legacy HMAC require explicit development-only opt-in flags.",
};
class VerifierUsageError extends Error {
}
function parseOptions(argv) {
    const valueOptions = ["--public-key", "--trust-store", "--key-id", "--hmac-key", "--jsonl", "--manifest"];
    const flagOptions = ["--allow-unsigned", "--allow-legacy-hmac"];
    const positional = [];
    const values = new Map();
    const flags = new Set();
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === "--help" || argument === "-h")
            throw new VerifierUsageError("help");
        if (valueOptions.includes(argument)) {
            const value = argv[index + 1];
            if (value === undefined || value.startsWith("--"))
                throw new VerifierUsageError(`${argument} requires a value`);
            if (values.has(argument))
                throw new VerifierUsageError(`${argument} may be given once`);
            values.set(argument, value);
            index += 1;
        }
        else if (flagOptions.includes(argument)) {
            flags.add(argument);
        }
        else if (argument.startsWith("--")) {
            throw new VerifierUsageError(`Unknown option: ${argument}`);
        }
        else {
            positional.push(argument);
        }
    }
    const kinds = ["evidence", "fleet", "audit", "auto"];
    let command;
    let artifact;
    if (positional.length === 1) {
        command = "auto";
        artifact = positional[0];
    }
    else if (positional.length === 2 && kinds.includes(positional[0])) {
        command = positional[0];
        artifact = positional[1];
    }
    else {
        throw new VerifierUsageError("Expected <evidence|fleet|audit|auto> <artifact.json>");
    }
    if (artifact === undefined)
        throw new VerifierUsageError("An artifact path is required");
    return { command, artifact, values, flags };
}
function readText(path, label) {
    try {
        return readFileSync(path, "utf8");
    }
    catch (error) {
        throw new VerifierUsageError(`Cannot read ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}
function readJson(path, label) {
    const text = readText(path, label);
    try {
        return JSON.parse(text);
    }
    catch (error) {
        throw new VerifierUsageError(`Invalid JSON in ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}
function loadKeyMaterial(value, label) {
    return value.includes("-----BEGIN") ? value : readText(value, label);
}
function loadTrustStore(path) {
    const parsed = readJson(path, "trust store");
    const errors = validateTrustStore(parsed);
    if (errors.length > 0)
        throw new VerifierUsageError(`Invalid trust store: ${errors.join("; ")}`);
    return parsed;
}
function commonKeyOptions(parsed) {
    const publicKeyValue = parsed.values.get("--public-key");
    const trustStoreValue = parsed.values.get("--trust-store");
    const keyId = parsed.values.get("--key-id");
    const hmacKey = parsed.values.get("--hmac-key");
    return {
        ...(publicKeyValue === undefined ? {} : { publicKey: loadKeyMaterial(publicKeyValue, "public key") }),
        ...(trustStoreValue === undefined ? {} : { trustStore: loadTrustStore(trustStoreValue) }),
        ...(keyId === undefined ? {} : { keyId }),
        ...(hmacKey === undefined ? {} : { hmacKey }),
    };
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function detectKind(artifact) {
    if (!isRecord(artifact))
        return null;
    if (artifact.schema === CAMPAIGN_BUNDLE_SCHEMA)
        return "evidence";
    if (isRecord(artifact.manifest) && typeof artifact.signature === "string" && typeof artifact.scheme === "string")
        return "fleet";
    if (artifact.schema === "dirgha.lab.audit-export/1")
        return "audit";
    if (typeof artifact.jsonl === "string" && isRecord(artifact.manifest))
        return "audit";
    return null;
}
function verifyEvidence(artifact, parsed) {
    const options = {
        ...commonKeyOptions(parsed),
        allowUnsigned: parsed.flags.has("--allow-unsigned"),
    };
    const result = verifyCampaignBundle(artifact, options);
    return {
        ok: result.ok,
        body: { ok: result.ok, kind: "evidence", trust: result.trust, errors: result.errors },
    };
}
function verifyFleet(artifact, parsed) {
    const options = {
        ...commonKeyOptions(parsed),
        ...(parsed.flags.has("--allow-legacy-hmac") ? { allowLegacyHmac: true } : {}),
    };
    const result = verifyFleetRelease(artifact, options);
    return { ok: result.ok, body: { ok: result.ok, kind: "fleet", errors: result.errors } };
}
function verifyAudit(artifact, parsed) {
    let jsonl;
    let manifest;
    const jsonlPath = parsed.values.get("--jsonl");
    const manifestPath = parsed.values.get("--manifest");
    if (isRecord(artifact) && typeof artifact.jsonl === "string" && isRecord(artifact.manifest)) {
        jsonl = artifact.jsonl;
        manifest = artifact.manifest;
    }
    else if (jsonlPath !== undefined) {
        jsonl = readText(jsonlPath, "audit JSONL");
        manifest = artifact;
    }
    else if (manifestPath !== undefined) {
        jsonl = readText(parsed.artifact, "audit JSONL");
        manifest = readJson(manifestPath, "audit manifest");
    }
    else {
        throw new VerifierUsageError("audit verification expects an export object with jsonl+manifest, or --jsonl/--manifest");
    }
    const options = {
        ...commonKeyOptions(parsed),
        allowUnsigned: parsed.flags.has("--allow-unsigned"),
    };
    const result = verifyAuditExport(jsonl, manifest, options);
    return { ok: result.valid, body: { ok: result.valid, kind: "audit", errors: result.errors } };
}
/** Run the offline verifier and return its process exit code. */
export async function runVerifierCli(argv, output = console) {
    try {
        const parsed = parseOptions(argv);
        const artifact = readJson(parsed.artifact, "artifact");
        const kind = parsed.command === "auto" ? detectKind(artifact) : parsed.command;
        if (kind === null) {
            output.error(JSON.stringify({ ok: false, kind: "unknown", errors: ["Cannot detect artifact kind; pass evidence, fleet or audit"] }));
            return 2;
        }
        const result = kind === "evidence"
            ? verifyEvidence(artifact, parsed)
            : kind === "fleet"
                ? verifyFleet(artifact, parsed)
                : verifyAudit(artifact, parsed);
        output.log(JSON.stringify(result.body));
        return result.ok ? 0 : 1;
    }
    catch (error) {
        if (error instanceof VerifierUsageError) {
            if (error.message === "help") {
                output.log(JSON.stringify({ ok: true, ...USAGE }));
                return 0;
            }
            output.error(JSON.stringify({ ok: false, error: { code: "USAGE", message: error.message }, ...USAGE }));
            return 2;
        }
        output.error(JSON.stringify({ ok: false, error: { code: "VERIFIER_FAILED", message: error instanceof Error ? error.message : String(error) } }));
        return 1;
    }
}
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
    runVerifierCli(process.argv.slice(2)).then((code) => {
        if (code !== 0)
            process.exitCode = code;
    });
}
