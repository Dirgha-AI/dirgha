/**
 * Loopback-only, read-only HTTP console for Dirgha Lab JSON artifacts.
 *
 * Every route is a GET. Nothing is written, executed, or fetched from the
 * network: the server reads the configured directory tree and verifies
 * campaign evidence bundles in memory with the frozen contracts.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAbsolute, relative, resolve } from "node:path";
import { verifyCampaignBundle, type CampaignVerificationResult } from "../../lab-evidence/src/index.js";
import { renderConsolePage } from "./page.js";
import { resolveArtifactPath, type PathResolution } from "./paths.js";
import { buildReportView } from "./report.js";
import { buildInventory, resolveScanLimits, scanArtifacts, type ScanLimits, type ScannedArtifact } from "./scan.js";
import { CONSOLE_NAME, CONSOLE_VERSION } from "./version.js";

const LOOPBACK_HOSTS = ["127.0.0.1", "::1"] as const;
type LoopbackHost = (typeof LOOPBACK_HOSTS)[number];

export interface ConsoleVerificationKeys {
  /** Optional HMAC key for verifying hmac-sha256-dev campaign evidence. */
  readonly hmacKey?: string;
  /** Optional Ed25519 public key (PEM or CryptoKey) for ed25519-v1 evidence. */
  readonly publicKey?: string;
}

export interface ConsoleServerOptions extends ScanLimits {
  /** Directory of Lab JSON artifacts to serve. */
  readonly root: string;
  /** TCP port; 0 (the default) asks the operating system for a free port. */
  readonly port?: number;
  /** Bind address. Only 127.0.0.1 (default) and ::1 are accepted. */
  readonly host?: string;
  /**
   * Optional verification keys used to check signed evidence bundles. Keys
   * are held in memory only and are never sent to clients or logged.
   */
  readonly verificationKeys?: ConsoleVerificationKeys;
}

export interface ConsoleServer {
  readonly server: Server;
  readonly url: string;
  close(): Promise<void>;
}

interface HandlerContext {
  readonly root: string;
  readonly limits: ScanLimits;
  readonly verificationKeys: ConsoleVerificationKeys;
}

interface ErrorPayload {
  readonly ok: false;
  readonly error: string;
  readonly message: string;
}

type ArtifactRead = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

function errorPayload(error: string, message: string): ErrorPayload {
  return { ok: false, error, message };
}

function normalizeHost(host: string | undefined): LoopbackHost {
  const value = host ?? "127.0.0.1";
  if (value !== "127.0.0.1" && value !== "::1") {
    throw new Error(
      `Refusing to bind ${JSON.stringify(value)}: the Lab console is loopback-only (127.0.0.1 or ::1).`,
    );
  }
  return value;
}

function normalizePort(port: number | undefined): number {
  const value = port ?? 0;
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new RangeError("port must be an integer between 0 and 65535");
  }
  return value;
}

/** Reject DNS-rebinding style requests that arrive with a foreign Host. */
function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined || host === "") return true;
  let name = host.trim().toLowerCase();
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    if (end === -1) return false;
    name = name.slice(1, end);
  } else {
    const colon = name.indexOf(":");
    if (colon !== -1) name = name.slice(0, colon);
  }
  return name === "127.0.0.1" || name === "::1";
}

function isInsideRoot(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function findArtifact(root: string, limits: ScanLimits, path: string): ScannedArtifact | null {
  return scanArtifacts(root, limits).find((artifact) => artifact.path === path) ?? null;
}

function readArtifact(root: string, artifact: ScannedArtifact): ArtifactRead {
  const absolute = resolve(root, artifact.path);
  if (!isInsideRoot(root, absolute)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(readFileSync(absolute, "utf8")) as unknown };
  } catch {
    return { ok: false };
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extraHeaders,
  });
  response.end(payload);
}

function sendHtml(response: ServerResponse, html: string): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  response.end(html);
}

function sendPathError(response: ServerResponse, resolution: Extract<PathResolution, { ok: false }>): void {
  sendJson(response, resolution.reason === "missing" ? 400 : 403, errorPayload(resolution.error, resolution.message));
}

function respondArtifacts(response: ServerResponse, context: HandlerContext): void {
  const inventory = buildInventory(context.root, context.limits);
  sendJson(response, 200, {
    ok: true,
    root: inventory.root,
    counts: inventory.counts,
    artifacts: inventory.artifacts,
  });
}

function respondArtifact(response: ServerResponse, url: URL, context: HandlerContext): void {
  const resolution = resolveArtifactPath(url.searchParams.get("path"));
  if (!resolution.ok) {
    sendPathError(response, resolution);
    return;
  }
  const artifact = findArtifact(context.root, context.limits, resolution.path);
  if (artifact === null) {
    sendJson(response, 404, errorPayload("not_found", "No recognized Lab artifact at that path."));
    return;
  }
  const read = readArtifact(context.root, artifact);
  if (!read.ok) {
    sendJson(response, 404, errorPayload("not_found", "The artifact could not be read as JSON."));
    return;
  }
  sendJson(response, 200, read.value);
}

function verifyBundle(value: unknown, context: HandlerContext): CampaignVerificationResult {
  return verifyCampaignBundle(value, {
    allowUnsigned: true,
    ...(context.verificationKeys.hmacKey !== undefined ? { hmacKey: context.verificationKeys.hmacKey } : {}),
    ...(context.verificationKeys.publicKey !== undefined ? { publicKey: context.verificationKeys.publicKey } : {}),
  });
}

