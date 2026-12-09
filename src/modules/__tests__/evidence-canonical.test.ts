/**
 * Tests for the canonical <-> module-host evidence mapping.
 *
 * Contract chosen: `canonicalBundleToHostBundle` REQUIRES a pinned public
 * key and verifies the canonical bundle inside the adapter (via the
 * existing `verifyBundle`). There is no unverified path — tampered,
 * unsigned, or wrong-key input throws instead of returning a host bundle.
 * The host->canonical direction only converts references; it creates and
 * signs no receipt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  createDecisionReceipt,
  createEvidenceBundle,
  signReceipt,
  type DecisionReceipt,
  type DecisionReceiptInput,
  type EvidenceBundle as CanonicalEvidenceBundle,
} from "../../evidence/decision-receipt.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import {
  ModuleHost,
  canonicalBundleToHostBundle,
  createModuleHost,
  evidenceRefsToCanonical,
  hostBundleToCanonicalReceiptInput,
  validateEvidenceBundle,
  type DirghaModule,
  type EvidenceBundle as HostEvidenceBundle,
  type EvidenceReference,
  type ModuleManifest,
} from "../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
const ISSUED_AT = "2026-12-08T12:00:00.000Z";
const signer = generateEd25519Keypair();
const wrongKey = generateEd25519Keypair();
const hosts: ModuleHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

const REFS: EvidenceReference[] = [
  { type: "arniko.findings/2", digest: DIGEST, state: "present" },
  {
    type: "lokahi.evidence/1",
    digest: OTHER_DIGEST,
    state: "present",
    uri: "evidence://lokahi/act_test_1",
    detail: { source: "sidecar", attempts: 2, tags: ["a", "b"] },
  },
  { type: "executor.outcome/1", state: "missing" },
];

function receiptInput(
  overrides: Partial<DecisionReceiptInput> = {},
): DecisionReceiptInput {
  return {
    actionId: "act_test_1",
    actionDigest: DIGEST,
    decision: "ALLOW",
    reasonCode: "POLICY_ALLOW",
    policy: { id: "test-policy/1", digest: OTHER_DIGEST },
    evidenceRefs: REFS,
    issuedAt: ISSUED_AT,
    ...overrides,
  };
}

function signedReceipt(
  overrides: Partial<DecisionReceiptInput> = {},
): DecisionReceipt {
  return signReceipt(
    createDecisionReceipt(receiptInput(overrides)),
    signer.privateKeyPem,
    "test-key-1",
  );
}

function signedBundle(
  overrides: Partial<DecisionReceiptInput> = {},
): CanonicalEvidenceBundle {
  return createEvidenceBundle([signedReceipt(overrides)]);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function cloneBundle(bundle: CanonicalEvidenceBundle): CanonicalEvidenceBundle {
  return JSON.parse(JSON.stringify(bundle)) as CanonicalEvidenceBundle;
}

/** `["a", <hole>, "c"]` — index 1 is not an own property. */
function sparseStrings(): string[] {
  const sparse = new Array<string>(3);
  sparse[0] = "a";
  sparse[2] = "c";
  return sparse;
}

