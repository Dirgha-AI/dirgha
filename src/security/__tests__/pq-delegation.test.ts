/**
 * Real-crypto tests for post-quantum attenuated capability delegation and
 * hybrid X25519+ML-KEM-768 sealed handoff envelopes. Zero mocks: every test
 * exercises node:crypto and @noble/post-quantum primitives for real, and the
 * benchmark test records measured timings in microseconds per operation.
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  CAPABILITY_SCHEMA,
  HYBRID_SIGNATURE_ALG,
  PqDelegationError,
  SEALED_ENVELOPE_ALG,
  SEALED_ENVELOPE_SCHEMA,
  attenuateCapabilityToken,
  capabilityTokenHash,
  generateHybridKemKeyPair,
  generateHybridSigner,
  hybridPublicFromSecret,
  issueRootCapabilityToken,
  openHandoffEnvelope,
  sealHandoffEnvelope,
  verifyCapabilityToken,
  verifyDelegationChain,
  type CapabilityToken,
  type EnvelopeContext,
  type HybridKemKeyPair,
  type HybridSigner,
  type IssueRootInput,
} from "../pq-delegation.js";

const NOW = new Date("2027-01-02T00:00:00.000Z");
const EXPIRES = "2027-01-02T01:00:00.000Z";
const LATER = "2027-01-02T00:30:00.000Z";
const CONTEXT: EnvelopeContext = { traceId: "trace-7f3a", senderId: "orchestrator", recipientId: "worker-a" };

function len(value: string): number {
  return Buffer.from(value, "base64url").length;
}

function flip(value: string, at = 0): string {
  const raw = Buffer.from(value, "base64url");
  raw[at] ^= 0x01;
  return raw.toString("base64url");
}

function issueRoot(issuer: HybridSigner, subject: HybridSigner, overrides: Partial<IssueRootInput> = {}): CapabilityToken {
  return issueRootCapabilityToken(
    issuer,
    {
      tokenId: "tok-root",
      issuer: "orchestrator",
      subject: "worker-a",
      subjectPublicKey: subject.publicKey,
      allowedTools: ["read_file", "grep", "write_file"],
      maxBudgetUsd: 5,
      expiresAt: EXPIRES,
      issuedAt: NOW.toISOString(),
      ...overrides,
    },
    { now: NOW },
  );
}

/** root (orchestrator -> worker "worker-a") attenuated once to sub-worker "sub-worker-b". */
function chainSetup() {
  const orchestrator = generateHybridSigner();
  const worker = generateHybridSigner();
  const sub = generateHybridSigner();
  const root = issueRoot(orchestrator, worker);
  const result = attenuateCapabilityToken(
    root,
    worker.secretKey,
    {
      tokenId: "tok-worker",
      subject: "sub-worker-b",
      subjectPublicKey: sub.publicKey,
      allowedTools: ["read_file", "grep"],
      maxBudgetUsd: 2,
      expiresAt: LATER,
    },
    { now: NOW },
  );
  if (!result.ok) throw new Error("chain setup failed");
  return { orchestrator, worker, sub, root, workerToken: result.token };
}

function leafOf(workerToken: CapabilityToken, signer: HybridSigner, subject: string, overrides: Record<string, unknown> = {}) {
  return attenuateCapabilityToken(
    workerToken,
    signer.secretKey,
    {
      tokenId: `tok-${subject}`,
      subject,
      subjectPublicKey: generateHybridSigner().publicKey,
      allowedTools: ["read_file"],
      maxBudgetUsd: 1,
      expiresAt: LATER,
      ...overrides,
    } as Parameters<typeof attenuateCapabilityToken>[2],
    { now: NOW },
  );
}

