/**
 * Minisign key material and signatures for the desktop updater channel.
 *
 * Tauri's updater compares every downloaded bundle against `plugins.updater.pubkey`
 * (base64 of a minisign public key file) and the `.sig` file published next to the
 * bundle. This module is the single place that understands those two formats, so the
 * key generator, the release verifier and the offline dry-run cannot drift apart:
 *
 * - public key record: `Ed` || key id (8) || raw Ed25519 key (32) = 42 bytes;
 * - signature record:  `Ed`/`ED` || key id (8) || Ed25519 signature (64) = 74 bytes,
 *   carried in a minisign signature file whose second line the updater decodes;
 * - `ED` (prehashed) signs BLAKE2b-512 of the payload, `Ed` signs the payload bytes.
 *
 * Nothing here touches the network, and no key material is written to the repository.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const PUBLIC_KEY_LENGTH = 42;
const SECRET_KEY_LENGTH = 158;
const SIGNATURE_LENGTH = 74;
const KDF_NONE = Buffer.alloc(2);

function decodeBase64(value, label) {
  const compact = String(value).replace(/\s+/g, "");
  if (compact === "") throw new Error(`${label} is empty`);
  const decoded = Buffer.from(compact, "base64");
  if (decoded.length === 0) throw new Error(`${label} is not base64`);
  return decoded;
}

/** Accepts the plain minisign text or its base64 form, as Tauri config stores it. */
function unwrap(value, marker, label) {
  const text = String(value).trim();
  if (text.startsWith(marker)) return text;
  const decoded = decodeBase64(text, label);
  const decodedText = decoded.toString("utf8");
  if (!decodedText.trim().startsWith(marker)) {
    throw new Error(`${label} is neither minisign text nor base64 of it`);
  }
  return decodedText;
}

export function formatKeyId(keyId) {
  return Buffer.from(keyId).reverse().toString("hex").toUpperCase();
}

export function parsePublicKey(value) {
  const text = unwrap(value, "untrusted comment:", "updater public key");
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const recordLine = lines.find((line) => !line.startsWith("untrusted comment:"));
  if (recordLine === undefined) {
    throw new Error("minisign public key has no key record line");
  }
  const record = decodeBase64(recordLine, "minisign public key record");
  if (record.length !== PUBLIC_KEY_LENGTH) {
    throw new Error(
      `minisign public key record must be ${PUBLIC_KEY_LENGTH} bytes, got ${record.length}`,
    );
  }
  if (record.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error("minisign public key algorithm must be Ed");
  }
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, record.subarray(10)]),
    format: "der",
    type: "spki",
  });
  return {
    text: `${lines.join("\n")}\n`,
    recordBase64: recordLine.trim(),
    keyId: record.subarray(2, 10),
    publicKey,
  };
}

export function parseSignature(value, label = "updater signature") {
  const text = unwrap(value, "untrusted comment:", label);
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const recordLine = lines.find((line) => !line.startsWith("untrusted comment:"));
  if (recordLine === undefined) {
    throw new Error(`${label} has no signature record line`);
  }
  const record = decodeBase64(recordLine, `${label} record`);
  if (record.length !== SIGNATURE_LENGTH) {
    throw new Error(
      `${label} record must be ${SIGNATURE_LENGTH} bytes, got ${record.length}`,
    );
  }
  const algorithm = record.subarray(0, 2).toString("latin1");
  if (algorithm !== "Ed" && algorithm !== "ED") {
    throw new Error(`${label} algorithm must be Ed or ED, got ${algorithm}`);
  }
  const trustedIndex = lines.findIndex((line) => line.startsWith("trusted comment:"));
  const trustedComment =
    trustedIndex === -1 ? null : lines[trustedIndex].slice("trusted comment: ".length);
  const globalLine = trustedIndex === -1 ? undefined : lines[trustedIndex + 1];
  return {
    text: `${lines.join("\n")}\n`,
    algorithm,
    keyId: record.subarray(2, 10),
    signature: record.subarray(10),
    trustedComment,
    globalSignature: globalLine === undefined ? null : decodeBase64(globalLine, `${label} global`),
  };
}

