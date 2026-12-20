/**
 * Provider-agnostic hardware attestation hook for Dirgha ID.
 *
 * The hook never fabricates hardware binding. When no provider is configured
 * (the default on every host today), `attest()` returns an honest
 * `available: false` outcome with a machine-readable reason. Integrations can
 * register a provider (TPM, secure element, platform key store, remote
 * attestation service) that returns evidence bound to the key and challenge.
 *
 * Node.js built-ins only. Licensed under the Apache License, Version 2.0.
 */

import { randomBytes } from "node:crypto";
import { keyFingerprint, normalizeIdentityPublicKey } from "./keys.js";
import type { RawPublicKeyInput } from "./did-key.js";

export const ATTESTATION_SCHEMA = "dirgha.attestation/v1";

export interface HardwareAttestationRequest {
  /** Random challenge the provider must bind into its evidence. */
  challenge: string;
  publicKey: Buffer;
  keyId?: string;
}

export interface HardwareAttestationEvidence {
  schema: typeof ATTESTATION_SCHEMA;
  provider: string;
  key_id?: string;
  public_key: string;
  public_key_fingerprint: string;
  challenge: string;
  statement: string;
  issued_at: string;
  payload?: Record<string, unknown>;
}

export interface HardwareAttestationAvailability {
  available: boolean;
  reason?: string;
  detail?: string;
}

export interface HardwareAttestationProvider {
  readonly id: string;
  availability():
    | HardwareAttestationAvailability
    | Promise<HardwareAttestationAvailability>;
  attest(
    request: HardwareAttestationRequest,
  ): HardwareAttestationEvidence | Promise<HardwareAttestationEvidence>;
}

export type AttestationOutcome =
  | {
      available: true;
      provider: string;
      evidence: HardwareAttestationEvidence;
    }
  | {
      available: false;
      provider: string | null;
      reason:
        | "no_provider"
        | "provider_unavailable"
        | "attestation_failed"
        | "invalid_evidence";
      detail: string;
    };

export interface AttestationHook {
  readonly providers: readonly string[];
  attest(
    publicKey: RawPublicKeyInput,
    options?: { keyId?: string; challenge?: string; provider?: string },
  ): Promise<AttestationOutcome>;
}

export function createChallenge(): string {
  return randomBytes(32).toString("hex");
}

function evidenceErrors(
  evidence: unknown,
  request: HardwareAttestationRequest,
  providerId: string,
): string[] {
  const errors: string[] = [];
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) {
    return ["evidence_not_object"];
  }
  const record = evidence as Record<string, unknown>;
  if (record.schema !== ATTESTATION_SCHEMA) errors.push("schema_mismatch");
  if (record.provider !== providerId) errors.push("provider_mismatch");
  if (typeof record.public_key !== "string" || record.public_key !== request.publicKey.toString("base64")) {
    errors.push("public_key_mismatch");
  }
  const expectedFingerprint = keyFingerprint(request.publicKey);
  if (record.public_key_fingerprint !== expectedFingerprint) {
    errors.push("fingerprint_mismatch");
  }
  if (record.challenge !== request.challenge) errors.push("challenge_mismatch");
  if (request.keyId !== undefined && record.key_id !== undefined && record.key_id !== request.keyId) {
    errors.push("key_id_mismatch");
  }
  if (typeof record.statement !== "string" || record.statement.trim().length === 0) {
    errors.push("statement_missing");
  }
  if (typeof record.issued_at !== "string" || !Number.isFinite(Date.parse(record.issued_at))) {
    errors.push("issued_at_invalid");
  }
  return errors;
}

/** Shape/binding check for attestation evidence (provider-specific proof is opaque). */
export function verifyAttestationEvidence(
  evidence: unknown,
  request: { challenge: string; publicKey: RawPublicKeyInput; keyId?: string },
  providerId?: string,
): { ok: boolean; errors: string[] } {
  const publicKey = normalizeIdentityPublicKey(request.publicKey);
  const record =
    typeof evidence === "object" && evidence !== null && !Array.isArray(evidence)
      ? (evidence as Record<string, unknown>)
      : undefined;
  const resolvedProvider =
    providerId ?? (typeof record?.provider === "string" ? record.provider : "");
  const errors = evidenceErrors(
    evidence,
    { challenge: request.challenge, publicKey, keyId: request.keyId },
    resolvedProvider,
  );
  return { ok: errors.length === 0, errors };
}

export function createAttestationHook(
  providers: readonly HardwareAttestationProvider[] = [],
): AttestationHook {
  const providerList = [...providers];
  return {
    providers: providerList.map((provider) => provider.id),
    async attest(publicKeyInput, options = {}): Promise<AttestationOutcome> {
      if (providerList.length === 0) {
        return {
          available: false,
          provider: null,
          reason: "no_provider",
          detail:
            "No hardware attestation provider is configured; this key is software-held and not hardware-bound.",
        };
      }
      const publicKey = normalizeIdentityPublicKey(publicKeyInput);
      const challenge = options.challenge ?? createChallenge();
      const request: HardwareAttestationRequest = {
        challenge,
        publicKey,
        ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
      };
      const candidates = options.provider
        ? providerList.filter((provider) => provider.id === options.provider)
        : providerList;
      if (candidates.length === 0) {
        return {
          available: false,
          provider: options.provider ?? null,
          reason: "provider_unavailable",
          detail: `No registered attestation provider matches ${JSON.stringify(options.provider)}.`,
        };
      }
      let lastProvider: string | null = null;
      let lastDetail = "";
      for (const provider of candidates) {
        lastProvider = provider.id;
        let availability: HardwareAttestationAvailability;
        try {
          availability = await Promise.resolve(provider.availability());
        } catch (error) {
          lastDetail = `availability check failed: ${error instanceof Error ? error.message : String(error)}`;
          continue;
        }
        if (!availability.available) {
          lastDetail =
            availability.detail ??
            availability.reason ??
            "provider reported itself unavailable";
          continue;
        }
        let evidence: unknown;
        try {
          evidence = await Promise.resolve(provider.attest(request));
        } catch (error) {
          return {
            available: false,
            provider: provider.id,
            reason: "attestation_failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        const errors = evidenceErrors(evidence, request, provider.id);
        if (errors.length > 0) {
          return {
            available: false,
            provider: provider.id,
            reason: "invalid_evidence",
            detail: `provider returned invalid evidence: ${errors.join(", ")}`,
          };
        }
        return {
          available: true,
          provider: provider.id,
          evidence: evidence as HardwareAttestationEvidence,
        };
      }
      return {
        available: false,
        provider: lastProvider,
        reason: "provider_unavailable",
        detail: lastDetail || "all configured attestation providers are unavailable",
      };
    },
  };
}

/** The default hook: no hardware provider is registered on this host. */
export const defaultAttestationHook: AttestationHook = createAttestationHook();