describe("hybrid Ed25519+ML-DSA-44 capability tokens", () => {
  it("generates FIPS-sized hybrid keys and a verifying root token", () => {
    const issuer = generateHybridSigner();
    const worker = generateHybridSigner();
    expect(len(issuer.publicKey.ed25519)).toBe(32);
    expect(len(issuer.publicKey.mlDsa44)).toBe(1312);
    expect(len(issuer.secretKey.mlDsa44)).toBe(2560);
    expect(hybridPublicFromSecret(issuer.secretKey)).toEqual(issuer.publicKey);

    const token = issueRoot(issuer, worker);
    expect(token.schema).toBe(CAPABILITY_SCHEMA);
    expect(token.alg).toBe(HYBRID_SIGNATURE_ALG);
    expect(len(token.signature.ed25519)).toBe(64);
    expect(len(token.signature.mlDsa44)).toBe(2420);
    expect(token.claims).toMatchObject({ depth: 0, parentTokenHash: null, requirePq: true, subject: "worker-a" });

    const verified = verifyCapabilityToken(token, { now: NOW });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.tokenHash).toBe(capabilityTokenHash(token));
      expect(len(verified.tokenHash)).toBe(32);
    }
    expect(verifyCapabilityToken(JSON.parse(JSON.stringify(token)) as unknown, { now: NOW }).ok).toBe(true);
  });

  it("fails closed on a classical-only downgrade when requirePq is true", () => {
    const issuer = generateHybridSigner();
    const worker = generateHybridSigner();
    const token = issueRoot(issuer, worker);

    const missingPq = JSON.parse(JSON.stringify(token)) as { signature: { ed25519: string; mlDsa44?: string } };
    delete missingPq.signature.mlDsa44;
    expect(verifyCapabilityToken(missingPq, { now: NOW })).toMatchObject({ ok: false, code: "pq_downgrade" });
    expect(verifyCapabilityToken({ ...token, alg: "Ed25519" }, { now: NOW })).toMatchObject({
      ok: false,
      code: "pq_downgrade",
    });

    const pqOptOut = issueRoot(issuer, worker, { requirePq: false });
    expect(verifyCapabilityToken(pqOptOut, { now: NOW }).ok).toBe(true);
    expect(verifyCapabilityToken(pqOptOut, { now: NOW, requirePq: true })).toMatchObject({
      ok: false,
      code: "pq_downgrade",
    });
  });

  it("rejects tampered signatures and tampered claims", () => {
    const issuer = generateHybridSigner();
    const worker = generateHybridSigner();
    const token = issueRoot(issuer, worker);

    const badEd = { ...token, signature: { ...token.signature, ed25519: flip(token.signature.ed25519) } };
    const badPq = { ...token, signature: { ...token.signature, mlDsa44: flip(token.signature.mlDsa44) } };
    expect(verifyCapabilityToken(badEd, { now: NOW })).toMatchObject({ ok: false, code: "signature_invalid" });
    expect(verifyCapabilityToken(badPq, { now: NOW })).toMatchObject({ ok: false, code: "signature_invalid" });
    expect(verifyCapabilityToken({ ...token, claims: { ...token.claims, maxBudgetUsd: 500 } }, { now: NOW })).toMatchObject({
      ok: false,
      code: "signature_invalid",
    });
    expect(verifyCapabilityToken({ ...token, claims: { ...token.claims, subject: "worker-b" } }, { now: NOW })).toMatchObject({
      ok: false,
      code: "signature_invalid",
    });
  });

  it("rejects expired and not-yet-valid tokens", () => {
    const token = issueRoot(generateHybridSigner(), generateHybridSigner());
    expect(verifyCapabilityToken(token, { now: EXPIRES })).toMatchObject({ ok: false, code: "expired_token" });
    expect(verifyCapabilityToken(token, { now: new Date(Date.parse(EXPIRES) + 1) })).toMatchObject({
      ok: false,
      code: "expired_token",
    });
    expect(verifyCapabilityToken(token, { now: new Date(NOW.getTime() - 1) })).toMatchObject({
      ok: false,
      code: "not_yet_valid",
    });
  });

  it("rejects structurally malformed tokens and signer key mismatches", () => {
    const issuer = generateHybridSigner();
    const other = generateHybridSigner();
    const worker = generateHybridSigner();
    const token = issueRoot(issuer, worker);

    expect(verifyCapabilityToken(null, { now: NOW })).toMatchObject({ ok: false, code: "invalid_token" });
    expect(verifyCapabilityToken({ ...token, schema: "other" }, { now: NOW })).toMatchObject({ ok: false, code: "invalid_token" });
    expect(verifyCapabilityToken({ ...token, claims: { ...token.claims, depth: 1 } }, { now: NOW })).toMatchObject({
      ok: false,
      code: "invalid_token",
    });
    expect(
      verifyCapabilityToken({ ...token, claims: { ...token.claims, allowedTools: ["a", "a"] } }, { now: NOW }),
    ).toMatchObject({ ok: false, code: "invalid_token" });
    expect(verifyCapabilityToken({ ...token, claims: { ...token.claims, tokenId: "" } }, { now: NOW })).toMatchObject({
      ok: false,
      code: "invalid_token",
    });

    expect(() => issueRoot({ publicKey: issuer.publicKey, secretKey: other.secretKey } as HybridSigner, worker)).toThrowError(
      PqDelegationError,
    );
    let caught: unknown;
    try {
      issueRoot({ publicKey: issuer.publicKey, secretKey: { ...issuer.secretKey, mlDsa44: "not-a-key" } } as HybridSigner, worker);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PqDelegationError);
    expect((caught as PqDelegationError).code).toBe("key_mismatch");
  });
});