describe("canonicalBundleToHostBundle", () => {
  it("maps a signed canonical bundle to a valid host bundle with the same actionId and refs", () => {
    const bundle = signedBundle();
    const host = canonicalBundleToHostBundle(bundle, signer.publicKeyPem);

    expect(host).toEqual({
      schema: "dirgha.evidence-bundle/1",
      actionId: "act_test_1",
      evidenceRefs: REFS,
    });
    expect(validateEvidenceBundle(host)).toEqual([]);
    // Deep clone: neither the array nor its entries alias the canonical input.
    expect(host.evidenceRefs).not.toBe(bundle.receipts[0]!.evidenceRefs);
    expect(host.evidenceRefs[0]).not.toBe(bundle.receipts[0]!.evidenceRefs[0]);
  });

  it("flattens refs from multiple receipts for one action, in receipt order", () => {
    const second = signedReceipt({
      evidenceRefs: [{ type: "second.ref/1", digest: DIGEST, state: "present" }],
    });
    const bundle = createEvidenceBundle([signedReceipt(), second]);

    const host = canonicalBundleToHostBundle(bundle, signer.publicKeyPem);

    expect(host.actionId).toBe("act_test_1");
    expect(host.evidenceRefs).toEqual([
      ...REFS,
      { type: "second.ref/1", digest: DIGEST, state: "present" },
    ]);
  });

  it("rejects receipts that refer to multiple actions", () => {
    const bundle = createEvidenceBundle([
      signedReceipt(),
      signedReceipt({ actionId: "act_other" }),
    ]);

    expect(() =>
      canonicalBundleToHostBundle(bundle, signer.publicKeyPem),
    ).toThrow(/multiple actions/);
  });

  it("rejects the wrong bundle schema and a wrong receipt schema", () => {
    const wrongBundleSchema = cloneBundle(signedBundle());
    wrongBundleSchema.schema = "other/1" as typeof wrongBundleSchema.schema;

    expect(() =>
      canonicalBundleToHostBundle(wrongBundleSchema, signer.publicKeyPem),
    ).toThrow(/verification failed.*unsupported evidence bundle/);

    const wrongReceiptSchema = cloneBundle(signedBundle());
    asRecord(wrongReceiptSchema.receipts[0]).schema = "other/1";

    expect(() =>
      canonicalBundleToHostBundle(wrongReceiptSchema, signer.publicKeyPem),
    ).toThrow(/verification failed/);
  });

  it("rejects malformed receipts: null receipt, empty bundle, invalid reference", () => {
    const nullReceipt = cloneBundle(signedBundle());
    (nullReceipt.receipts as unknown[])[0] = null;
    expect(() =>
      canonicalBundleToHostBundle(nullReceipt, signer.publicKeyPem),
    ).toThrow(/verification failed/);

    expect(() =>
      canonicalBundleToHostBundle(
        createEvidenceBundle([]),
        signer.publicKeyPem,
      ),
    ).toThrow(/verification failed.*no receipts/);

    // The signature is valid over this receipt; the host-shape rule rejects it.
    const badRefBundle = signedBundle({
      evidenceRefs: [{ type: "bad.ref/1", digest: "not-a-digest" }],
    });
    expect(() =>
      canonicalBundleToHostBundle(badRefBundle, signer.publicKeyPem),
    ).toThrow(/invalid evidence reference.*digest/);
  });

  it("rejects a tampered receipt instead of mapping it", () => {
    const tampered = cloneBundle(signedBundle());
    tampered.receipts[0]!.decision = "DENY";

    expect(() =>
      canonicalBundleToHostBundle(tampered, signer.publicKeyPem),
    ).toThrow(/verification failed.*signature verification failed/);
  });

  it("rejects an unsigned receipt and a receipt verified under the wrong key", () => {
    const unsigned = createEvidenceBundle([createDecisionReceipt(receiptInput())]);
    expect(() =>
      canonicalBundleToHostBundle(unsigned, signer.publicKeyPem),
    ).toThrow(/verification failed/);

    expect(() =>
      canonicalBundleToHostBundle(signedBundle(), wrongKey.publicKeyPem),
    ).toThrow(/verification failed/);
  });

  it("refuses to map without a pinned public key (no unverified path)", () => {
    expect(() =>
      canonicalBundleToHostBundle(
        signedBundle(),
        undefined as unknown as string,
      ),
    ).toThrow(/requires a pinned public key/);
  });

  it("rejects a reference carrying a non-JSON value rather than dropping it", () => {
    // Canonicalisation drops `undefined` members and the signature still
    // verifies; the adapter must reject, not silently drop, the value.
    const sneaky = cloneBundle(signedBundle());
    const ref = sneaky.receipts[0]!.evidenceRefs[0] as EvidenceReference & {
      extra?: unknown;
    };
    ref.extra = undefined;

    expect(() =>
      canonicalBundleToHostBundle(sneaky, signer.publicKeyPem),
    ).toThrow(/canonical JSON/);
  });

  it("rejects a signed bundle whose ref extra contains a sparse-array hole", () => {
    // Signing canonicalises the hole to invalid JSON text (`[a,,c]`), and
    // verification recomputes the same text, so the signature verifies; the
    // adapter must still reject the hole instead of cloning it through.
    const bundle = signedBundle({
      evidenceRefs: [
        {
          type: "x/1",
          digest: DIGEST,
          state: "present",
          extra: { tags: sparseStrings() },
        },
      ],
    });

    expect(() =>
      canonicalBundleToHostBundle(bundle, signer.publicKeyPem),
    ).toThrow(/canonical JSON.*sparse array hole/);
  });
});

