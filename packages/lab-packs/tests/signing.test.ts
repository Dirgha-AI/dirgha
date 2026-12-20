import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LabProtocol } from "../../lab-contracts/src/index.js";
import {
  PROTOCOL_PACK_SCHEMA,
  PROTOCOL_PACK_SIGNATURE_SCHEME,
  SIGNED_PROTOCOL_PACK_SCHEMA,
  ProtocolPackSigningError,
  reviewProtocolPack,
  serializeSignedProtocolPack,
  signProtocolPack,
  validateSignedProtocolPack,
  verifySignedProtocolPack,
  type ProtocolPackManifest,
  type SignedProtocolPack,
} from "../src/index.js";

const first = generateKeyPairSync("ed25519");
const second = generateKeyPairSync("ed25519");
const privateKey = first.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = first.publicKey.export({ type: "spki", format: "pem" }).toString();
const otherPublicKey = second.publicKey.export({ type: "spki", format: "pem" }).toString();

function protocol(overrides: Record<string, unknown> = {}): LabProtocol {
  return {
    schema: "dirgha.lab.protocol/1",
    protocol_id: "signed-reference-v1",
    version: "1.0.0",
    name: "Signed reference protocol",
    steps: [
      {
        id: "measure",
        action: "measure",
        instrument: "reader",
        parameters: { sample_id: "sample-a", tm_c: 62.4 },
        max_duration_s: 1,
        hazard: "low",
      },
    ],
    parameters: { measurement_unit: "C" },
    hazards: ["low"],
    stop_conditions: ["operator_stop", "instrument_fault"],
    ...overrides,
  } as LabProtocol;
}

function manifest(overrides: Record<string, unknown> = {}): ProtocolPackManifest {
  return {
    schema: PROTOCOL_PACK_SCHEMA,
    pack_id: "signed-reference",
    version: "1.0.0",
    name: "Signed reference pack",
    description: "Offline signed reference protocol pack.",
    license: "Apache-2.0",
    authors: ["Dirgha Lab"],
    protocols: [protocol()],
    metadata: { safety_boundary: "simulation-only" },
    ...overrides,
  } as ProtocolPackManifest;
}

function signed(): SignedProtocolPack {
  return signProtocolPack(manifest(), { key: privateKey, key_id: "lab-key-1" });
}

function clone<T>(value: T): any {
  return JSON.parse(JSON.stringify(value));
}

describe("signed protocol packs", () => {
  it("signs deterministically with version metadata and canonical hash", () => {
    const firstPack = signed();
    const secondPack = signed();
    expect(firstPack).toEqual(secondPack);
    expect(serializeSignedProtocolPack(firstPack)).toBe(serializeSignedProtocolPack(secondPack));
    expect(firstPack.schema).toBe(SIGNED_PROTOCOL_PACK_SCHEMA);
    expect(firstPack.format_version).toBe(1);
    expect(firstPack.manifest_sha256).toBe(reviewProtocolPack(manifest()).manifest_sha256);
    expect(firstPack.version_metadata).toEqual({
      pack_id: "signed-reference",
      pack_version: "1.0.0",
      manifest_schema: PROTOCOL_PACK_SCHEMA,
      protocol_count: 1,
    });
    expect(firstPack.signature.scheme).toBe(PROTOCOL_PACK_SIGNATURE_SCHEME);
    expect(firstPack.signature.key_id).toBe("lab-key-1");
    expect(validateSignedProtocolPack(firstPack)).toEqual([]);
  });

  it("verifies a signed pack and reports the canonical manifest hash", () => {
    const pack = signed();
    const result = verifySignedProtocolPack(pack, { publicKey });
    expect(result).toEqual({ ok: true, errors: [], manifest_sha256: pack.manifest_sha256 });
  });

  it("accepts a null key_id when omitted", () => {
    const pack = signProtocolPack(manifest(), { key: privateKey });
    expect(pack.signature.key_id).toBeNull();
    expect(verifySignedProtocolPack(pack, { publicKey }).ok).toBe(true);
  });

  it("binds version metadata to the manifest", () => {
    const pack = signProtocolPack(manifest({ version: "2.1.0" }), { key: privateKey });
    expect(pack.version_metadata.pack_version).toBe("2.1.0");
    expect(verifySignedProtocolPack(pack, { publicKey }).ok).toBe(true);
  });

  it("rejects a tampered manifest", () => {
    const pack = clone(signed());
    pack.manifest.protocols[0].parameters.measurement_unit = "F";
    const result = verifySignedProtocolPack(pack, { publicKey });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("MANIFEST_HASH_MISMATCH");

    const rehashed = clone(signed());
    rehashed.manifest.protocols[0].parameters.measurement_unit = "F";
    rehashed.manifest_sha256 = reviewProtocolPack(rehashed.manifest).manifest_sha256;
    const result2 = verifySignedProtocolPack(rehashed, { publicKey });
    expect(result2.ok).toBe(false);
    expect(result2.errors.join(" ")).toContain("INVALID_SIGNATURE");
  });

  it("rejects tampered version metadata", () => {
    const pack = clone(signed());
    pack.version_metadata.pack_version = "9.9.9";
    const result = verifySignedProtocolPack(pack, { publicKey });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("VERSION_METADATA_MISMATCH");
  });

  it("rejects tampered signatures and the wrong public key", () => {
    const pack = clone(signed());
    const bytes = Buffer.from(pack.signature.value, "base64");
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    pack.signature.value = bytes.toString("base64");
    const tampered = verifySignedProtocolPack(pack, { publicKey });
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.join(" ")).toContain("INVALID_SIGNATURE");

    const wrongKey = verifySignedProtocolPack(signed(), { publicKey: otherPublicKey });
    expect(wrongKey.ok).toBe(false);
    expect(wrongKey.errors.join(" ")).toContain("INVALID_SIGNATURE");
  });

  it("rejects malformed envelopes and invalid public keys fail-closed", () => {
    expect(verifySignedProtocolPack(null, { publicKey }).errors.join(" ")).toContain("INVALID_SIGNED_PACK");
    expect(verifySignedProtocolPack({ ...signed(), format_version: 2 }, { publicKey }).errors.join(" ")).toContain("INVALID_SIGNED_PACK");
    const badKey = verifySignedProtocolPack(signed(), { publicKey: "not-a-pem" });
    expect(badKey.ok).toBe(false);
    expect(badKey.errors.join(" ")).toContain("INVALID_PUBLIC_KEY");
  });

  it("refuses to sign invalid manifests or with invalid keys", () => {
    try {
      signProtocolPack(manifest({ license: "" }), { key: privateKey });
      expect.unreachable("expected signing to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolPackSigningError);
      expect(error).toMatchObject({ code: "INVALID_MANIFEST" });
    }
    try {
      signProtocolPack(manifest(), { key: "not-a-key" });
      expect.unreachable("expected signing to fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_SIGNING_KEY" });
    }
    try {
      signProtocolPack(manifest(), { key: privateKey, key_id: "  " });
      expect.unreachable("expected signing to fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_KEY_ID" });
    }
  });
});