describe("monotonic capability attenuation chain", () => {
  it("attenuates root -> worker -> sub-worker and verifies the pinned chain", () => {
    const { orchestrator, sub, root, workerToken } = chainSetup();
    const leafSigner = generateHybridSigner();
    const subResult = leafOf(workerToken, sub, "leaf", { subjectPublicKey: leafSigner.publicKey, maxBudgetUsd: 2 });
    expect(subResult.ok).toBe(true);
    if (!subResult.ok) return;
    expect(subResult.token.claims.depth).toBe(2);
    expect(subResult.token.claims.parentTokenHash).toBe(capabilityTokenHash(workerToken));
    expect(subResult.token.claims.issuer).toBe("sub-worker-b");
    expect(subResult.token.claims.allowedTools).toEqual(["read_file"]);

    const chain = verifyDelegationChain([root, workerToken, subResult.token], {
      rootPublicKey: orchestrator.publicKey,
      now: NOW,
    });
    expect(chain.ok).toBe(true);
    if (chain.ok) {
      expect(chain.count).toBe(3);
      expect(chain.leaf.depth).toBe(2);
      expect(chain.leaf.maxBudgetUsd).toBe(2);
      expect(chain.tokenHashes).toEqual([
        capabilityTokenHash(root),
        capabilityTokenHash(workerToken),
        capabilityTokenHash(subResult.token),
      ]);
    }
  });

  it("rejects scope escalation: new tool, higher budget, longer expiry", () => {
    const { worker, sub, root } = chainSetup();
    const base = { subject: "sub-worker-b", subjectPublicKey: sub.publicKey, allowedTools: ["read_file"], maxBudgetUsd: 2, expiresAt: LATER };
    const attempts = [
      { ...base, tokenId: "tok-tool", allowedTools: ["read_file", "delete_everything"] },
      { ...base, tokenId: "tok-budget", maxBudgetUsd: 5.01 },
      { ...base, tokenId: "tok-expiry", expiresAt: "2027-01-02T02:00:00.000Z" },
    ];
    for (const request of attempts) {
      expect(attenuateCapabilityToken(root, worker.secretKey, request, { now: NOW })).toMatchObject({
        ok: false,
        code: "scope_escalation",
      });
    }
  });

  it("rejects non-attenuating children, PQ opt-out, wrong signer and expired children", () => {
    const { worker, sub, root } = chainSetup();
    const base = { subject: "sub-worker-b", subjectPublicKey: sub.publicKey, maxBudgetUsd: 1, expiresAt: LATER };

    const identical = attenuateCapabilityToken(
      root,
      worker.secretKey,
      {
        tokenId: "tok-same",
        subject: "sub-worker-b",
        subjectPublicKey: sub.publicKey,
        allowedTools: root.claims.allowedTools,
        maxBudgetUsd: root.claims.maxBudgetUsd,
        expiresAt: root.claims.expiresAt,
      },
      { now: NOW },
    );
    expect(identical).toMatchObject({ ok: false, code: "attenuation_required" });

    expect(
      attenuateCapabilityToken(root, worker.secretKey, { ...base, tokenId: "tok-lax", allowedTools: ["read_file"], requirePq: false }, { now: NOW }),
    ).toMatchObject({ ok: false, code: "pq_downgrade" });
    expect(
      attenuateCapabilityToken(root, sub.secretKey, { ...base, tokenId: "tok-signer", allowedTools: ["read_file"] }, { now: NOW }),
    ).toMatchObject({ ok: false, code: "key_mismatch" });
    expect(
      attenuateCapabilityToken(
        root,
        worker.secretKey,
        { ...base, tokenId: "tok-past", allowedTools: ["read_file"], issuedAt: NOW.toISOString() },
        { now: "2027-01-02T00:45:00.000Z" },
      ),
    ).toMatchObject({ ok: false, code: "expired_token" });
  });

  it("rejects broken chains: wrong root pin, wrong depth, altered leaf, wrong parent link", () => {
    const { orchestrator, worker, sub, root, workerToken } = chainSetup();
    const leaf = leafOf(workerToken, sub, "leaf");
    if (!leaf.ok) throw new Error("setup failed");
    const chain = [root, workerToken, leaf.token];

    expect(verifyDelegationChain(chain, { rootPublicKey: worker.publicKey, now: NOW })).toMatchObject({
      ok: false,
      code: "key_mismatch",
      index: 0,
    });
    expect(verifyDelegationChain([root, leaf.token], { rootPublicKey: orchestrator.publicKey, now: NOW })).toMatchObject({
      ok: false,
      code: "depth_invalid",
      index: 1,
    });
    expect(verifyDelegationChain([workerToken, root, leaf.token], { rootPublicKey: orchestrator.publicKey, now: NOW })).toMatchObject({
      ok: false,
      code: "depth_invalid",
      index: 0,
    });

    const relinked = { ...leaf.token, claims: { ...leaf.token.claims, parentTokenHash: capabilityTokenHash(root) } };
    expect(verifyDelegationChain([root, workerToken, relinked], { rootPublicKey: orchestrator.publicKey, now: NOW })).toMatchObject({
      ok: false,
      code: "signature_invalid",
      index: 2,
    });
    expect(verifyDelegationChain(chain, { rootPublicKey: orchestrator.publicKey, now: EXPIRES })).toMatchObject({
      ok: false,
      code: "expired_token",
      index: 0,
    });
    expect(verifyDelegationChain([], { rootPublicKey: orchestrator.publicKey, now: NOW })).toMatchObject({
      ok: false,
      code: "chain_broken",
    });
    expect(
      verifyDelegationChain([root], { rootPublicKey: { ...orchestrator.publicKey, ed25519: "AA" }, now: NOW }),
    ).toMatchObject({ ok: false, code: "key_mismatch" });
  });

  it("rejects a validly signed sibling spliced in place of the real parent (parent_hash_mismatch)", () => {
    const orchestrator = generateHybridSigner();
    const worker = generateHybridSigner();
    const sub = generateHybridSigner();
    const root = issueRoot(orchestrator, worker);
    const narrow = { subject: "sub-worker-b", subjectPublicKey: sub.publicKey, allowedTools: ["read_file", "grep"], expiresAt: LATER };
    const parent = attenuateCapabilityToken(root, worker.secretKey, { ...narrow, tokenId: "tok-parent", maxBudgetUsd: 2 }, { now: NOW });
    const sibling = attenuateCapabilityToken(root, worker.secretKey, { ...narrow, tokenId: "tok-sibling", maxBudgetUsd: 3 }, { now: NOW });
    if (!parent.ok || !sibling.ok) throw new Error("setup failed");
    const child = leafOf(parent.token, sub, "leaf");
    if (!child.ok) throw new Error("setup failed");
    expect(capabilityTokenHash(parent.token)).not.toBe(capabilityTokenHash(sibling.token));

    expect(
      verifyDelegationChain([root, sibling.token, child.token], { rootPublicKey: orchestrator.publicKey, now: NOW }),
    ).toMatchObject({ ok: false, code: "parent_hash_mismatch", index: 2 });
    expect(verifyDelegationChain([root, parent.token, child.token], { rootPublicKey: orchestrator.publicKey, now: NOW }).ok).toBe(true);
  });

  it("rejects a child whose issuer name does not match the parent subject even though its signature verifies", () => {
    const orchestrator = generateHybridSigner();
    const worker = generateHybridSigner();
    const leaf = generateHybridSigner();
    const rootA = issueRoot(orchestrator, worker);
    const rootB = issueRoot(orchestrator, worker, { tokenId: "tok-root-b", subject: "worker-b" });
    const childB = attenuateCapabilityToken(
      rootB,
      worker.secretKey,
      {
        tokenId: "tok-child-b",
        subject: "leaf",
        subjectPublicKey: leaf.publicKey,
        allowedTools: ["read_file"],
        maxBudgetUsd: 1,
        expiresAt: LATER,
      },
      { now: NOW },
    );
    if (!childB.ok) throw new Error("setup failed");
    expect(childB.token.claims.issuer).toBe("worker-b");
    expect(verifyCapabilityToken(childB.token, { now: NOW }).ok).toBe(true);
    expect(verifyDelegationChain([rootA, childB.token], { rootPublicKey: orchestrator.publicKey, now: NOW })).toMatchObject({
      ok: false,
      code: "chain_broken",
      index: 1,
    });
  });
});

