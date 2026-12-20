/**
 * Shared Spend Authority — local signing key file helpers.
 *
 * A live ledger signs receipts and audit events with an Ed25519 key. The CLI
 * stores the keypair in a 0600 JSON file next to the ledger (or at an
 * explicit path) and never prints the private key.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { generateEd25519Keypair } from "../safety/lokahi-crypto.js";
import { SpendValidationError, type SpendSigner } from "./types.js";
import { isNonEmptyString, isRecord } from "./policy.js";
import { publicKeyPemFromPrivate } from "./crypto.js";

export interface SpendKeyFile {
  version: 1;
  kid: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export function createSpendKeyFile(kid = "spend-key-1"): SpendKeyFile {
  if (!isNonEmptyString(kid)) {
    throw new SpendValidationError("INVALID_KID", "kid must be a non-empty string");
  }
  const pair = generateEd25519Keypair();
  return {
    version: 1,
    kid,
    publicKeyPem: pair.publicKeyPem,
    privateKeyPem: pair.privateKeyPem,
  };
}

export function spendKeyPathForDb(dbPath: string): string {
  return `${resolve(dbPath)}.key.json`;
}

export function signerFromKeyFile(key: SpendKeyFile): SpendSigner {
  return {
    privateKeyPem: key.privateKeyPem,
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
  };
}

function parseKeyFile(text: string, path: string): SpendKeyFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SpendValidationError("INVALID_KEY_FILE", `${path} is not valid JSON`);
  }
  if (!isRecord(parsed) || !isNonEmptyString(parsed.privateKeyPem) || !isNonEmptyString(parsed.kid)) {
    throw new SpendValidationError("INVALID_KEY_FILE", `${path} is not a spend key file`);
  }
  let publicKeyPem: string;
  try {
    publicKeyPem = isNonEmptyString(parsed.publicKeyPem)
      ? parsed.publicKeyPem
      : publicKeyPemFromPrivate(parsed.privateKeyPem);
  } catch (error) {
    throw new SpendValidationError(
      "INVALID_KEY_FILE",
      `${path} private key is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    version: 1,
    kid: parsed.kid,
    publicKeyPem,
    privateKeyPem: parsed.privateKeyPem,
  };
}

export async function readSpendKeyFile(path: string): Promise<SpendKeyFile> {
  const resolved = resolve(path);
  let text: string;
  try {
    text = await readFile(resolved, "utf8");
  } catch (error) {
    throw new SpendValidationError(
      "KEY_FILE_MISSING",
      `cannot read spend key file ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseKeyFile(text, resolved);
}

export async function loadOrCreateSpendKey(
  path: string,
  kid = "spend-key-1",
): Promise<{ key: SpendKeyFile; created: boolean; path: string }> {
  const resolved = resolve(path);
  if (existsSync(resolved)) {
    return { key: await readSpendKeyFile(resolved), created: false, path: resolved };
  }
  const key = createSpendKeyFile(kid);
  await mkdir(dirname(resolved), { recursive: true, mode: 0o700 });
  await writeFile(resolved, `${JSON.stringify(key, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return { key, created: true, path: resolved };
}

/**
 * Read a trusted Ed25519 public key for offline verification. Accepts either
 * a PEM public key file or a spend key JSON file.
 */
export async function readPublicKeyPem(path: string): Promise<string> {
  const resolved = resolve(path);
  let text: string;
  try {
    text = await readFile(resolved, "utf8");
  } catch (error) {
    throw new SpendValidationError(
      "PUBLIC_KEY_MISSING",
      `cannot read public key ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (text.trimStart().startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SpendValidationError("INVALID_PUBLIC_KEY", `${resolved} is not valid JSON`);
    }
    if (!isRecord(parsed) || !isNonEmptyString(parsed.publicKeyPem)) {
      throw new SpendValidationError("INVALID_PUBLIC_KEY", `${resolved} has no publicKeyPem`);
    }
    return parsed.publicKeyPem;
  }
  if (!text.includes("BEGIN PUBLIC KEY")) {
    throw new SpendValidationError("INVALID_PUBLIC_KEY", `${resolved} is not a public key PEM`);
  }
  return text;
}
