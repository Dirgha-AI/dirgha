/**
 * Unified approval contract (G8): digest binding + m-of-n quorum + expiry
 * window, with the historic 45s single-approver path as configuration.
 * Also pins the conformance-evaluator injection point.
 */
import { describe, expect, it } from "vitest";
import {
  APPROVAL_CONFIG_QUORUM_900S,
  APPROVAL_CONFIG_SINGLE_45S,
  createUnifiedApprovalTicket,
  validateApprovalConfig,
  verifyUnifiedApproval,
  type ApproverKeyRegistration,
} from "../approval-contract.js";
import { generateEd25519Keypair } from "../lokahi-crypto.js";
import { computeActionHash, evaluateLokahiConformance } from "../lokahi-conformance.js";

const TOOL = "gpu_compute";
const INPUT = { action: "provision", jurisdiction: "EU" };
const T0 = new Date("2026-12-10T12:00:00Z");

function ring() {
  const a = generateEd25519Keypair();
  const b = generateEd25519Keypair();
  const c = generateEd25519Keypair();
  const regs: ApproverKeyRegistration[] = [
    { approverId: "steward-a", publicKeyPem: a.publicKeyPem },
    { approverId: "steward-b", publicKeyPem: b.publicKeyPem },
    { approverId: "steward-c", publicKeyPem: c.publicKeyPem },
  ];
  const mint = (
    approverId: string,
    key: typeof a,
    opts: { input?: unknown; now?: Date; config?: typeof APPROVAL_CONFIG_QUORUM_900S } = {},
  ) =>
    createUnifiedApprovalTicket({
      tool: TOOL,
      input: opts.input ?? INPUT,
      approverId,
      approverPrivateKeyPem: key.privateKeyPem,
      config: opts.config ?? APPROVAL_CONFIG_QUORUM_900S,
      now: opts.now ?? T0,
    });
  return { a, b, c, regs, mint };
}

