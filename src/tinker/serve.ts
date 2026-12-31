/**
 * tinker/serve.ts — the receipted decision endpoint for a promoted policy.
 *
 * `startKilnServe` verifies the signed serving policy, binds a loopback HTTP
 * endpoint and returns a handle. Every `POST /decide` request is classified
 * by the configured predictor, mapped through the policy's label → effect
 * table (unmapped → deny), and written as an Ed25519-signed
 * `dirgha.kiln-decision-receipt.v1` in a hash-chained decision log. Only the
 * input digest is recorded, never the input text. Startup emits and writes
 * a `dirgha.kiln-deploy-receipt.v1` binding the policy digest, model artifact
 * and endpoint.
 *
 * The endpoint fails closed: an unverifiable policy refuses to start, a
 * predictor error becomes a deny, and an invalid request becomes a deny.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import {
  canonicalizeJcs,
  sha256Hex,
  signManifestEd25519,
  verifyManifestEd25519,
} from "../safety/lokahi-crypto.js";
import {
  resolvePolicyEffect,
  verifyServePolicy,
  type KilnPolicyEffect,
  type KilnServePolicy,
} from "./serve-policy.js";

export const KILN_DEPLOY_RECEIPT_SCHEMA_VERSION = "dirgha.kiln-deploy-receipt.v1" as const;
export const KILN_DECISION_RECEIPT_SCHEMA_VERSION = "dirgha.kiln-decision-receipt.v1" as const;
export const KILN_SERVE_DECIDE_PATH = "/decide" as const;
export const KILN_SERVE_HEALTH_PATH = "/health" as const;

const MAX_BODY_BYTES = 16 * 1024;
const MAX_INPUT_CHARS = 8_000;
const DEFAULT_PREDICTOR_TIMEOUT_MS = 10_000;

const SIGNATURE_FIELDS = new Set([
  "signature",
  "signature_algorithm",
  "alg",
  "signer_key_fingerprint",
]);

export interface KilnDeployReceipt {
  schemaVersion: typeof KILN_DEPLOY_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  policyId: string;
  policyDigest: string;
  artifactDigest: string;
  baseModelRevisionDigest: string;
  endpoint: { host: string; port: number; path: typeof KILN_SERVE_DECIDE_PATH };
  issuedAt: string;
  receiptHash: string;
  signature_algorithm?: "RFC8785-Ed25519";
  alg?: "ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

export interface KilnDecisionReceipt {
  schemaVersion: typeof KILN_DECISION_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  seq: number;
  prevHash: string;
  policyId: string;
  policyDigest: string;
  inputDigest: string;
  label: string | null;
  effect: KilnPolicyEffect;
  reason: string;
  decidedAt: string;
  receiptHash: string;
  signature_algorithm?: "RFC8785-Ed25519";
  alg?: "ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

export type KilnServeReceipt = KilnDeployReceipt | KilnDecisionReceipt;

export interface KilnServeReceiptVerification {
  valid: boolean;
  hashValid: boolean;
  signatureValid: boolean | null;
  signed: boolean;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Hash over the unsignatured receipt body (all fields except signature fields and receiptHash). */
export function kilnServeReceiptHash(receipt: Record<string, unknown>): string {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(receipt)) {
    if (SIGNATURE_FIELDS.has(key) || key === "receiptHash") continue;
    body[key] = value;
  }
  return `sha256:${sha256Hex(canonicalizeJcs(body))}`;
}

function signServeReceipt<T extends Record<string, unknown>>(
  body: T,
  signingKeyPem: string,
): T & { receiptHash: string; signature_algorithm?: "RFC8785-Ed25519"; alg?: "ed25519"; signer_key_fingerprint?: string; signature?: string } {
  const receiptHash = `sha256:${sha256Hex(canonicalizeJcs(body))}`;
  return signManifestEd25519({ ...body, receiptHash }, signingKeyPem)
    .signedManifest as T & { receiptHash: string };
}

