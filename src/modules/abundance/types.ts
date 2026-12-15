/**
 * JSON-only types for the non-custodial Abundance module seam.
 *
 * The mandate shape mirrors Abundance's AP2 intent semantics. No signer,
 * transaction, custody, or settlement capability is exposed by this adapter.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type {
  ActionEffect,
  EvidenceBundle,
  ModuleHealth,
  Reversibility,
} from "../contracts.js";

export type AbundanceJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly AbundanceJsonValue[]
  | { readonly [key: string]: AbundanceJsonValue };

/** JSON representation of the signed AP2 mandate held by Abundance. */
export interface AbundanceMandate {
  readonly version: "ap2/0.2";
  readonly mandateId: string;
  readonly entityId: string;
  readonly issuer: string;
  readonly agentId: string;
  readonly subject: string;
  readonly payee: string;
  readonly asset: string;
  readonly chainId: number;
  readonly maxAmountMicro: number;
  readonly escrow: string;
  readonly purpose: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly nonce: string;
}

export interface AbundanceSpend {
  readonly amountMinor: number;
  readonly currency: string;
  readonly window: string;
}

/** Evaluation input only. This can never execute or hold a payment. */
export interface AbundanceSpendRequest {
  readonly schema: "abundance.authorize-spend/1";
  readonly nonCustodial: true;
  readonly actionId: string;
  readonly actionDigest: string;
  readonly effect: ActionEffect;
  readonly reversibility: Reversibility;
  readonly principal: AbundanceJsonValue;
  readonly agent: AbundanceJsonValue;
  readonly workspace: AbundanceJsonValue;
  readonly session: AbundanceJsonValue;
  readonly tool: AbundanceJsonValue;
  readonly target: AbundanceJsonValue;
  readonly arguments?: AbundanceJsonValue;
  readonly estimatedSpend: AbundanceSpend;
  readonly mandate: AbundanceMandate;
  readonly mandateSignature?: string;
}

export type AbundanceAuthorizationStatus =
  | "allowed"
  | "denied"
  | "approval_required"
  | "pending"
  | "unknown";

/**
 * The backend must bind every answer to the exact action digest. An `allowed`
 * answer also names the mandate that authorized it; settlement remains a
 * separate, mandatory evidence obligation.
 */
export interface AbundanceAuthorizationResponse {
  readonly schema: "abundance.authorization/1";
  readonly nonCustodial: true;
  readonly actionId: string;
  readonly actionDigest: string;
  readonly mandateId?: string;
  readonly status: AbundanceAuthorizationStatus;
  readonly reasonCode?: string;
  readonly policyVersionHash?: string;
  readonly determiningPolicies?: readonly string[];
  readonly [key: string]: AbundanceJsonValue | undefined;
}

export type AbundanceSettlementStatus = "settled" | "failed" | "unknown";

/** Settlement evidence returned by an authoritative backend; never created here. */
export interface AbundanceSettlement {
  readonly schema: "abundance.settlement/1";
  readonly nonCustodial: true;
  readonly actionId: string;
  readonly status: AbundanceSettlementStatus;
  readonly settlementRef?: string;
  readonly txHash?: string;
  readonly [key: string]: AbundanceJsonValue | undefined;
}

/**
 * Trusted backend seam. Implementations may query Abundance or an audited
 * sidecar, but must not expose payment execution or custody to this module.
 */
export interface AbundanceBackend {
  health?(): ModuleHealth | Promise<ModuleHealth>;
  authorizeSpend(
    request: AbundanceSpendRequest,
    signal?: AbortSignal,
  ): Promise<AbundanceAuthorizationResponse> | AbundanceAuthorizationResponse;
  getSettlement?(
    actionId: string,
  ): Promise<AbundanceSettlement | null | undefined> | AbundanceSettlement | null | undefined;
  verifyEvidence?(bundle: EvidenceBundle): Promise<boolean> | boolean;
}