function respondEvidence(response: ServerResponse, url: URL, context: HandlerContext): void {
  const resolution = resolveArtifactPath(url.searchParams.get("path"));
  if (!resolution.ok) {
    sendPathError(response, resolution);
    return;
  }
  const artifact = findArtifact(context.root, context.limits, resolution.path);
  if (artifact === null || artifact.category !== "campaign-bundle") {
    sendJson(response, 404, errorPayload("not_found", "No campaign evidence bundle at that path."));
    return;
  }
  const read = readArtifact(context.root, artifact);
  if (!read.ok) {
    sendJson(response, 404, errorPayload("not_found", "The campaign evidence bundle could not be read as JSON."));
    return;
  }
  const verification = verifyBundle(read.value, context);
  sendJson(response, 200, {
    ok: true,
    path: resolution.path,
    verified: verification.ok,
    trust: verification.trust,
    errors: verification.errors,
  });
}

function respondReport(response: ServerResponse, url: URL, context: HandlerContext): void {
  const resolution = resolveArtifactPath(url.searchParams.get("path"));
  if (!resolution.ok) {
    sendPathError(response, resolution);
    return;
  }
  const artifact = findArtifact(context.root, context.limits, resolution.path);
  if (artifact === null) {
    sendJson(response, 404, errorPayload("not_found", "No recognized Lab artifact at that path."));
    return;
  }
  const read = readArtifact(context.root, artifact);
  if (!read.ok) {
    sendJson(response, 404, errorPayload("not_found", "The artifact could not be read as JSON."));
    return;
  }
  const verification = artifact.category === "campaign-bundle" ? verifyBundle(read.value, context) : null;
  const report = buildReportView(artifact, read.value, verification);
  sendJson(response, 200, {
    ok: true,
    path: artifact.path,
    category: artifact.category,
    schema: artifact.schema,
    report,
  });
}

function route(request: IncomingMessage, response: ServerResponse, context: HandlerContext): void {
  if (!isLoopbackHostHeader(request.headers.host)) {
    sendJson(response, 403, errorPayload("forbidden_host", "The Lab console only answers requests addressed to loopback."));
    return;
  }
  if (request.method !== "GET") {
    sendJson(response, 405, errorPayload("method_not_allowed", "Only GET is supported."), { allow: "GET" });
    return;
  }

  let url: URL;
  try {
    url = new URL(request.url ?? "/", "http://127.0.0.1");
  } catch {
    sendJson(response, 400, errorPayload("bad_request", "Malformed request URL."));
    return;
  }
  switch (url.pathname) {
    case "/":
      sendHtml(response, renderConsolePage());
      return;
    case "/api/health":
      sendJson(response, 200, { ok: true, name: CONSOLE_NAME, version: CONSOLE_VERSION });
      return;
    case "/api/artifacts":
      respondArtifacts(response, context);
      return;
    case "/api/artifact":
      respondArtifact(response, url, context);
      return;
    case "/api/evidence":
      respondEvidence(response, url, context);
      return;
    case "/api/report":
      respondReport(response, url, context);
      return;
    default:
      sendJson(response, 404, errorPayload("not_found", `Unknown route: ${url.pathname}`));
  }
}

function listen(server: Server, host: LoopbackHost, port: number): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (error: Error): void => {
      server.removeListener("listening", onListening);
      rejectPromise(error);
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      resolvePromise();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!server.listening) {
      resolvePromise();
      return;
    }
    server.close((error) => {
      if (error) rejectPromise(error);
      else resolvePromise();
    });
    server.closeAllConnections();
  });
}

/**
 * Create and start the console server. Resolves once the socket is listening,
 * so `url` always carries the real port (including when port 0 was requested).
 */
export async function createConsoleServer(options: ConsoleServerOptions): Promise<ConsoleServer> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("options must be an object");
  }
  if (typeof options.root !== "string" || options.root.trim() === "") {
    throw new TypeError("root must be a non-empty string");
  }
  const root = resolve(options.root);
  if (!statSync(root).isDirectory()) {
    throw new Error(`root is not a directory: ${root}`);
  }
  const host = normalizeHost(options.host);
  const port = normalizePort(options.port);
  // Validate limits eagerly so a bad value fails at startup, not on first request.
  resolveScanLimits({ maxDepth: options.maxDepth, maxFileBytes: options.maxFileBytes });

  const verificationKeys = options.verificationKeys ?? {};
  if (typeof verificationKeys !== "object" || verificationKeys === null) {
    throw new TypeError("verificationKeys must be an object");
  }
  for (const [name, value] of [["hmacKey", verificationKeys.hmacKey], ["publicKey", verificationKeys.publicKey]] as const) {
    if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
      throw new TypeError(`verificationKeys.${name} must be a non-empty string`);
    }
  }

  const context: HandlerContext = {
    root,
    limits: { maxDepth: options.maxDepth, maxFileBytes: options.maxFileBytes },
    verificationKeys: { ...verificationKeys },
  };
  const server = createServer((request, response) => {
    try {
      route(request, response, context);
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, 500, errorPayload("internal_error", error instanceof Error ? error.message : "Unexpected error"));
      } else {
        response.destroy();
      }
    }
  });

  await listen(server, host, port);
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    throw new Error("The console server did not report a TCP address.");
  }
  const url = host.includes(":") ? `http://[${host}]:${address.port}` : `http://${host}:${address.port}`;
  return { server, url, close: () => closeServer(server) };
}
