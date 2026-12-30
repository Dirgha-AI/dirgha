import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DID_KEY_PREFIX,
  DidKeyError,
  ED25519_MULTICODEC_VARINT,
  decodeEd25519DidKey,
  didKeyShortId,
  ed25519PublicKeyMultibase,
  encodeEd25519DidKey,
  isEd25519DidKey,
  normalizeEd25519PublicKey,
  resolveDidKeyDocument,
} from "../did-key.js";

const HEX = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const RAW = Buffer.from(HEX, "hex");
const MULTIBASE = "z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw";
const DID = `did:key:${MULTIBASE}`;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58btc(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let encoded = "";
  while (value > 0n) {
    encoded = BASE58[Number(value % 58n)]! + encoded;
    value /= 58n;
  }
  let leadingZeros = 0;
  for (const byte of bytes) {
    if (byte !== 0) break;
    leadingZeros += 1;
  }
  return "1".repeat(leadingZeros) + encoded;
}

function expectError(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error("expected DidKeyError");
  } catch (error) {
    expect(error).toBeInstanceOf(DidKeyError);
    expect((error as DidKeyError).code).toBe(code);
  }
}

describe("did:key encoding", () => {
  it("encodes the Ed25519 multicodec vector deterministically", () => {
    expect(ED25519_MULTICODEC_VARINT).toEqual(Uint8Array.from([0xed, 0x01]));
    expect(ed25519PublicKeyMultibase(RAW)).toBe(MULTIBASE);
    expect(encodeEd25519DidKey(HEX)).toBe(DID);
    expect(encodeEd25519DidKey(`0x${HEX}`)).toBe(DID);
    expect(encodeEd25519DidKey(RAW.toString("base64"))).toBe(DID);
    expect(encodeEd25519DidKey(RAW.toString("base64url"))).toBe(DID);
    expect(encodeEd25519DidKey(new Uint8Array(RAW))).toBe(DID);
    expect(DID.startsWith(DID_KEY_PREFIX)).toBe(true);
  });

  it("normalizes supported key inputs and rejects everything else", () => {
    expect(normalizeEd25519PublicKey(RAW).equals(RAW)).toBe(true);
    expect(normalizeEd25519PublicKey(` ${HEX} `).equals(RAW)).toBe(true);
    expectError(() => normalizeEd25519PublicKey(Buffer.alloc(31)), "invalid_public_key_length");
    expectError(() => normalizeEd25519PublicKey("not-a-key"), "invalid_public_key");
    expectError(() => normalizeEd25519PublicKey(123 as unknown as string), "invalid_public_key");
  });

  it("decodes a canonical DID back to the raw public key", () => {
    const decoded = decodeEd25519DidKey(DID);
    expect(decoded.did).toBe(DID);
    expect(decoded.algorithm).toBe("Ed25519");
    expect(decoded.publicKey.equals(RAW)).toBe(true);
    expect(decoded.publicKeyHex).toBe(HEX);
    expect(decoded.publicKeyBase64).toBe(RAW.toString("base64"));
    expect(decoded.publicKeyMultibase).toBe(MULTIBASE);
  });

  it("resolves a deterministic verification-method document", () => {
    const doc = resolveDidKeyDocument(DID) as {
      "@context": string[];
      id: string;
      verificationMethod: Array<{ id: string; type: string; controller: string; publicKeyMultibase: string }>;
      authentication: string[];
      assertionMethod: string[];
      capabilityDelegation: string[];
      capabilityInvocation: string[];
    };
    const vm = `${DID}#${MULTIBASE}`;
    expect(doc["@context"]).toEqual(["https://www.w3.org/ns/did/v1"]);
    expect(doc.id).toBe(DID);
    expect(doc.verificationMethod).toEqual([
      { id: vm, type: "Multikey", controller: DID, publicKeyMultibase: MULTIBASE },
    ]);
    expect(doc.authentication).toEqual([vm]);
    expect(doc.assertionMethod).toEqual([vm]);
    expect(doc.capabilityDelegation).toEqual([vm]);
    expect(doc.capabilityInvocation).toEqual([vm]);
  });

  it("derives a short stable id and validates membership", () => {
    const expected = createHash("sha256").update(DID, "utf8").digest("hex").slice(0, 16);
    expect(didKeyShortId(DID)).toBe(`did-key:${expected}`);
    expect(isEd25519DidKey(DID)).toBe(true);
    expect(isEd25519DidKey(`${DID}x`)).toBe(false);
    expect(isEd25519DidKey(42)).toBe(false);
    expect(isEd25519DidKey(undefined)).toBe(false);
  });
});

describe("did:key rejection paths", () => {
  it("rejects non-canonical and malformed DIDs", () => {
    expectError(() => decodeEd25519DidKey("did:web:example.test"), "invalid_did");
    expectError(() => decodeEd25519DidKey(42 as unknown as string), "invalid_did");
    expectError(() => decodeEd25519DidKey(`did:key:1:${MULTIBASE}`), "invalid_did");
    expectError(() => decodeEd25519DidKey(`did:key:2:${MULTIBASE}`), "invalid_did");
  });

  it("rejects non-z multibase headers and invalid base58btc", () => {
    expectError(() => decodeEd25519DidKey("did:key:uabc"), "invalid_multibase");
    expectError(() => decodeEd25519DidKey("did:key:xabc"), "invalid_multibase");
    expectError(() => decodeEd25519DidKey("did:key:z"), "invalid_multibase");
    expectError(() => decodeEd25519DidKey("did:key:z0OIl"), "invalid_multibase");
    expectError(() => decodeEd25519DidKey("did:key:z1"), "invalid_multibase");
  });

  it("rejects unsupported multicodecs and wrong key lengths", () => {
    const unsupported = `did:key:z${base58btc(Uint8Array.from([0x01, 0x02, ...RAW]))}`;
    expectError(() => decodeEd25519DidKey(unsupported), "unsupported_multicodec");

    const short = `did:key:z${base58btc(Uint8Array.from([...ED25519_MULTICODEC_VARINT, ...RAW.subarray(0, 16)]))}`;
    expectError(() => decodeEd25519DidKey(short), "invalid_public_key_length");
  });
});
