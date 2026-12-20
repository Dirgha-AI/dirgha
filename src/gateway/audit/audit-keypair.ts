import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AUDIT_WORKSPACE_ID_FILE,
  type AuditKeyPair,
  auditKeyPairs,
  auditTrustDirectoryIdentity,
  auditWorkspaceBindingPath,
  auditWorkspaceId,
  canonicalWorkspace,
  commitAuditWorkspaceBinding,
  comparablePath,
  deleteVerifiedAuditFile,
  ensureAuditWorkspaceId,
  fileIdentity,
  hardenedAuditKeyDirs,
  hardenedAuditWorkspaceKeyDirs,
  normalizeAuditPublicKey,
  pathEntryExists,
  persistAuditTrustAnchor,
  prepareAuditTrustDirectory,
  prepareAuditKeyDirectory,
  readVerifiedAuditFile,
  restrictPrivateFileOnce,
  syncDirectory,
  verifyAuditFile,
  workspaceAuditPath,
  writeAllSync,
} from "./audit-storage.js";
import { withWorkspaceAuditLock } from "./audit-lock.js";

export function getOrCreateAuditKeyPair(cwd: string = process.cwd()): AuditKeyPair {
  return withWorkspaceAuditLock(cwd, () => getOrCreateAuditKeyPairUnlocked(cwd));
}

export function decodeAuditSeed(raw: Uint8Array, label: string, file: string): Buffer {
  const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw).trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error(`Invalid ${label} at ${file}`);
  return Buffer.from(value, "hex");
}

export function readAuditSeed(file: string, label: string): Buffer {
  const { raw } = readVerifiedAuditFile(file, label, true);
  return decodeAuditSeed(raw, label, file);
}