describe("hybrid X25519+ML-KEM-768 sealed handoff envelopes", () => {
  function setupKem(): { recipient: HybridKemKeyPair; stranger: HybridKemKeyPair } {
    return { recipient: generateHybridKemKeyPair(), stranger: generateHybridKemKeyPair() };
  }

  it("round-trips a sensitive handoff payload with FIPS-sized envelope fields", () => {
    const { recipient } = setupKem();
    expect(len(recipient.publicKey.x25519)).toBe(32);
    expect(len(recipient.publicKey.mlKem768)).toBe(1184);
    expect(len(recipient.secretKey.mlKem768)).toBe(2400);

    const payload = { approval: { requestId: "apr-1", amountUsd: 499, note: "wire transfer: approved pending second signer" }, nested: [1, 2, { pq: true }] };
    const envelope = sealHandoffEnvelope(recipient.publicKey, payload, CONTEXT);
    expect(envelope.schema).toBe(SEALED_ENVELOPE_SCHEMA);
    expect(envelope.alg).toBe(SEALED_ENVELOPE_ALG);
    expect(envelope.alg).toBe("X25519+ML-KEM-768+AES-256-GCM");
    expect(len(envelope.ephemeralX25519)).toBe(32);
    expect(len(envelope.mlKemCiphertext)).toBe(1088);
    expect(len(envelope.nonce)).toBe(12);
    const plainBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    expect(len(envelope.ciphertext)).toBe(plainBytes + 16);
    expect(Buffer.from(envelope.ciphertext, "base64url").toString("utf8")).not.toContain("wire transfer");

    expect(openHandoffEnvelope(JSON.parse(JSON.stringify(envelope)) as unknown, recipient.secretKey, CONTEXT)).toEqual({
      ok: true,
      code: "ok",
      payload,
      context: CONTEXT,
    });

    const twice = sealHandoffEnvelope(recipient.publicKey, payload, CONTEXT);
    expect(twice.ephemeralX25519).not.toBe(envelope.ephemeralX25519);
    expect(twice.mlKemCiphertext).not.toBe(envelope.mlKemCiphertext);
    expect(twice.nonce).not.toBe(envelope.nonce);
    expect(twice.ciphertext).not.toBe(envelope.ciphertext);
    expect(openHandoffEnvelope(twice, recipient.secretKey, CONTEXT)).toMatchObject({ ok: true });
  });

  it("binds traceId, senderId and recipientId in the AEAD additional data", () => {
    const { recipient } = setupKem();
    const envelope = sealHandoffEnvelope(recipient.publicKey, { dot: "ship" }, CONTEXT);
    for (const changed of [
      { ...CONTEXT, traceId: "trace-other" },
      { ...CONTEXT, senderId: "mallory" },
      { ...CONTEXT, recipientId: "worker-b" },
    ]) {
      expect(openHandoffEnvelope(envelope, recipient.secretKey, changed)).toMatchObject({ ok: false, code: "aad_mismatch" });
    }
    // Header context swapped after sealing: the recomputed AAD makes GCM reject the tag.
    const swapped = { ...envelope, senderId: "mallory" };
    expect(openHandoffEnvelope(swapped, recipient.secretKey, { ...CONTEXT, senderId: "mallory" })).toMatchObject({
      ok: false,
      code: "decrypt_failed",
    });
  });

  it("rejects tampering with ciphertext, nonce, KEM fields and metadata", () => {
    const { recipient } = setupKem();
    const envelope = sealHandoffEnvelope(recipient.publicKey, { secret: "approve 40" }, CONTEXT);
    const ctLen = len(envelope.ciphertext);
    const tampered: Array<[string, Record<string, unknown>, string]> = [
      ["ciphertext", { ...envelope, ciphertext: flip(envelope.ciphertext, ctLen - 1) }, "decrypt_failed"],
      ["nonce", { ...envelope, nonce: flip(envelope.nonce) }, "decrypt_failed"],
      ["mlKemCiphertext", { ...envelope, mlKemCiphertext: flip(envelope.mlKemCiphertext, 100) }, "decrypt_failed"],
      ["ephemeralX25519", { ...envelope, ephemeralX25519: flip(envelope.ephemeralX25519) }, "decrypt_failed"],
      ["truncated ciphertext", { ...envelope, ciphertext: Buffer.alloc(16).toString("base64url") }, "invalid_envelope"],
      ["bad nonce size", { ...envelope, nonce: "AAAA" }, "invalid_envelope"],
      ["schema", { ...envelope, schema: "dirgha.pq-sealed-handoff.v0" }, "invalid_envelope"],
      ["classical-only alg", { ...envelope, alg: "X25519+AES-256-GCM" }, "pq_downgrade"],
    ];
    for (const [label, candidate, code] of tampered) {
      expect(openHandoffEnvelope(candidate, recipient.secretKey, CONTEXT), label).toMatchObject({ ok: false, code });
    }
    expect(openHandoffEnvelope(null, recipient.secretKey, CONTEXT)).toMatchObject({ ok: false, code: "invalid_envelope" });
    expect(openHandoffEnvelope(envelope, recipient.secretKey, { ...CONTEXT, traceId: "" })).toMatchObject({
      ok: false,
      code: "invalid_envelope",
    });
  });

  it("fails closed for a different recipient key and for malformed seal inputs", () => {
    const { recipient, stranger } = setupKem();
    const envelope = sealHandoffEnvelope(recipient.publicKey, { a: 1 }, CONTEXT);
    expect(openHandoffEnvelope(envelope, stranger.secretKey, CONTEXT)).toMatchObject({ ok: false, code: "decrypt_failed" });
    expect(openHandoffEnvelope(envelope, { ...recipient.secretKey, mlKem768: "short" }, CONTEXT)).toMatchObject({
      ok: false,
      code: "invalid_envelope",
    });

    expect(() => sealHandoffEnvelope({ ...recipient.publicKey, alg: "X25519" } as never, { a: 1 }, CONTEXT)).toThrowError(PqDelegationError);
    expect(() => sealHandoffEnvelope(recipient.publicKey, { a: 1 }, { ...CONTEXT, senderId: " " })).toThrowError(PqDelegationError);
    expect(() => sealHandoffEnvelope(recipient.publicKey, undefined, CONTEXT)).toThrowError(PqDelegationError);
  });
});