describe("host -> canonical conversion", () => {
  function hostBundle(
    overrides: Partial<HostEvidenceBundle> = {},
  ): HostEvidenceBundle {
    return {
      schema: "dirgha.evidence-bundle/1",
      actionId: "act_test_1",
      evidenceRefs: REFS,
      ...overrides,
    };
  }

  it("preserves type/digest/state/uri and extra JSON members exactly, deep-cloned", () => {
    const bundle = hostBundle();

    const refs = evidenceRefsToCanonical(bundle);

    expect(refs).toEqual(REFS);
    expect(refs).not.toBe(bundle.evidenceRefs);
    expect(refs[1]).not.toBe(bundle.evidenceRefs[1]);
    expect(refs[1]).toEqual(
      expect.objectContaining({
        type: "lokahi.evidence/1",
        digest: OTHER_DIGEST,
        state: "present",
        uri: "evidence://lokahi/act_test_1",
      }),
    );
  });

  it("accepts a bare reference list as well as a bundle", () => {
    expect(evidenceRefsToCanonical(REFS)).toEqual(REFS);
  });

  it("hostBundleToCanonicalReceiptInput returns an actionId/evidenceRefs slice the core can consume", () => {
    const input = hostBundleToCanonicalReceiptInput(hostBundle());
    expect(input).toEqual({ actionId: "act_test_1", evidenceRefs: REFS });

    // The core, not this adapter, creates the receipt from that slice.
    const receipt = createDecisionReceipt({
      ...receiptInput(),
      actionId: input.actionId,
      evidenceRefs: input.evidenceRefs,
    });
    expect(receipt.evidenceRefs).toEqual(REFS);
  });

  it("round-trips canonical -> host -> canonical preserving refs exactly", () => {
    const host = canonicalBundleToHostBundle(
      signedBundle(),
      signer.publicKeyPem,
    );

    expect(evidenceRefsToCanonical(host)).toEqual(REFS);
    expect(hostBundleToCanonicalReceiptInput(host)).toEqual({
      actionId: "act_test_1",
      evidenceRefs: REFS,
    });
  });

  it.each([
    ["undefined member", { type: "x/1", digest: DIGEST, extra: undefined }],
    ["function value", { type: "x/1", run: () => 1 }],
    ["bigint value", { type: "x/1", count: 1n }],
    ["non-finite number", { type: "x/1", score: Number.NaN }],
    ["Date value", { type: "x/1", at: new Date(ISSUED_AT) }],
  ])("rejects a %s instead of dropping it", (_label, ref) => {
    const bundle = hostBundle({
      evidenceRefs: [ref as unknown as EvidenceReference],
    });
    expect(() => evidenceRefsToCanonical(bundle)).toThrow(/canonical JSON/);
    expect(() => hostBundleToCanonicalReceiptInput(bundle)).toThrow(
      /canonical JSON/,
    );
  });

  it("rejects a sparse array at the top level of an extra", () => {
    const bundle = hostBundle({
      evidenceRefs: [
        {
          type: "x/1",
          digest: DIGEST,
          state: "present",
          extra: sparseStrings(),
        } as EvidenceReference,
      ],
    });
    expect(() => evidenceRefsToCanonical(bundle)).toThrow(
      /\$\.evidenceRefs\[0\]\.extra\[1\] must be canonical JSON: sparse array hole/,
    );
    expect(() => hostBundleToCanonicalReceiptInput(bundle)).toThrow(
      /canonical JSON.*sparse array hole/,
    );
  });

  it("rejects a sparse array nested inside extras", () => {
    const bundle = hostBundle({
      evidenceRefs: [
        {
          type: "x/1",
          digest: DIGEST,
          state: "present",
          extra: { detail: { tags: sparseStrings() } },
        } as EvidenceReference,
      ],
    });
    expect(() => evidenceRefsToCanonical(bundle)).toThrow(
      /\$\.evidenceRefs\[0\]\.extra\.detail\.tags\[1\] must be canonical JSON: sparse array hole/,
    );
    expect(() => hostBundleToCanonicalReceiptInput(bundle)).toThrow(
      /canonical JSON.*sparse array hole/,
    );
  });

  it("rejects a sparse evidenceRefs array itself", () => {
    const sparseRefs = new Array<EvidenceReference>(3);
    sparseRefs[0] = { type: "x/1", digest: DIGEST, state: "present" };
    sparseRefs[2] = { type: "y/1", digest: DIGEST, state: "present" };

    // Bare reference list.
    expect(() => evidenceRefsToCanonical(sparseRefs)).toThrow(
      /\$\.evidenceRefs\[1\] must be canonical JSON: sparse array hole/,
    );
    // Host bundle forms: host validation skips the hole, so the adapter's
    // own check in the clone path is the one that must reject it.
    const bundle = hostBundle({ evidenceRefs: sparseRefs });
    expect(() => evidenceRefsToCanonical(bundle)).toThrow(
      /\$\.evidenceRefs\[1\] must be canonical JSON: sparse array hole/,
    );
    expect(() => hostBundleToCanonicalReceiptInput(bundle)).toThrow(
      /canonical JSON.*sparse array hole/,
    );
  });

  it("rejects a circular reference", () => {
    const ref: Record<string, unknown> = { type: "x/1" };
    ref.self = ref;
    const bundle = hostBundle({
      evidenceRefs: [ref as unknown as EvidenceReference],
    });
    expect(() => evidenceRefsToCanonical(bundle)).toThrow(
      /canonical JSON.*circular/,
    );
  });

  it("rejects a host bundle that fails host validation", () => {
    expect(() =>
      evidenceRefsToCanonical(hostBundle({ schema: " " })),
    ).toThrow(/invalid host evidence bundle.*schema/);
    expect(() =>
      hostBundleToCanonicalReceiptInput(
        hostBundle({ evidenceRefs: [{ digest: DIGEST }] as EvidenceReference[] }),
      ),
    ).toThrow(/invalid host evidence bundle.*type/);
  });
});

