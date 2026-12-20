/**
 * Loopback-only, read-only HTTP console for Dirgha Lab JSON artifacts.
 *
 * Every route is a GET. Nothing is written, executed, or fetched from the
 * network: the server reads the configured directory tree and verifies
 * campaign evidence bundles in memory with the frozen contracts.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type Server } from "node:http";
import { type Ed25519Key, type HmacKey, type LabTrustStore } from "../../lab-evidence/src/index.js";
import { type ScanLimits } from "./scan.js";
export interface ConsoleServerOptions extends ScanLimits {
    /** Directory of Lab JSON artifacts to serve. */
    readonly root: string;
    /** TCP port; 0 (the default) asks the operating system for a free port. */
    readonly port?: number;
    /** Bind address. Only 127.0.0.1 (default) and ::1 are accepted. */
    readonly host?: string;
    /** Ed25519 public key used to verify signed evidence bundles. */
    readonly publicKey?: Ed25519Key;
    /** Ed25519 trust store used to verify signed evidence bundles. */
    readonly trustStore?: LabTrustStore;
    /** Optional HMAC key for verifying hmac-sha256-dev campaign evidence. */
    readonly hmacKey?: HmacKey;
    /** Explicit development-only opt-in to accept unsigned-dev evidence. Default: false. */
    readonly allowUnsigned?: boolean;
}
export interface ConsoleServer {
    readonly server: Server;
    readonly url: string;
    close(): Promise<void>;
}
/**
 * Create and start the console server. Resolves once the socket is listening,
 * so `url` always carries the real port (including when port 0 was requested).
 */
export declare function createConsoleServer(options: ConsoleServerOptions): Promise<ConsoleServer>;