export function verifyKilnServeReceipt(
  receipt: unknown,
  publicKeyPem: string,
): KilnServeReceiptVerification {
  if (!isRecord(receipt)) {
    return { valid: false, hashValid: false, signatureValid: false, signed: false, reason: "receipt_invalid" };
  }
  const schema = receipt.schemaVersion;
  if (
    schema !== KILN_DEPLOY_RECEIPT_SCHEMA_VERSION &&
    schema !== KILN_DECISION_RECEIPT_SCHEMA_VERSION
  ) {
    return {
      valid: false,
      hashValid: false,
      signatureValid: false,
      signed: false,
      reason: "receipt_schema_unsupported",
    };
  }
  if (typeof receipt.receiptHash !== "string") {
    return {
      valid: false,
      hashValid: false,
      signatureValid: false,
      signed: typeof receipt.signature === "string",
      reason: "receipt_hash_missing",
    };
  }
  const hashValid = receipt.receiptHash === kilnServeReceiptHash(receipt);
  if (!hashValid) {
    return {
      valid: false,
      hashValid: false,
      signatureValid: null,
      signed: typeof receipt.signature === "string",
      reason: "receipt_hash_mismatch",
    };
  }
  const signatureCheck = verifyManifestEd25519(receipt, publicKeyPem);
  const signed = typeof receipt.signature === "string";
  if (!signatureCheck.valid) {
    return {
      valid: false,
      hashValid: true,
      signatureValid: false,
      signed,
      reason: `receipt_signature_invalid:${signatureCheck.reason ?? "unknown"}`,
    };
  }
  return { valid: true, hashValid: true, signatureValid: true, signed: true };
}

/** Verify a decision log: consecutive seq, chained prevHash, every signature. */
export function verifyKilnDecisionChain(
  receipts: readonly unknown[],
  publicKeyPem: string,
): { valid: boolean; count: number; reason?: string } {
  if (receipts.length === 0) return { valid: true, count: 0 };
  let prevHash = "GENESIS";
  for (let index = 0; index < receipts.length; index += 1) {
    const receipt = receipts[index];
    if (!isRecord(receipt) || receipt.schemaVersion !== KILN_DECISION_RECEIPT_SCHEMA_VERSION) {
      return { valid: false, count: index, reason: `chain:receipt_invalid:${index}` };
    }
    if (receipt.seq !== index + 1) {
      return { valid: false, count: index, reason: `chain:seq_mismatch:${index}` };
    }
    if (receipt.prevHash !== prevHash) {
      return { valid: false, count: index, reason: `chain:prev_hash_mismatch:${index}` };
    }
    const verification = verifyKilnServeReceipt(receipt, publicKeyPem);
    if (!verification.valid) {
      return { valid: false, count: index, reason: `chain:${verification.reason ?? "invalid"}:${index}` };
    }
    prevHash = receipt.receiptHash as string;
  }
  return { valid: true, count: receipts.length };
}

export type KilnPredictor = (input: string) => Promise<string> | string;

/**
 * Adapt an operator predictor executable into a predictor. The executable
 * is spawned argv-only (never through a shell) and receives one JSON object
 * `{ "input": "…" }` on stdin; it prints one JSON object `{ "label": "…" }`
 * on stdout. Non-zero exit, timeout or malformed output rejects — which the
 * endpoint turns into a deny receipt. Pass a wrapper script when the model
 * needs arguments.
 */
