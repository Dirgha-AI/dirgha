/**
 * Dirgha ID — one identity module: did:key (Ed25519), key generation/import/
 * export, trust store (status, validity, rotation, revocation), hardware
 * attestation hook, canonical signed identity document and module adapters.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export {
  DID_KEY_PREFIX,
  ED25519_MULTICODEC,
  ED25519_MULTICODEC_VARINT,
  ED25519_PUBLIC_KEY_BYTES,
  IDENTITY_PQC_FLAG,
  ML_DSA_44_MULTICODEC,
  ML_DSA_44_MULTICODEC_VARINT,
  ML_DSA_44_PUBLIC_KEY_BYTES,
  ML_DSA_65_MULTICODEC,
  ML_DSA_65_MULTICODEC_VARINT,
  ML_DSA_65_PUBLIC_KEY_BYTES,
  DidKeyError,
  decodeDidKey,
  decodeEd25519DidKey,
  didKeyShortId,
  ed25519PublicKeyMultibase,
  encodeEd25519DidKey,
  encodeMlDsaDidKey,
  isEd25519DidKey,
  mlDsaPublicKeyMultibase,
  normalizeEd25519PublicKey,
  pqcIdentityEnabled,
  resolveDidKeyDocument,
  type DecodedDidKey,
  type DidKeyErrorCode,
  type DidKeyOptions,
  type MlDsaAlgorithm,
  type RawPublicKeyInput,
} from "./did-key.js";

export {
  IDENTITY_ALGORITHM_ED25519,
  IDENTITY_KEY_SCHEMA,
  IdentityKeyError,
  buildIdentityKeyRecord,
  deriveEd25519PublicKey,
  deriveKeyId,
  exportIdentityKey,
  generateIdentityKeypair,
  identityFromPublicKey,
  importIdentityKey,
  keyFingerprint,
  normalizeEd25519Seed,
  normalizeIdentityPublicKey,
  signEd25519,
  verifyEd25519,
  type GenerateIdentityKeyOptions,
  type IdentityKeyBundle,
  type IdentityKeyRecord,
  type IdentityKeypair,
  type RawKeyInput,
} from "./keys.js";

export {
  ALGORITHM_ED25519,
  KEY_STATUSES,
  TRUST_STORE_SCHEMA,
  TrustStore,
  TrustStoreError,
  type ResolveKeyResult,
  type RevocationRecord,
  type RotationRecord,
  type TrustKeyStatus,
  type TrustStoreErrorCode,
  type TrustedKey,
  type TrustedKeyEntry,
} from "./trust-store.js";

export {
  ATTESTATION_SCHEMA,
  createAttestationHook,
  createChallenge,
  defaultAttestationHook,
  verifyAttestationEvidence,
  type AttestationHook,
  type AttestationOutcome,
  type HardwareAttestationAvailability,
  type HardwareAttestationEvidence,
  type HardwareAttestationProvider,
  type HardwareAttestationRequest,
} from "./attestation.js";

export {
  IDENTITY_DOCUMENT_SCHEMA,
  signIdentityDocument,
  verifyIdentityDocument,
  type IdentityDocument,
  type IdentityDocumentSignature,
  type IdentityDocumentVerification,
  type SignIdentityDocumentInput,
} from "./document.js";

export {
  hostKeyAdapter,
  scienceTrustStoreAdapter,
  type HostKeyMaterial,
  type IdentityAdapter,
  type IdentityKeyMaterial,
  type ScienceTrustStoreV1,
} from "./adapters.js";