describe("mapped bundle consumed by the module host", () => {
  function stubManifest(name: string): ModuleManifest {
    return {
      name,
      version: "1.0.0",
      apiVersion: 1,
      capabilities: ["policy.evaluate"],
      decisionOwnership: ["policy.evaluate"],
      licenses: ["Apache-2.0"],
      platforms: ["test"],
      isolation: "in-process",
      resources: { maxRssMb: 32, startupBudgetMs: 1_000, decisionBudgetP95Ms: 10 },
      artifact: { digest: DIGEST, signatureRef: "test-signing-key" },
    };
  }

  it("hands the mapped refs verbatim to a module verifyEvidence", async () => {
    const seen: HostEvidenceBundle[] = [];
    const stub: DirghaModule = {
      manifest: () => stubManifest("evidence-stub"),
      init: async () => ({ healthy: true }),
      verifyEvidence: async (bundle) => {
        seen.push(bundle);
        return { valid: true, evidenceRefs: bundle.evidenceRefs };
      },
    };
    const host = createModuleHost({ modules: [stub] });
    hosts.push(host);
    expect((await host.initialize()).ok).toBe(true);

    const mapped = canonicalBundleToHostBundle(
      signedBundle(),
      signer.publicKeyPem,
    );
    const result = await host.verifyEvidence(mapped);

    expect(result.valid).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.evidenceRefs).toEqual(REFS);
    expect(result.verifications[0]!.evidenceRefs).toEqual(REFS);
  });
});
