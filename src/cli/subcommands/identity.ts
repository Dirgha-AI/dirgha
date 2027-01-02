/**
 * `dirgha identity <show|list|create|import|export|verify|rotate|revoke|attest>`
 * — Dirgha ID local identity commands.
 *
 * State lives under `$DIRGHA_IDENTITY_DIR` or `~/.dirgha/identity/`:
 *   trust-store.json   shared `dirgha.trust-store/v1` trust store
 *   private-keys.json  local Ed25519 seeds (0600; never printed by show/list)
 *   documents.json     signed `dirgha.identity.document/v1` documents
 *
 * All commands support `--json` with the standard `{ok,data}` / `{ok,error}`
 * envelope. `verify` emits the verification result in `data` and exits 1 when
 * verification fails. `attest` reports an honest unavailable state when no
 * hardware attestation provider is configured.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { emitJson, fail, ok, type JsonErrorCode } from "../json.js";
import {
  TrustStore,
  TrustStoreError,
  buildIdentityKeyRecord,
  defaultAttestationHook,
  encodeEd25519DidKey,
  exportIdentityKey,
  generateIdentityKeypair,
  importIdentityKey,
  keyFingerprint,
  signIdentityDocument,
  verifyIdentityDocument,
  type IdentityDocument,
  type IdentityKeyRecord,
  type TrustedKey,
} from "../../identity/index.js";

const HELP = `usage: dirgha identity <command> [options]

Commands:
  show [--json]
      Show the current active identity (DID, key id, fingerprint, document,
      attestation availability). Honest absent state when none exists.
  list [--json]
      List every key in the trust store with status and validity window.
  create [--key-id <id>] [--json]
      Generate an Ed25519 key, add it to the trust store and sign an identity
      document. The private seed is stored locally with mode 0600.
  import --file <path|-> [--json]
      Import a key bundle or an identity document (+ optional private key).
  export [--key-id <id|did>] [--private] [--out <path>] [--json]
      Export a key bundle. --private includes the seed (warning on stderr).
  verify [--file <path|->] [--json]
      Offline-verify an identity document (default: the current one) against
      the local trust store. Exits 1 when verification fails.
  rotate [--reason <text>] [--json]
      Retire the current active key, generate a successor, record the rotation
      chain entry and sign a new identity document.
  revoke <key-id|did> [--reason <text>] [--json]
  revoke --all [--reason <text>] [--json]
      Mark key(s) revoked; revoked keys stay listed so verification fails with
      a named reason.
  attest [--key-id <id>] [--json]
      Query the hardware attestation hook. Reports an honest unavailable state
      when no provider is configured.
  help, --help, -h
      Show this help.

Options:
  --json           Emit one machine-readable JSON envelope line.
  --key-id <id>    Select a key id (or did:key for export/revoke/attest).
  --file <path>    Input file for import/verify; '-' reads stdin.
  --out <path>     Write exported bundle to a file (mode 0600).
  --private        Include private key material in export.
  --all            Revoke every active key.
  --reason <text>  Reason recorded with rotate/revoke.
`;

interface ParsedArgs {
  command?: string;
  json: boolean;
  help: boolean;
  file?: string;
  keyId?: string;
  reason?: string;
  out?: string;
  includePrivate: boolean;
  all: boolean;
  positionals: string[];
  errors: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    json: false,
    help: false,
    includePrivate: false,
    all: false,
    positionals: [],
    errors: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--private") {
      parsed.includePrivate = true;
      continue;
    }
    if (arg === "--all") {
      parsed.all = true;
      continue;
    }
    const takeValue = (flag: string): string | undefined => {
      const eq = arg.indexOf("=");
      if (eq >= 0) return arg.slice(eq + 1);
      const value = argv[++index];
      if (value === undefined) parsed.errors.push(`${flag} requires a value`);
      return value;
    };
    if (arg === "--file" || arg.startsWith("--file=")) {
      parsed.file = takeValue("--file");
      continue;
    }
    if (arg === "--key-id" || arg.startsWith("--key-id=")) {
      parsed.keyId = takeValue("--key-id");
      continue;
    }
    if (arg === "--reason" || arg.startsWith("--reason=")) {
      parsed.reason = takeValue("--reason");
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=")) {
      parsed.out = takeValue("--out");
      continue;
    }
    if (arg.startsWith("--")) {
      parsed.errors.push(`unknown option: ${arg}`);
      continue;
    }
    if (parsed.command === undefined) parsed.command = arg;
    else parsed.positionals.push(arg);
  }
  return parsed;
}

function identityDir(): string {
  return process.env.DIRGHA_IDENTITY_DIR ?? join(homedir(), ".dirgha", "identity");
}

function paths(): { dir: string; trustStore: string; privateKeys: string; documents: string } {
  const dir = identityDir();
  return {
    dir,
    trustStore: join(dir, "trust-store.json"),
    privateKeys: join(dir, "private-keys.json"),
    documents: join(dir, "documents.json"),
  };
}

interface PrivateKeyFile {
  schema: "dirgha.identity.private-keys/v1";
  keys: Record<string, { private_key: string; created_at: string }>;
}

interface DocumentsFile {
  schema: "dirgha.identity.documents/v1";
  documents: Record<string, IdentityDocument>;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function loadTrustStore(path: string): Promise<TrustStore> {
  try {
    return await TrustStore.load(path);
  } catch (error) {
    if (error instanceof TrustStoreError && error.code === "store_not_found") {
      return new TrustStore();
    }
    throw error;
  }
}

async function loadPrivateKeys(path: string): Promise<PrivateKeyFile> {
  if (!existsSync(path)) {
    return { schema: "dirgha.identity.private-keys/v1", keys: {} };
  }
  const raw = JSON.parse(await readFile(path, "utf8")) as Partial<PrivateKeyFile>;
  if (raw.schema !== "dirgha.identity.private-keys/v1" || typeof raw.keys !== "object" || raw.keys === null) {
    throw new Error("invalid private-keys.json schema");
  }
  return { schema: "dirgha.identity.private-keys/v1", keys: raw.keys };
}

async function savePrivateKey(
  path: string,
  keyId: string,
  seedBase64: string,
  createdAt: string,
): Promise<PrivateKeyFile> {
  const file = await loadPrivateKeys(path);
  file.keys[keyId] = { private_key: seedBase64, created_at: createdAt };
  await writeJsonAtomic(path, file);
  return file;
}

async function loadDocuments(path: string): Promise<DocumentsFile> {
  if (!existsSync(path)) {
    return { schema: "dirgha.identity.documents/v1", documents: {} };
  }
  const raw = JSON.parse(await readFile(path, "utf8")) as Partial<DocumentsFile>;
  if (raw.schema !== "dirgha.identity.documents/v1" || typeof raw.documents !== "object" || raw.documents === null) {
    throw new Error("invalid documents.json schema");
  }
  return { schema: "dirgha.identity.documents/v1", documents: raw.documents };
}

async function saveDocument(
  path: string,
  document: IdentityDocument,
): Promise<DocumentsFile> {
  const file = await loadDocuments(path);
  file.documents[document.key_id] = document;
  await writeJsonAtomic(path, file);
  return file;
}

async function readInput(path: string): Promise<string> {
  if (path === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  return readFile(path, "utf8");
}

function keySummary(key: TrustedKey): Record<string, unknown> {
  return {
    key_id: key.keyId,
    did: encodeEd25519DidKey(key.publicKey),
    algorithm: key.algorithm,
    public_key: key.publicKeyBase64,
    fingerprint: keyFingerprint(key.publicKey),
    status: key.status,
    ...(key.notBefore !== undefined ? { not_before: key.notBefore } : {}),
    ...(key.notAfter !== undefined ? { not_after: key.notAfter } : {}),
    ...(key.retiredAt !== undefined ? { retired_at: key.retiredAt } : {}),
    ...(key.rotatedTo !== undefined ? { rotated_to: key.rotatedTo } : {}),
    ...(key.rotatedFrom !== undefined ? { rotated_from: key.rotatedFrom } : {}),
    ...(key.revokedAt !== undefined ? { revoked_at: key.revokedAt } : {}),
    ...(key.revocationReason !== undefined ? { revocation_reason: key.revocationReason } : {}),
  };
}

function keyRecordFor(
  key: TrustedKey,
  privateKeys: PrivateKeyFile,
): IdentityKeyRecord {
  const privateEntry = privateKeys.keys[key.keyId];
  const createdAt = privateEntry?.created_at ?? key.notBefore ?? new Date().toISOString();
  return buildIdentityKeyRecord(key.publicKey, {
    keyId: key.keyId,
    createdAt,
    ...(privateEntry ? { privateKey: privateEntry.private_key } : {}),
  });
}

function resolveKey(
  store: TrustStore,
  selector: string | undefined,
): TrustedKey | undefined {
  if (!selector) return store.currentKey();
  if (selector.startsWith("did:key:")) return store.findByDid(selector);
  return store.lookup(selector);
}

function emitFailure(
  json: boolean,
  code: JsonErrorCode,
  message: string,
  exitCode = 1,
  hint?: string,
): number {
  if (json) emitJson(fail(code, message, hint));
  else stderr.write(`${message}\n`);
  return exitCode;
}

function emitSuccess(json: boolean, data: Record<string, unknown>, text: string): number {
  if (json) emitJson(ok(data));
  else stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  return 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runShow(json: boolean): Promise<number> {
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  const current = store.currentKey();
  if (!current) {
    const data = {
      present: false,
      state: "absent",
      trust_store: p.trustStore,
      key_count: store.size,
      attestation: {
        available: false,
        provider: null,
        reason: "no_provider",
        detail:
          "No hardware attestation provider is configured; no identity exists yet.",
      },
    };
    return emitSuccess(
      json,
      data,
      "No Dirgha identity yet. Run `dirgha identity create`.",
    );
  }
  const documents = await loadDocuments(p.documents);
  const document = documents.documents[current.keyId] ?? null;
  const attestation = await defaultAttestationHook.attest(current.publicKey, {
    keyId: current.keyId,
  });
  const summary = keySummary(current);
  const data = {
    present: true,
    state: "active",
    ...summary,
    document,
    trust_store: p.trustStore,
    counts: {
      active: store.activeKeys().length,
      retired: store.retiredKeys().length,
      revoked: store.revokedKeys().length,
    },
    attestation,
  };
  const text = [
    `key_id:      ${current.keyId}`,
    `did:         ${summary.did}`,
    `fingerprint: ${summary.fingerprint}`,
    `status:      ${current.status}`,
    `document:    ${document ? "signed" : "absent"}`,
    `attestation: ${
      attestation.available
        ? `available (${attestation.provider})`
        : `unavailable (${attestation.reason}) — ${attestation.detail}`
    }`,
  ].join("\n");
  return emitSuccess(json, data, text);
}

async function runList(json: boolean): Promise<number> {
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  const keys = store.keys().map(keySummary);
  const data = {
    keys,
    count: keys.length,
    active: store.activeKeys().length,
    retired: store.retiredKeys().length,
    revoked: store.revokedKeys().length,
    trust_store: p.trustStore,
  };
  if (keys.length === 0) return emitSuccess(json, data, "No identities in the trust store.");
  const text = keys
    .map(
      (key) =>
        `${String(key.key_id)}  ${String(key.status).padEnd(7)}  ${String(key.did)}`,
    )
    .join("\n");
  return emitSuccess(json, data, text);
}

async function runCreate(parsed: ParsedArgs): Promise<number> {
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  const keypair = generateIdentityKeypair(
    parsed.keyId ? { keyId: parsed.keyId } : {},
  );
  if (store.has(keypair.keyId)) {
    return emitFailure(parsed.json, "CONFLICT", `key_id already exists: ${keypair.keyId}`);
  }
  store.addKey(keypair.keyId, keypair.publicKey, { notBefore: keypair.createdAt });
  const document = signIdentityDocument({ createdAt: keypair.createdAt }, keypair);
  await savePrivateKey(
    p.privateKeys,
    keypair.keyId,
    keypair.privateKey.toString("base64"),
    keypair.createdAt,
  );
  await saveDocument(p.documents, document);
  await store.save(p.trustStore);
  const attestation = await defaultAttestationHook.attest(keypair.publicKey, {
    keyId: keypair.keyId,
  });
  const data = {
    created: true,
    ...keySummary(store.lookup(keypair.keyId)!),
    private_key_path: p.privateKeys,
    trust_store: p.trustStore,
    document,
    attestation,
  };
  const text = [
    `Created identity ${keypair.keyId}`,
    `did:         ${keypair.did}`,
    `fingerprint: ${keypair.fingerprint}`,
    `private key: ${p.privateKeys} (mode 0600)`,
    `attestation: ${
      attestation.available
        ? `available (${attestation.provider})`
        : `unavailable (${attestation.reason}) — ${attestation.detail}`
    }`,
  ].join("\n");
  return emitSuccess(parsed.json, data, text);
}

async function runImport(parsed: ParsedArgs): Promise<number> {
  if (!parsed.file) {
    return emitFailure(parsed.json, "INVALID_ARGUMENT", "import requires --file <path|->", 2);
  }
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  let raw: unknown;
  try {
    raw = JSON.parse(await readInput(parsed.file));
  } catch (error) {
    return emitFailure(parsed.json, "INVALID_ARGUMENT", `cannot read import JSON: ${errorMessage(error)}`, 2);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return emitFailure(parsed.json, "INVALID_ARGUMENT", "import file must contain a JSON object", 2);
  }
  const obj = raw as Record<string, unknown>;
  let record: IdentityKeyRecord;
  let document: IdentityDocument | null = null;
  try {
    if (obj.identity_document !== undefined) {
      const verification = verifyIdentityDocument(obj.identity_document);
      if (!verification.ok) {
        return emitFailure(
          parsed.json,
          "VERIFICATION_FAILED",
          `imported identity document is invalid: ${verification.errors.join("; ")}`,
          1,
        );
      }
      document = obj.identity_document as IdentityDocument;
      const bundle: Record<string, unknown> = {
        schema: "dirgha.identity.key/v1",
        key_id: document.key_id,
        did: document.id,
        algorithm: "Ed25519",
        public_key: document.public_key,
        created_at: document.created_at,
      };
      if (obj.private_key !== undefined) bundle.private_key = obj.private_key;
      record = importIdentityKey(bundle as Parameters<typeof importIdentityKey>[0]);
    } else {
      record = importIdentityKey(obj as Parameters<typeof importIdentityKey>[0]);
    }
  } catch (error) {
    return emitFailure(parsed.json, "INVALID_ARGUMENT", errorMessage(error), 1);
  }

  const existingById = store.lookup(record.keyId);
  const existingByPub = store.findByPublicKey(record.publicKey);
  let alreadyPresent = false;
  if (existingById) {
    if (!existingById.publicKey.equals(record.publicKey)) {
      return emitFailure(
        parsed.json,
        "CONFLICT",
        `key_id ${record.keyId} already exists with different key material`,
      );
    }
    alreadyPresent = true;
  } else if (existingByPub) {
    alreadyPresent = true;
    // Preserve the existing key_id; the document must reference it to verify.
    if (document && document.key_id !== existingByPub.keyId) {
      return emitFailure(
        parsed.json,
        "CONFLICT",
        `public key already registered under key_id ${existingByPub.keyId}, not ${record.keyId}`,
      );
    }
  } else {
    store.addKey(record.keyId, record.publicKey, { notBefore: record.createdAt });
  }

  if (record.privateKey) {
    await savePrivateKey(
      p.privateKeys,
      record.keyId,
      record.privateKey.toString("base64"),
      record.createdAt,
    );
  }
  if (!document && record.privateKey) {
    document = signIdentityDocument({ createdAt: record.createdAt }, record);
  }
  if (document) await saveDocument(p.documents, document);
  if (!alreadyPresent) await store.save(p.trustStore);
  const data = {
    imported: true,
    already_present: alreadyPresent,
    ...keySummary(store.lookup(record.keyId)!),
    has_private_key: record.privateKey !== undefined,
    document,
    trust_store: p.trustStore,
  };
  const text = [
    `Imported identity ${record.keyId}`,
    `did:         ${record.did}`,
    `fingerprint: ${record.fingerprint}`,
    `private key: ${record.privateKey ? "stored" : "not provided (public only)"}`,
  ].join("\n");
  return emitSuccess(parsed.json, data, text);
}

async function runExport(parsed: ParsedArgs): Promise<number> {
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  const key = resolveKey(store, parsed.keyId);
  if (!key) {
    return emitFailure(
      parsed.json,
      "NOT_FOUND",
      parsed.keyId ? `unknown identity key: ${parsed.keyId}` : "no active identity key",
    );
  }
  const privateKeys = await loadPrivateKeys(p.privateKeys);
  const record = keyRecordFor(key, privateKeys);
  let bundle: ReturnType<typeof exportIdentityKey>;
  try {
    bundle = exportIdentityKey(record, { includePrivate: parsed.includePrivate });
  } catch (error) {
    return emitFailure(parsed.json, "NOT_FOUND", errorMessage(error));
  }
  if (parsed.includePrivate) {
    stderr.write(
      "warning: exporting private key material — protect the output file and never commit it.\n",
    );
  }
  if (parsed.out) {
    await writeJsonAtomic(parsed.out, bundle);
    return emitSuccess(
      parsed.json,
      { exported: true, key_id: key.keyId, did: record.did, out: parsed.out, includes_private_key: parsed.includePrivate },
      `Exported ${key.keyId} to ${parsed.out}`,
    );
  }
  if (parsed.json) {
    emitJson(ok({ key: bundle }));
    return 0;
  }
  stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
  return 0;
}

async function runVerify(parsed: ParsedArgs): Promise<number> {
  const p = paths();
  let document: unknown;
  if (parsed.file) {
    try {
      const raw = JSON.parse(await readInput(parsed.file));
      document =
        raw && typeof raw === "object" && !Array.isArray(raw) && "identity_document" in raw
          ? (raw as Record<string, unknown>).identity_document
          : raw;
    } catch (error) {
      return emitFailure(parsed.json, "INVALID_ARGUMENT", `cannot read document JSON: ${errorMessage(error)}`, 2);
    }
  } else {
    const documents = await loadDocuments(p.documents);
    const store = await loadTrustStore(p.trustStore);
    const current = resolveKey(store, parsed.keyId);
    if (!current) {
      return emitFailure(parsed.json, "NOT_FOUND", "no identity document found; run `dirgha identity create`");
    }
    document = documents.documents[current.keyId];
    if (!document) {
      return emitFailure(parsed.json, "NOT_FOUND", `no identity document stored for ${current.keyId}`);
    }
  }
  const store = existsSync(p.trustStore) ? await loadTrustStore(p.trustStore) : undefined;
  const result = verifyIdentityDocument(document, { trustStore: store });
  if (parsed.json) {
    emitJson(ok(result));
  } else if (result.ok) {
    stdout.write(
      [
        `verified: ${result.did}`,
        `key_id:   ${result.keyId}`,
        `trust:    ${result.trust}`,
      ].join("\n") + "\n",
    );
  } else {
    stderr.write(`verification failed: ${result.errors.join("; ")}\n`);
  }
  return result.ok ? 0 : 1;
}

async function runRotate(parsed: ParsedArgs): Promise<number> {
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  const current = store.currentKey();
  if (!current) {
    return emitFailure(parsed.json, "NOT_FOUND", "no active identity key; run `dirgha identity create`");
  }
  const at = new Date().toISOString();
  const next = generateIdentityKeypair(
    parsed.keyId ? { keyId: parsed.keyId, createdAt: at } : { createdAt: at },
  );
  let rotation: ReturnType<TrustStore["rotate"]>;
  try {
    rotation = store.rotate(current.keyId, next.publicKey, {
      newKeyId: next.keyId,
      at,
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      notBefore: at,
    });
  } catch (error) {
    const code = error instanceof TrustStoreError && error.code === "duplicate_key_id" ? "CONFLICT" : "INVALID_ARGUMENT";
    return emitFailure(parsed.json, code, errorMessage(error));
  }
  const document = signIdentityDocument({ createdAt: at, notBefore: at }, next);
  await savePrivateKey(p.privateKeys, next.keyId, next.privateKey.toString("base64"), at);
  await saveDocument(p.documents, document);
  await store.save(p.trustStore);
  const data = {
    rotated: true,
    from: keySummary(rotation.previous),
    to: keySummary(rotation.next),
    record: {
      from_key_id: rotation.record.fromKeyId,
      to_key_id: rotation.record.toKeyId,
      at: rotation.record.at,
      ...(rotation.record.reason !== undefined ? { reason: rotation.record.reason } : {}),
    },
    document,
    trust_store: p.trustStore,
  };
  const text = [
    `Rotated ${rotation.previous.keyId} -> ${rotation.next.keyId}`,
    `new did: ${encodeEd25519DidKey(rotation.next.publicKey)}`,
  ].join("\n");
  return emitSuccess(parsed.json, data, text);
}

async function runRevoke(parsed: ParsedArgs): Promise<number> {
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  const at = new Date().toISOString();
  if (parsed.all) {
    const targets = store.activeKeys();
    if (targets.length === 0) {
      return emitFailure(parsed.json, "NOT_FOUND", "no active identity key to revoke");
    }
    const revoked = targets.map((key) => {
      const result = store.revoke(key.keyId, {
        at,
        ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      });
      return {
        key: keySummary(result.key),
        record: {
          key_id: result.record.keyId,
          at: result.record.at,
          ...(result.record.reason !== undefined ? { reason: result.record.reason } : {}),
        },
      };
    });
    await store.save(p.trustStore);
    return emitSuccess(
      parsed.json,
      { revoked: true, keys: revoked, count: revoked.length, trust_store: p.trustStore },
      `Revoked ${revoked.length} active key(s).`,
    );
  }
  const selector = parsed.keyId ?? parsed.positionals[0];
  if (!selector) {
    return emitFailure(parsed.json, "INVALID_ARGUMENT", "revoke requires <key-id|did> or --all", 2);
  }
  const key = resolveKey(store, selector);
  if (!key) {
    return emitFailure(parsed.json, "NOT_FOUND", `unknown identity key: ${selector}`);
  }
  try {
    const result = store.revoke(key.keyId, {
      at,
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    });
    await store.save(p.trustStore);
    const data = {
      revoked: true,
      key: keySummary(result.key),
      record: {
        key_id: result.record.keyId,
        at: result.record.at,
        ...(result.record.reason !== undefined ? { reason: result.record.reason } : {}),
      },
      trust_store: p.trustStore,
    };
    return emitSuccess(parsed.json, data, `Revoked ${result.key.keyId}.`);
  } catch (error) {
    const code = error instanceof TrustStoreError && error.code === "key_already_revoked" ? "CONFLICT" : "INVALID_ARGUMENT";
    return emitFailure(parsed.json, code, errorMessage(error));
  }
}

async function runAttest(parsed: ParsedArgs): Promise<number> {
  const p = paths();
  const store = await loadTrustStore(p.trustStore);
  const key = resolveKey(store, parsed.keyId);
  if (!key) {
    return emitFailure(
      parsed.json,
      "NOT_FOUND",
      parsed.keyId ? `unknown identity key: ${parsed.keyId}` : "no active identity key",
    );
  }
  const outcome = await defaultAttestationHook.attest(key.publicKey, { keyId: key.keyId });
  const data = {
    key_id: key.keyId,
    did: encodeEd25519DidKey(key.publicKey),
    fingerprint: keyFingerprint(key.publicKey),
    ...outcome,
  };
  const text = outcome.available
    ? `attestation available from ${outcome.provider}`
    : `attestation unavailable (${outcome.reason}) — ${outcome.detail}`;
  return emitSuccess(parsed.json, data, text);
}

export const identitySubcommand: Subcommand = {
  name: "identity",
  description: "Dirgha ID: did:key identity, trust store, rotation/revocation, attestation",
  async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    const parsed = parseArgs(argv);
    if (parsed.help || !parsed.command || parsed.command === "help") {
      if (parsed.json && parsed.help) {
        emitJson(ok({ usage: HELP }));
        return 0;
      }
      stdout.write(HELP);
      return 0;
    }
    if (parsed.errors.length > 0) {
      return emitFailure(parsed.json, "INVALID_ARGUMENT", parsed.errors.join("; "), 2);
    }
    try {
      switch (parsed.command) {
        case "show":
          return await runShow(parsed.json);
        case "list":
          return await runList(parsed.json);
        case "create":
          return await runCreate(parsed);
        case "import":
          return await runImport(parsed);
        case "export":
          return await runExport(parsed);
        case "verify":
          return await runVerify(parsed);
        case "rotate":
          return await runRotate(parsed);
        case "revoke":
          return await runRevoke(parsed);
        case "attest":
          return await runAttest(parsed);
        default:
          return emitFailure(
            parsed.json,
            "INVALID_ARGUMENT",
            `unknown identity command: ${parsed.command}`,
            2,
            "run `dirgha identity --help`",
          );
      }
    } catch (error) {
      return emitFailure(parsed.json, "INTERNAL", errorMessage(error));
    }
  },
};
