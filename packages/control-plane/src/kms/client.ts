/**
 * Minimal AWS KMS client (JSON 1.1 protocol) for envelope-key operations.
 *
 * Only three operations are needed: `Encrypt` (wrap the master key under the
 * KMS CMK), `Decrypt` (unwrap it at startup) and `ReEncrypt` (rotate the KEK
 * without exposing the plaintext to the caller). Requests are signed with
 * SigV4 when access-key credentials are configured; a deployment that talks to
 * a local KMS proxy without credentials can omit them.
 *
 * No third-party dependency: SigV4 is HMAC-SHA256 over the canonical request,
 * built with `node:crypto`.
 */

import { createHash, createHmac } from "node:crypto";
import type { KmsConfig } from "./config.ts";

export class KmsError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly retryable: boolean;

  constructor(message: string, options: { status?: number | null; code?: string; retryable?: boolean } = {}) {
    super(message);
    this.name = "KmsError";
    this.status = options.status ?? null;
    this.code = options.code ?? "kms_error";
    this.retryable = options.retryable ?? false;
  }
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function amzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

export interface SigV4Input {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | null;
  now?: Date;
}

/** Sign a request in place with AWS Signature Version 4 and return the headers. */
export function signAwsV4(input: SigV4Input): Record<string, string> {
  const { amzDate: stamp, dateStamp } = amzDate(input.now ?? new Date());
  const headers: Record<string, string> = {
    ...input.headers,
    host: input.url.host,
    "x-amz-date": stamp,
  };
  if (input.sessionToken) headers["x-amz-security-token"] = input.sessionToken;

  const lower = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value.trim().replace(/\s+/g, " ")]),
  );
  const signedHeaderNames = Object.keys(lower).sort();
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${lower[name]}\n`).join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.url.pathname || "/",
    input.url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    sha256Hex(input.body),
  ].join("\n");
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export interface KmsEncryptResult {
  ciphertextBlob: Buffer;
  keyId: string;
}

export interface KmsDecryptResult {
  plaintext: Buffer;
  keyId: string;
}

export class KmsClient {
  private readonly config: KmsConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: KmsConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  get keyId(): string {
    return this.config.keyId;
  }

  private async call<T>(operation: string, payload: Record<string, unknown>): Promise<T> {
    const url = new URL(this.config.endpoint);
    const body = JSON.stringify(payload);
    const baseHeaders: Record<string, string> = {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": `TrentService.${operation}`,
    };
    const headers =
      this.config.accessKeyId && this.config.secretAccessKey
        ? signAwsV4({
            method: "POST",
            url,
            headers: baseHeaders,
            body,
            region: this.config.region,
            service: "kms",
            accessKeyId: this.config.accessKeyId,
            secretAccessKey: this.config.secretAccessKey,
            sessionToken: this.config.sessionToken,
          })
        : baseHeaders;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new KmsError(`KMS ${operation} request failed: ${message}`, {
        code: "kms_unreachable",
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text.length > 0) {
      try {
        const value: unknown = JSON.parse(text);
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
        }
      } catch {
        parsed = {};
      }
    }
    if (!response.ok) {
      const type = typeof parsed.__type === "string" ? parsed.__type : `http_${response.status}`;
      const message =
        typeof parsed.message === "string" ? parsed.message : `KMS ${operation} returned HTTP ${response.status}`;
      throw new KmsError(message, {
        status: response.status,
        code: type.split("#").pop() ?? type,
        retryable: response.status >= 500 || response.status === 429,
      });
    }
    return parsed as T;
  }

  async encrypt(plaintext: Buffer, encryptionContext: Record<string, string> = {}): Promise<KmsEncryptResult> {
    const result = await this.call<{ CiphertextBlob?: string; KeyId?: string }>("Encrypt", {
      KeyId: this.config.keyId,
      Plaintext: plaintext.toString("base64"),
      ...(Object.keys(encryptionContext).length > 0 ? { EncryptionContext: encryptionContext } : {}),
    });
    if (typeof result.CiphertextBlob !== "string" || result.CiphertextBlob.length === 0) {
      throw new KmsError("KMS Encrypt returned no CiphertextBlob", { code: "kms_malformed_response" });
    }
    return {
      ciphertextBlob: Buffer.from(result.CiphertextBlob, "base64"),
      keyId: typeof result.KeyId === "string" ? result.KeyId : this.config.keyId,
    };
  }

  async decrypt(ciphertextBlob: Buffer, encryptionContext: Record<string, string> = {}): Promise<KmsDecryptResult> {
    const result = await this.call<{ Plaintext?: string; KeyId?: string }>("Decrypt", {
      CiphertextBlob: ciphertextBlob.toString("base64"),
      ...(Object.keys(encryptionContext).length > 0 ? { EncryptionContext: encryptionContext } : {}),
    });
    if (typeof result.Plaintext !== "string" || result.Plaintext.length === 0) {
      throw new KmsError("KMS Decrypt returned no Plaintext", { code: "kms_malformed_response" });
    }
    return {
      plaintext: Buffer.from(result.Plaintext, "base64"),
      keyId: typeof result.KeyId === "string" ? result.KeyId : this.config.keyId,
    };
  }

  async reEncrypt(
    ciphertextBlob: Buffer,
    destinationKeyId: string,
    encryptionContext: Record<string, string> = {},
  ): Promise<KmsEncryptResult> {
    const context = Object.keys(encryptionContext).length > 0 ? encryptionContext : undefined;
    const result = await this.call<{ CiphertextBlob?: string; KeyId?: string }>("ReEncrypt", {
      CiphertextBlob: ciphertextBlob.toString("base64"),
      DestinationKeyId: destinationKeyId,
      ...(context ? { SourceEncryptionContext: context, DestinationEncryptionContext: context } : {}),
    });
    if (typeof result.CiphertextBlob !== "string" || result.CiphertextBlob.length === 0) {
      throw new KmsError("KMS ReEncrypt returned no CiphertextBlob", { code: "kms_malformed_response" });
    }
    return {
      ciphertextBlob: Buffer.from(result.CiphertextBlob, "base64"),
      keyId: typeof result.KeyId === "string" ? result.KeyId : destinationKeyId,
    };
  }
}

export function createKmsClient(config: KmsConfig, fetchImpl: typeof fetch = fetch): KmsClient {
  return new KmsClient(config, fetchImpl);
}