export function getOrCreateAuditKeyPairUnlocked(cwd: string): AuditKeyPair {
  const workspace = canonicalWorkspace(cwd);
  const keysDir = workspaceAuditPath(cwd, ["data", "keys"]);
  const pubPath = workspaceAuditPath(cwd, ["data", "keys", "lokahi_ed25519.pub"]);
  const keyStore = prepareAuditKeyDirectory(cwd);
  const keyPath = keyStore.keyPath;
  const cached = auditKeyPairs.get(workspace);
  if (cached) {
    const keyIdentity = verifyAuditFile(keyPath, "Audit signing key", true);
    const publicIdentity = verifyAuditFile(pubPath, "Audit public key", true);
    if (cached.keyPath === keyPath && keyIdentity === cached.keyIdentity && publicIdentity === cached.publicIdentity) {
      cached.keyIdentity = keyIdentity;
      cached.publicIdentity = publicIdentity;
      persistAuditTrustAnchor(cwd, cached.keyPair.pubKeyHex, [pubPath]);
      return cached.keyPair;
    }
    auditKeyPairs.delete(workspace);
  }

  prepareAuditTrustDirectory(cwd);
  const workspaceId = ensureAuditWorkspaceId(cwd);
  const legacyKeyPath = workspaceAuditPath(cwd, ["data", "keys", "lokahi_ed25519.key"]);
  const legacyExists = fs.existsSync(legacyKeyPath);
  const legacySeed = legacyExists ? readAuditSeed(legacyKeyPath, "legacy audit signing key") : undefined;
  const keyExists = fs.existsSync(keyPath);
  const pubExists = fs.existsSync(pubPath);
  if (pubExists && !keyExists && !legacySeed) {
    throw new Error(`Audit private signing key is missing for the public key at ${pubPath}`);
  }
  const expectedWorkspaceId = crypto.createHash("sha256").update(workspace).digest("hex");
  const bindingPath = auditWorkspaceBindingPath(cwd, workspaceId);
  const bindingExists = pathEntryExists(bindingPath);
  let replaceBinding = false;
  let expectedBinding: string | undefined;
  if (bindingExists) {
    const { raw } = readVerifiedAuditFile(bindingPath, "Audit workspace binding", true);
    expectedBinding = raw.toString("utf8");
    const bound = expectedBinding;
    if (comparablePath(bound) !== comparablePath(workspace)) {
      if (workspaceId === expectedWorkspaceId) throw new Error("Audit workspace identity is already bound to another canonical path");
      if (!keyExists) throw new Error("External audit signing key is missing for a relocated workspace identity");
      if (!pubExists) throw new Error("Workspace audit public key is missing for a relocated workspace identity");
      if (!path.isAbsolute(bound)) throw new Error("Audit workspace binding must contain an absolute canonical path");
      if (pathEntryExists(bound)) throw new Error("Audit workspace identity is already bound to an existing workspace path");
      replaceBinding = true;
    }
  } else if (workspaceId !== expectedWorkspaceId) {
    throw new Error("External audit workspace binding is missing for a noncanonical identity");
  }
  let seed = legacySeed ?? (keyExists ? Buffer.alloc(0) : crypto.randomBytes(32));
  let keyIdentity: string;
  if (keyExists) {
    const loaded = readVerifiedAuditFile(keyPath, "audit signing key", true);
    seed = decodeAuditSeed(loaded.raw, "audit signing key", keyPath);
    keyIdentity = loaded.identity;
  } else {
    const keyFd = fs.openSync(keyPath, "wx", 0o600);
    try {
      writeAllSync(keyFd, seed.toString("hex"));
      fs.fsyncSync(keyFd);
      keyIdentity = restrictPrivateFileOnce(keyPath);
      if (fileIdentity(keyFd) !== keyIdentity) throw new Error(`Audit signing key changed while creating: ${keyPath}`);
    } finally {
      fs.closeSync(keyFd);
    }
  }
  if (legacySeed && !seed.equals(legacySeed)) {
    throw new Error("Legacy and external audit signing keys do not match");
  }
  syncDirectory(keyStore.dir);

  // RFC 8410 prefix for Ed25519 private key in PKCS8 DER
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const pkcs8Der = Buffer.concat([pkcs8Prefix, seed] as unknown as Uint8Array[]);
  const privateKey = crypto.createPrivateKey({ key: pkcs8Der as unknown as Buffer, format: "der", type: "pkcs8" });
  const publicKey = crypto.createPublicKey(privateKey);
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const rawPub = pubDer.subarray(pubDer.length - 32);
  const pubKeyHex = rawPub.toString("hex");

  let publicIdentity: string;
  if (pubExists) {
    const loaded = readVerifiedAuditFile(pubPath, "Audit public key", true);
    if (loaded.raw.toString("utf-8").trim() !== pubKeyHex) {
      throw new Error(`Audit public key does not match the private key at ${pubPath}`);
    }
    publicIdentity = loaded.identity;
  } else {
    const pubFd = fs.openSync(pubPath, "wx", 0o600);
    try {
      writeAllSync(pubFd, pubKeyHex);
      fs.fsyncSync(pubFd);
    } finally {
      fs.closeSync(pubFd);
    }
    publicIdentity = restrictPrivateFileOnce(pubPath);
    syncDirectory(keysDir);
  }

  const keyPair = { privateKey, publicKey, pubKeyHex };
  if (!bindingExists || replaceBinding) {
    commitAuditWorkspaceBinding(cwd, workspaceId, replaceBinding, expectedBinding);
  }
  persistAuditTrustAnchor(cwd, pubKeyHex, [pubPath]);
  if (legacyExists) deleteVerifiedAuditFile(legacyKeyPath, "legacy audit signing key");
  hardenedAuditWorkspaceKeyDirs.set(keysDir, auditTrustDirectoryIdentity(keysDir));
  hardenedAuditKeyDirs.set(keyStore.dir, auditTrustDirectoryIdentity(keyStore.dir));
  auditKeyPairs.set(workspace, { keyPair, keyPath, keyIdentity, publicIdentity });
  return keyPair;
}

