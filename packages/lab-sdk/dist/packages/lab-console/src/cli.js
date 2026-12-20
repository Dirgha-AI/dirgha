/**
 * Minimal command-line entry point for the Lab console.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateTrustStore } from "../../lab-evidence/src/index.js";
import { createConsoleServer } from "./server.js";
export const CLI_USAGE = [
    "Usage: lab-console <artifact-root> [--port <number>] [--host <loopback>] [--public-key <pem-file>] [--trust-store <json-file>] [--allow-unsigned]",
    "",
    "Serves a read-only inventory of Dirgha Lab JSON artifacts over loopback.",
    "Evidence bundles are verified with Ed25519 by default; unsigned-dev bundles are rejected unless --allow-unsigned is given (development-only).",
    "",
    "Arguments:",
    "  <artifact-root>        Directory to scan (required unless --help is given)",
    "  --port <number>        TCP port, 0 for an ephemeral port (default: 0)",
    "  --host <address>       Bind address: 127.0.0.1 (default) or ::1",
    "  --public-key <file>    Ed25519 SPKI public key PEM used to verify evidence",
    "  --trust-store <file>   Ed25519 trust store JSON used to verify evidence",
    "  --allow-unsigned       Explicit development-only opt-in to accept unsigned-dev evidence",
    "  --help, -h             Print this message",
].join("\n");
function readTextFile(path, label) {
    try {
        return readFileSync(path, "utf8");
    }
    catch (error) {
        throw new Error(`Cannot read ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}
/** Parse console CLI arguments. Throws on unknown flags or missing values. */
export function parseCliArgs(argv) {
    let root;
    let port = 0;
    let host;
    let publicKey;
    let trustStore;
    let allowUnsigned = false;
    let help = false;
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === "--help" || argument === "-h") {
            help = true;
            continue;
        }
        if (argument === "--allow-unsigned") {
            allowUnsigned = true;
            continue;
        }
        if (argument === "--port") {
            const value = argv[index + 1];
            if (value === undefined)
                throw new Error("--port requires a value");
            const parsed = Number(value);
            if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
                throw new Error("--port must be an integer between 0 and 65535");
            }
            port = parsed;
            index += 1;
            continue;
        }
        if (argument === "--host") {
            const value = argv[index + 1];
            if (value === undefined)
                throw new Error("--host requires a value");
            host = value;
            index += 1;
            continue;
        }
        if (argument === "--public-key") {
            const value = argv[index + 1];
            if (value === undefined)
                throw new Error("--public-key requires a file path");
            publicKey = readTextFile(value, "public key");
            index += 1;
            continue;
        }
        if (argument === "--trust-store") {
            const value = argv[index + 1];
            if (value === undefined)
                throw new Error("--trust-store requires a file path");
            const parsed = JSON.parse(readTextFile(value, "trust store"));
            const errors = validateTrustStore(parsed);
            if (errors.length > 0)
                throw new Error(`Invalid trust store: ${errors.join("; ")}`);
            trustStore = parsed;
            index += 1;
            continue;
        }
        if (argument !== undefined && argument.startsWith("-"))
            throw new Error(`Unknown option: ${argument}`);
        if (root !== undefined)
            throw new Error("Only one artifact root may be given");
        root = argument;
    }
    if (help) {
        return {
            root: root ?? ".",
            port,
            ...(host === undefined ? {} : { host }),
            ...(publicKey === undefined ? {} : { publicKey }),
            ...(trustStore === undefined ? {} : { trustStore }),
            allowUnsigned,
            help,
        };
    }
    if (root === undefined)
        throw new Error("An artifact root is required");
    return {
        root,
        port,
        ...(host === undefined ? {} : { host }),
        ...(publicKey === undefined ? {} : { publicKey }),
        ...(trustStore === undefined ? {} : { trustStore }),
        allowUnsigned,
        help,
    };
}
/** Run the console until the process is interrupted. */
export async function main(argv) {
    let options;
    try {
        options = parseCliArgs(argv);
    }
    catch (error) {
        console.error(`lab-console: ${error instanceof Error ? error.message : String(error)}`);
        console.error(CLI_USAGE);
        return 2;
    }
    if (options.help) {
        console.log(CLI_USAGE);
        return 0;
    }
    const consoleServer = await createConsoleServer({
        root: options.root,
        port: options.port,
        ...(options.host === undefined ? {} : { host: options.host }),
        ...(options.publicKey === undefined ? {} : { publicKey: options.publicKey }),
        ...(options.trustStore === undefined ? {} : { trustStore: options.trustStore }),
        allowUnsigned: options.allowUnsigned,
    });
    console.log(`Dirgha Lab console listening at ${consoleServer.url}`);
    console.log(`Serving artifacts under ${resolve(options.root)}`);
    const shutdown = () => {
        void consoleServer.close().then(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return 0;
}
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
    main(process.argv.slice(2))
        .then((code) => {
        if (code !== 0)
            process.exitCode = code;
    })
        .catch((error) => {
        console.error(`lab-console: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
