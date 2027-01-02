/**
 * dirgha.spend-envelope/v1 — the shared spend-envelope contract.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SPEND_ENVELOPE_SCHEMA_FILE,
  SPEND_ENVELOPE_SCHEMA_ID,
  spendEnvelopeViolations,
} from "../envelope-schema.js";

const schema = JSON.parse(readFileSync(join(process.cwd(), SPEND_ENVELOPE_SCHEMA_FILE), "utf8"));

const DIRGHA_ENVELOPE = {
  workspaceId: "ws-1",
  scope: { kind: "team", id: "team-1" },
  currency: "usd_cents",
  perTxCap: 500,
  dayCap: 5000,
  lifetimeCap: 100000,
  cumulativeCap: 100000,
  payeeAllowlist: ["vendor-a"],
  expiresAt: "2027-06-01T00:00:00.000Z",
  policyVersionHash: `sha256:${"a".repeat(64)}`,
};

const ABUNDANCE_ENVELOPE = {
  workspaceId: "ws-1",
  scope: { kind: "entity", id: "entity-1" },
  currency: { chainId: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  perTxCap: 1000000,
  dayCap: 5000000,
  lifetimeCap: 20000000,
  cumulativeCap: 20000000,
  payeeAllowlist: ["0x0000000000000000000000000000000000000001"],
  expiresAt: "2027-06-01T00:00:00.000Z",
};

describe("dirgha.spend-envelope/v1", () => {
  it("keeps the schema file and the validator on the same required fields", () => {
    expect(SPEND_ENVELOPE_SCHEMA_ID).toBe("dirgha.spend-envelope/v1");
    expect(schema.required).toEqual([
      "workspaceId",
      "scope",
      "currency",
      "perTxCap",
      "dayCap",
      "lifetimeCap",
      "cumulativeCap",
      "payeeAllowlist",
      "expiresAt",
    ]);
    expect(schema.$defs.cap).toEqual({ type: "integer", minimum: 1, maximum: 9007199254740991 });
  });

  it("accepts a dirgha run-cap envelope and an abundance money-rail envelope", () => {
    expect(spendEnvelopeViolations(DIRGHA_ENVELOPE)).toEqual([]);
    expect(spendEnvelopeViolations(ABUNDANCE_ENVELOPE)).toEqual([]);
  });

  it("fails closed on missing or non-positive caps", () => {
    const missing = { ...DIRGHA_ENVELOPE };
    delete (missing as Record<string, unknown>).dayCap;
    expect(spendEnvelopeViolations(missing)).toContain("dayCap is required");
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "100", null]) {
      const violations = spendEnvelopeViolations({ ...DIRGHA_ENVELOPE, perTxCap: bad });
      expect(violations).toContain("perTxCap must be a positive safe integer");
    }
  });

  it("accepts only strict RFC 3339 date-times for expiresAt", () => {
    for (const bad of ["2027-06-01", "2027-06-01T00:00:00", "2027-06-01T00:00Z", "2027-02-30T00:00:00Z", "2027-06-01T24:00:00Z", "2027-06-01T00:00:00+0530", "+275760-09-13T00:00:00.000Z"]) {
      expect(spendEnvelopeViolations({ ...DIRGHA_ENVELOPE, expiresAt: bad })).toContain(
        "expiresAt must be null or an ISO date-time string",
      );
    }
    expect(spendEnvelopeViolations({ ...DIRGHA_ENVELOPE, expiresAt: "2027-06-01T00:00:00+05:30" })).toEqual([]);
    expect(spendEnvelopeViolations({ ...DIRGHA_ENVELOPE, expiresAt: null })).toEqual([]);
  });

  it("rejects an unknown currency, a bad token and a bad expiry", () => {
    expect(spendEnvelopeViolations({ ...DIRGHA_ENVELOPE, currency: "eur_cents" })).toContain(
      "currency must be one of usd_cents|micro_usdc|sats or {chainId, token}",
    );
    expect(
      spendEnvelopeViolations({ ...ABUNDANCE_ENVELOPE, currency: { chainId: 8453, token: "0x1234" } }),
    ).toContain("currency must be one of usd_cents|micro_usdc|sats or {chainId, token}");
    expect(spendEnvelopeViolations({ ...DIRGHA_ENVELOPE, expiresAt: "tomorrow" })).toContain(
      "expiresAt must be null or an ISO date-time string",
    );
    expect(spendEnvelopeViolations({ ...DIRGHA_ENVELOPE, payeeAllowlist: [""] })).toContain(
      "payeeAllowlist must be null or an array of non-empty strings",
    );
  });
});