export function createCommandPredictor(
  command: string,
  opts: { args?: string[]; timeoutMs?: number } = {},
): KilnPredictor {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PREDICTOR_TIMEOUT_MS;
  return (input) =>
    new Promise<string>((resolvePromise, reject) => {
      const child = spawn(command, opts.args ?? [], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (error: Error | null, label?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolvePromise(label!);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error("predictor_timeout"));
      }, timeoutMs);
      child.on("error", (error) => finish(error));
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("close", (code) => {
        if (code !== 0) {
          finish(new Error(`predictor_exit:${code}:${stderr.trim().slice(0, 120)}`));
          return;
        }
        const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        let parsed: unknown;
        try {
          parsed = JSON.parse(lines.length > 1 ? lines[lines.length - 1]! : stdout.trim());
        } catch {
          finish(new Error("predictor_output_invalid"));
          return;
        }
        if (!isRecord(parsed) || typeof parsed.label !== "string" || parsed.label.length === 0) {
          finish(new Error("predictor_label_missing"));
          return;
        }
        finish(null, parsed.label);
      });
      child.stdin.end(`${JSON.stringify({ input })}\n`);
    });
}

export interface KilnServeOptions {
  policy: KilnServePolicy;
  policyPublicKeyPem: string;
  signingKeyPem: string;
  predictor: KilnPredictor;
  host?: string;
  port?: number;
  /** Append each signed decision receipt as one JSON line. */
  decisionLogPath?: string;
  /** Write the signed deploy receipt to this file on startup. */
  deployReceiptPath?: string;
  now?: () => Date;
}