describe("measured timings (microseconds per operation, real primitives)", () => {
  it("records benchmark timings for issuance, attenuation, chain verification, seal and open", () => {
    const rows: { op: string; iterations: number; perOpUs: number }[] = [];
    const bench = (op: string, iterations: number, run: () => void): void => {
      for (let i = 0; i < Math.min(iterations, 3); i += 1) run();
      const started = process.hrtime.bigint();
      for (let i = 0; i < iterations; i += 1) run();
      const elapsedNs = Number(process.hrtime.bigint() - started);
      rows.push({ op, iterations, perOpUs: Math.round((elapsedNs / iterations / 1000) * 100) / 100 });
    };

    const issuer = generateHybridSigner();
    const worker = generateHybridSigner();
    const sub = generateHybridSigner();
    const leaf = generateHybridSigner();
    const root = issueRoot(issuer, worker);
    const workerResult = attenuateCapabilityToken(
      root,
      worker.secretKey,
      {
        tokenId: "b-worker",
        subject: "sub-worker-b",
        subjectPublicKey: sub.publicKey,
        allowedTools: ["read_file", "grep"],
        maxBudgetUsd: 2,
        expiresAt: LATER,
      },
      { now: NOW },
    );
    if (!workerResult.ok) throw new Error("setup failed");
    const leafResult = attenuateCapabilityToken(
      workerResult.token,
      sub.secretKey,
      {
        tokenId: "b-sub",
        subject: "leaf",
        subjectPublicKey: leaf.publicKey,
        allowedTools: ["read_file"],
        maxBudgetUsd: 1,
        expiresAt: LATER,
      },
      { now: NOW },
    );
    if (!leafResult.ok) throw new Error("setup failed");

    const recipient = generateHybridKemKeyPair();
    const payload = { approval: { requestId: "apr-bench", amountUsd: 499, lines: ["a", "b", "c"] } };
    const sealed = sealHandoffEnvelope(recipient.publicKey, payload, CONTEXT);

    bench("hybrid signer keygen (Ed25519+ML-DSA-44)", 10, () => void generateHybridSigner());
    bench("hybrid KEM keygen (X25519+ML-KEM-768)", 10, () => void generateHybridKemKeyPair());
    bench("issue root capability token", 20, () => void issueRoot(issuer, worker));
    bench("attenuate capability token", 20, () =>
      void attenuateCapabilityToken(
        workerResult.token,
        sub.secretKey,
        {
          tokenId: "b-att",
          subject: "leaf",
          subjectPublicKey: leaf.publicKey,
          allowedTools: ["read_file"],
          maxBudgetUsd: 1,
          expiresAt: "2027-01-02T00:20:00.000Z",
        },
        { now: NOW },
      ),
    );
    bench("verify single capability token", 50, () => void verifyCapabilityToken(leafResult.token, { now: NOW }));
    bench("verify 3-token delegation chain", 50, () =>
      void verifyDelegationChain([root, workerResult.token, leafResult.token], { rootPublicKey: issuer.publicKey, now: NOW }),
    );
    bench("seal handoff envelope (KEM encaps + AES-256-GCM)", 50, () => void sealHandoffEnvelope(recipient.publicKey, payload, CONTEXT));
    bench("open handoff envelope (KEM decaps + AES-256-GCM)", 50, () => void openHandoffEnvelope(sealed, recipient.secretKey, CONTEXT));

    const summary = rows.map((row) => `${row.op}: ${row.perOpUs} us/op (${row.iterations} iters)`).join("\n");
    console.info(`[pq-delegation benchmark]\n${summary}`);
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.perOpUs).toBeGreaterThan(0);
      expect(row.perOpUs).toBeLessThan(250_000);
    }
  }, 30_000);
});