export function payloadDigest(data, algorithm) {
  return algorithm === "ED" ? createHash("blake2b512").update(data).digest() : data;
}

export function verifySignature({ publicKey, signature, data }) {
  const parsed =
    typeof signature === "string" ? parseSignature(signature) : signature;
  if (!parsed.keyId.equals(publicKey.keyId)) {
    throw new Error(
      `signature key id ${formatKeyId(parsed.keyId)} does not match public key ` +
        `${formatKeyId(publicKey.keyId)}`,
    );
  }
  const valid = cryptoVerify(
    null,
    payloadDigest(data, parsed.algorithm),
    publicKey.publicKey,
    parsed.signature,
  );
  if (!valid) throw new Error("signature does not verify against the updater public key");
  if (parsed.trustedComment !== null && parsed.globalSignature !== null) {
    const globalValid = cryptoVerify(
      null,
      Buffer.concat([parsed.signature, Buffer.from(parsed.trustedComment)]),
      publicKey.publicKey,
      parsed.globalSignature,
    );
    return { valid, globalValid };
  }
  return { valid, globalValid: null };
}

/** Sign payload bytes the way `tauri signer sign` does (Ed25519, prehashed). */
export function signPayload({ seed, keyId, data, trustedComment, prehashed = true }) {
  const algorithm = prehashed ? "ED" : "Ed";
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const signature = cryptoSign(null, payloadDigest(data, algorithm), privateKey);
  const record = Buffer.concat([
    Buffer.from(algorithm, "latin1"),
    keyId,
    signature,
  ]);
  const comment = trustedComment ?? `timestamp:${Math.floor(Date.now() / 1000)}\thashed`;
  const globalSignature = cryptoSign(
    null,
    Buffer.concat([signature, Buffer.from(comment)]),
    privateKey,
  );
  const text =
    "untrusted comment: signature from minisign secret key\n" +
    `${record.toString("base64")}\n` +
    `trusted comment: ${comment}\n` +
    `${globalSignature.toString("base64")}\n`;
  return { text, recordBase64: record.toString("base64"), compact: text.trim() };
}

/**
 * Generate a fresh Ed25519 keypair in minisign format.
 *
 * The key id is derived from the public key (the reference implementation picks
 * a random one; derivation keeps a rebuilt signing host reproducible and is
 * opaque to verification, which compares the raw ids).
 */
export function generateKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  const publicJwk = publicKey.export({ format: "jwk" });
  const seed = Buffer.from(jwk.d, "base64url");
  const rawPublicKey = Buffer.from(publicJwk.x, "base64url");
  const keyId = createHash("sha256").update(rawPublicKey).digest().subarray(0, 8);
  const secretKey = Buffer.concat([seed, rawPublicKey]);
  const checksum = createHash("blake2b512")
    .update(Buffer.concat([keyId, secretKey]))
    .digest()
    .subarray(0, 32);
  const secretRecord = Buffer.concat([
    Buffer.from("Ed", "latin1"),
    KDF_NONE,
    Buffer.from("B2", "latin1"),
    Buffer.alloc(32),
    Buffer.alloc(8),
    Buffer.alloc(8),
    keyId,
    secretKey,
    checksum,
  ]);
  if (secretRecord.length !== SECRET_KEY_LENGTH) {
    throw new Error(
      `minisign secret key must be ${SECRET_KEY_LENGTH} bytes, got ${secretRecord.length}`,
    );
  }
  const publicRecord = Buffer.concat([
    Buffer.from("Ed", "latin1"),
    keyId,
    rawPublicKey,
  ]);
  const publicKeyText =
    `untrusted comment: minisign public key ${formatKeyId(keyId)}\n` +
    `${publicRecord.toString("base64")}\n`;
  const privateKeyText =
    "untrusted comment: minisign encrypted secret key\n" +
    `${secretRecord.toString("base64")}\n`;
  return {
    keyId,
    seed,
    rawPublicKey,
    publicKeyText,
    privateKeyText,
    // Tauri reads TAURI_SIGNING_PRIVATE_KEY as base64 of the key file text.
    privateKeyEnvValue: Buffer.from(privateKeyText, "utf8").toString("base64"),
    nonce: randomBytes(8),
  };
}