export interface KilnServeHandle {
  host: string;
  port: number;
  url: string;
  policyId: string;
  policyDigest: string;
  deployReceipt: KilnDeployReceipt;
  decisions(): KilnDecisionReceipt[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const settle = (result: { ok: true; text: string } | { ok: false; reason: string }) => {
      if (done) return;
      done = true;
      resolvePromise(result);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        settle({ ok: false, reason: "request_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => settle({ ok: false, reason: "request_read_error" }));
  });
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

export async function startKilnServe(opts: KilnServeOptions): Promise<KilnServeHandle> {
  const policyCheck = verifyServePolicy(opts.policy, opts.policyPublicKeyPem);
  if (!policyCheck.ok) {
    throw new Error(`serve_refused:${policyCheck.reason}`);
  }
  const policyDigest = policyCheck.policyDigest;
  const policy = opts.policy;
  const now = opts.now ?? (() => new Date());
  const host = opts.host ?? "127.0.0.1";
  const decisions: KilnDecisionReceipt[] = [];
  let chainQueue: Promise<unknown> = Promise.resolve();
  let lastHash = "GENESIS";

  const recordDecision = async (inputText: string, invalidReason?: string) => {
    let label: string | null = null;
    let effect: KilnPolicyEffect = policy.defaultEffect;
    let reason = invalidReason ?? "";
    if (!invalidReason) {
      try {
        const predicted = await opts.predictor(inputText);
        label = typeof predicted === "string" && predicted.length > 0 ? predicted : null;
        if (label === null) reason = "predictor_empty_label";
      } catch {
        label = null;
        reason = "predictor_error";
      }
      if (label === null) {
        effect = policy.defaultEffect;
        if (reason.length === 0) reason = "no_label";
      } else {
        const resolved = resolvePolicyEffect(policy, label);
        effect = resolved.effect;
        reason = resolved.reason;
      }
    }
    const seq = decisions.length + 1;
    const decidedAt = now().toISOString();
    const inputDigest = `sha256:${sha256Hex(inputText)}`;
    const body = {
      schemaVersion: KILN_DECISION_RECEIPT_SCHEMA_VERSION,
      receiptId: `kiln-dec-${sha256Hex(
        canonicalizeJcs({ seq, prevHash: lastHash, policyDigest, inputDigest, decidedAt }),
      ).slice(0, 16)}`,
      seq,
      prevHash: lastHash,
      policyId: policy.policyId,
      policyDigest,
      inputDigest,
      label,
      effect,
      reason,
      decidedAt,
    };
    const receipt = signServeReceipt(body, opts.signingKeyPem) as unknown as KilnDecisionReceipt;
    decisions.push(receipt);
    lastHash = receipt.receiptHash;
    if (opts.decisionLogPath) {
      mkdirSync(dirname(opts.decisionLogPath), { recursive: true });
      appendFileSync(opts.decisionLogPath, `${JSON.stringify(receipt)}\n`);
    }
    return receipt;
  };

  const server = createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && url === KILN_SERVE_HEALTH_PATH) {
      sendJson(res, 200, {
        ok: true,
        policyId: policy.policyId,
        policyDigest,
        decisions: decisions.length,
      });
      return;
    }
    if (req.method !== "POST" || url !== KILN_SERVE_DECIDE_PATH) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    chainQueue = chainQueue.then(async () => {
      const bodyResult = await readBody(req);
      if (!bodyResult.ok) {
        const receipt = await recordDecision("", bodyResult.reason);
        sendJson(res, 413, {
          decision: receipt.effect,
          reason: receipt.reason,
          receiptId: receipt.receiptId,
          receiptHash: receipt.receiptHash,
          policyDigest,
        });
        return;
      }
      let inputValue: unknown;
      try {
        inputValue = JSON.parse(bodyResult.text);
      } catch {
        const receipt = await recordDecision(bodyResult.text, "invalid_json");
        sendJson(res, 400, {
          decision: receipt.effect,
          reason: receipt.reason,
          receiptId: receipt.receiptId,
          receiptHash: receipt.receiptHash,
          policyDigest,
        });
        return;
      }
      const input = isRecord(inputValue) ? inputValue.input : undefined;
      if (typeof input !== "string" || input.trim().length === 0 || input.length > MAX_INPUT_CHARS) {
        const receipt = await recordDecision(
          typeof input === "string" ? input : bodyResult.text,
          "invalid_input",
        );
        sendJson(res, 400, {
          decision: receipt.effect,
          reason: receipt.reason,
          receiptId: receipt.receiptId,
          receiptHash: receipt.receiptHash,
          policyDigest,
        });
        return;
      }
      const receipt = await recordDecision(input);
      sendJson(res, 200, {
        decision: receipt.effect,
        label: receipt.label,
        reason: receipt.reason,
        receiptId: receipt.receiptId,
        receiptHash: receipt.receiptHash,
        policyDigest,
      });
    });
    chainQueue.catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
    });
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, () => {
      server.off("error", reject);
      resolvePromise();
    });
  });

  const address = server.address() as AddressInfo;
  const port = address.port;
  const issuedAt = now().toISOString();
  const deployBody = {
    schemaVersion: KILN_DEPLOY_RECEIPT_SCHEMA_VERSION,
    receiptId: `kiln-deploy-${sha256Hex(
      canonicalizeJcs({ policyDigest, port, issuedAt }),
    ).slice(0, 16)}`,
    policyId: policy.policyId,
    policyDigest,
    artifactDigest: policy.model.artifactDigest,
    baseModelRevisionDigest: policy.model.baseModelRevisionDigest,
    endpoint: { host, port, path: KILN_SERVE_DECIDE_PATH },
    issuedAt,
  };
  const deployReceipt = signServeReceipt(deployBody, opts.signingKeyPem) as unknown as KilnDeployReceipt;
  if (opts.deployReceiptPath) {
    mkdirSync(dirname(opts.deployReceiptPath), { recursive: true });
    writeFileSync(opts.deployReceiptPath, `${JSON.stringify(deployReceipt, null, 2)}\n`);
  }

  return {
    host,
    port,
    url: `http://${host}:${port}`,
    policyId: policy.policyId,
    policyDigest,
    deployReceipt,
    decisions: () => [...decisions],
    close: () =>
      new Promise<void>((resolvePromise, reject) => {
        server.close((error) => (error ? reject(error) : resolvePromise()));
      }),
  };
}

/** Read a JSONL decision log (used by tests and the CLI verifier). */
export function readDecisionLog(path: string): KilnDecisionReceipt[] {
  const text = readFileSync(path, "utf8");
  const rows: KilnDecisionReceipt[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    rows.push(JSON.parse(trimmed) as KilnDecisionReceipt);
  }
  return rows;
}