describe("unified approval contract (G8)", () => {
  it("preserves the 45s single-approver path as config (1-of-1, ttl 45)", () => {
    expect(APPROVAL_CONFIG_SINGLE_45S).toEqual({ m: 1, n: 1, ttlSeconds: 45 });
    expect(validateApprovalConfig(APPROVAL_CONFIG_SINGLE_45S)).toBeNull();
    const { a, regs, mint } = ring();
    const ticket = mint("steward-a", a, { config: APPROVAL_CONFIG_SINGLE_45S });
    const ok = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [ticket],
      config: APPROVAL_CONFIG_SINGLE_45S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:00:44Z"),
    });
    expect(ok.approved).toBe(true);
    expect(ok.reason).toBe("quorum_met");
    expect(ok.quorumMet).toBe(1);
    expect(ok.approvers).toEqual(["steward-a"]);

    // Same ticket at +46s: expired under the 45s window.
    const late = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [ticket],
      config: APPROVAL_CONFIG_SINGLE_45S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:00:46Z"),
    });
    expect(late.approved).toBe(false);
    expect(late.reason).toBe("approval_expired");
  });

  it("valid quorum passes: 2-of-3 distinct approvers inside the 900s window", () => {
    expect(APPROVAL_CONFIG_QUORUM_900S).toEqual({ m: 2, n: 3, ttlSeconds: 900 });
    const { a, b, regs, mint } = ring();
    const tickets = [mint("steward-a", a), mint("steward-b", b)];
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets,
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:14:00Z"), // T0 + 840s < 900s
    });
    expect(res.approved).toBe(true);
    expect(res.reason).toBe("quorum_met");
    expect(res.quorumMet).toBe(2);
    expect(res.quorumRequired).toBe(2);
    expect(res.approvers).toEqual(["steward-a", "steward-b"]);
    expect(res.actionDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("insufficient quorum refuses (1-of-3 for m=2)", () => {
    const { a, regs, mint } = ring();
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [mint("steward-a", a)],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:05:00Z"),
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("insufficient_quorum:1/2");
    expect(res.quorumMet).toBe(1);
  });

  it("digest mismatch refuses: ticket for a different payload does not count", () => {
    const { a, b, regs, mint } = ring();
    const other = mint("steward-a", a, { input: { action: "provision", jurisdiction: "US" } });
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [other],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:05:00Z"),
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("approval_digest_mismatch");

    // Mixed: one mismatched + one valid is still only 1-of-2.
    const mixed = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [other, mint("steward-b", b)],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:05:00Z"),
    });
    expect(mixed.approved).toBe(false);
    expect(mixed.reason).toBe("insufficient_quorum:1/2");
  });

  it("expired refuses: tickets verified after the 900s window close", () => {
    const { a, b, regs, mint } = ring();
    const tickets = [mint("steward-a", a), mint("steward-b", b)];
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets,
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:15:01Z"), // T0 + 901s
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("approval_expired");
    expect(res.quorumMet).toBe(0);
  });

  it("window opened at T0 closes at T0+ttl even if a ticket was minted later in-window", () => {
    const { a, b, regs, mint } = ring();
    // Minted at T0+800s with ttl 900 -> ticket itself expires T0+1700s, but
    // the round window (opened T0) closes at T0+900s.
    const lateMint = mint("steward-a", a, { now: new Date("2026-12-10T12:13:20Z") });
    const earlyMint = mint("steward-b", b);
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [earlyMint, lateMint],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      windowOpenedAt: T0,
      now: new Date("2026-12-10T12:15:00Z"), // exactly T0+900s
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("approval_window_closed_non_response");
  });

  it("a ticket whose lifetime exceeds the configured TTL does not count", () => {
    const { a, regs, mint } = ring();
    // 45s preset, but ticket minted with a 900s lifetime (via a wide config).
    const wide = mint("steward-a", a, { config: APPROVAL_CONFIG_QUORUM_900S });
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [wide],
      config: APPROVAL_CONFIG_SINGLE_45S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:00:10Z"),
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("approval_outside_configured_window");
  });

  it("same approver twice, or same key under two ids, counts once", () => {
    const { a, regs, mint } = ring();
    const t1 = mint("steward-a", a);
    const dup = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [t1, t1],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:05:00Z"),
    });
    expect(dup.approved).toBe(false);
    expect(dup.quorumMet).toBe(1);

    // Re-register B's key under a second id: still one key, one count.
    const bKeyOtherId: ApproverKeyRegistration[] = [
      ...regs,
      { approverId: "steward-a-alias", publicKeyPem: a.publicKeyPem },
    ];
    const aliasTicket = mint("steward-a-alias", a);
    const aliasRes = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [t1, aliasTicket],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: bKeyOtherId,
      now: new Date("2026-12-10T12:05:00Z"),
    });
    expect(aliasRes.approved).toBe(false);
    expect(aliasRes.quorumMet).toBe(1);
  });

  it("requester and agent-key self-approval are excluded from the ring", () => {
    const { a, b, regs, mint } = ring();
    const agent = generateEd25519Keypair();
    const selfTicket = mint("steward-a", a);
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [selfTicket, mint("steward-b", b)],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      requesterApproverId: "steward-a",
      now: new Date("2026-12-10T12:05:00Z"),
    });
    expect(res.approved).toBe(false);
    expect(res.approvers).toEqual(["steward-b"]);

    const agentTicket = createUnifiedApprovalTicket({
      tool: TOOL,
      input: INPUT,
      approverId: "steward-a",
      approverPrivateKeyPem: agent.privateKeyPem,
      config: APPROVAL_CONFIG_SINGLE_45S,
      now: T0,
    });
    const selfRes = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [agentTicket],
      config: APPROVAL_CONFIG_SINGLE_45S,
      trustedApprovers: [{ approverId: "steward-a", publicKeyPem: agent.publicKeyPem }],
      agentKeyFingerprint: agent.keyFingerprintSha256,
      now: new Date("2026-12-10T12:00:10Z"),
    });
    expect(selfRes.approved).toBe(false);
    expect(selfRes.reason).toBe("s2_self_approval_forbidden");
  });

  it("unregistered approver and bad configs refuse fail-closed", () => {
    const { a, regs, mint } = ring();
    const outsider = generateEd25519Keypair();
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [mint("outsider", outsider, { config: APPROVAL_CONFIG_SINGLE_45S })],
      config: APPROVAL_CONFIG_SINGLE_45S,
      trustedApprovers: regs,
      now: new Date("2026-12-10T12:00:10Z"),
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("approval_unregistered_approver");

    expect(validateApprovalConfig({ m: 0, n: 1, ttlSeconds: 45 })).toBe(
      "invalid_config:m_must_be_integer>=1",
    );
    expect(validateApprovalConfig({ m: 3, n: 2, ttlSeconds: 45 })).toBe(
      "invalid_config:n_must_be_integer>=m",
    );
    expect(validateApprovalConfig({ m: 1, n: 1, ttlSeconds: 7200 })).toContain("ttlSeconds");

    const thin = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [mint("steward-a", a)],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs.slice(0, 2),
      now: new Date("2026-12-10T12:00:10Z"),
    });
    expect(thin.approved).toBe(false);
    expect(thin.reason).toBe("insufficient_trusted_approvers_registered:2/3");
  });

  it("replay across calls is refused via the shared nonce store", () => {
    const { a, regs, mint } = ring();
    const usedNonces = new Set<string>();
    const ticket = mint("steward-a", a, { config: APPROVAL_CONFIG_SINGLE_45S });
    const first = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [ticket],
      config: APPROVAL_CONFIG_SINGLE_45S,
      trustedApprovers: regs,
      usedNonces,
      now: new Date("2026-12-10T12:00:10Z"),
    });
    expect(first.approved).toBe(true);
    const second = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [ticket],
      config: APPROVAL_CONFIG_SINGLE_45S,
      trustedApprovers: regs,
      usedNonces,
      now: new Date("2026-12-10T12:00:20Z"),
    });
    expect(second.approved).toBe(false);
    expect(second.reason).toBe("s2_approval_replay_detected");
  });

  it("ticket issued before the window opened does not count", () => {
    const { a, b, regs, mint } = ring();
    const early = mint("steward-a", a, { now: new Date("2026-12-10T11:59:00Z") });
    const inWindow = mint("steward-b", b);
    const res = verifyUnifiedApproval({
      tool: TOOL,
      input: INPUT,
      tickets: [early, inWindow],
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      windowOpenedAt: T0,
      now: new Date("2026-12-10T12:05:00Z"),
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("insufficient_quorum:1/2");
    expect(res.approvers).toEqual(["steward-b"]);
  });

  it("verifies against a stored action digest when the payload is not retained", () => {
    const { a, b, regs, mint } = ring();
    const tickets = [mint("steward-a", a), mint("steward-b", b)];
    const actionDigest = computeActionHash(TOOL, INPUT);
    const now = new Date("2026-12-10T12:05:00Z");
    const stored = verifyUnifiedApproval({
      tool: TOOL,
      input: null,
      actionDigest,
      tickets,
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now,
    });
    expect(stored.approved).toBe(true);
    expect(stored.actionDigest).toBe(actionDigest);

    // A digest that does not match the signed tickets refuses, even when the
    // tickets themselves are otherwise valid.
    const tampered = verifyUnifiedApproval({
      tool: TOOL,
      input: null,
      actionDigest: "0".repeat(64),
      tickets,
      config: APPROVAL_CONFIG_QUORUM_900S,
      trustedApprovers: regs,
      now,
    });
    expect(tampered.approved).toBe(false);
    expect(tampered.reason).toBe("approval_digest_mismatch");
  });

  it("drives evaluateLokahiConformance for irreversible tools via the injected verifier", () => {
    const { a, b, regs, mint } = ring();
    const manifest = {
      manifest_version: "1.1",
      signature: "ed25519:valid",
      expires: "2099-01-01T00:00:00Z",
      tools: { gpu_compute: { class: "irreversible" as const } },
    };
    const tickets = [mint("steward-a", a), mint("steward-b", b)];
    const verifier = (ctx: { tool: string; input: unknown; now: Date }) =>
      verifyUnifiedApproval({
        tool: ctx.tool,
        input: ctx.input,
        tickets,
        config: APPROVAL_CONFIG_QUORUM_900S,
        trustedApprovers: regs,
        now: ctx.now,
      });

    const pass = evaluateLokahiConformance({
      manifest,
      tool: TOOL,
      input: INPUT,
      approvalVerifier: verifier,
      now: new Date("2026-12-10T12:10:00Z"),
    });
    expect(pass.allowed).toBe(true);

    const short = evaluateLokahiConformance({
      manifest,
      tool: TOOL,
      input: INPUT,
      approvalVerifier: (ctx) =>
        verifyUnifiedApproval({
          tool: ctx.tool,
          input: ctx.input,
          tickets: tickets.slice(0, 1),
          config: APPROVAL_CONFIG_QUORUM_900S,
          trustedApprovers: regs,
          now: ctx.now,
        }),
      now: new Date("2026-12-10T12:10:00Z"),
    });
    expect(short.allowed).toBe(false);
    expect(short.reason).toBe("insufficient_quorum:1/2");
  });
});
