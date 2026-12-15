import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ApprovalRecord, ControlPlaneEvent, TraceRecord } from "./controlPlaneContract";
import { ControlPlaneClient, ControlPlaneError } from "./controlPlaneClient";
import {
  useApprovalQueue,
  useEvidenceBundle,
  useEvidenceBundles,
  useStackHealth,
  useTraceLedger,
} from "./useControlPlane";

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "bash",
    action: "shell.run",
    target: "git push origin main",
    input: { command: "git push origin main" },
    hostDigest: "d".repeat(64),
    ruleId: "s2-push",
    ttlSeconds: 45,
    requestedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 44_000).toISOString(),
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    decisionSignature: null,
    secondsRemaining: 44,
    ...overrides,
  };
}

const trace: TraceRecord = {
  id: "trc_1",
  workspaceId: "wsp_1",
  source: "demo",
  traceId: "trace-demo-1",
  entryCount: 1,
  chainHead: "h".repeat(64),
  signerFingerprint: "f".repeat(64),
  valid: true,
  verificationReason: null,
  createdAt: new Date().toISOString(),
  publicKeyPem: "-----BEGIN PUBLIC KEY-----",
  entries: [],
  document: {
    schemaVersion: "dirgha.lokahi-trace.v1",
    entries: [{ seq: 0, reason: "kept", hash: "e".repeat(64) }],
  },
};

describe("useApprovalQueue", () => {
  it("reports a 410 decision as an expired row with the server's refusal", async () => {
    const decide = vi.fn(async () => {
      throw new ControlPlaneError("expired", "The approval window has expired", 410, "gone");
    });
    const stub = {
      approvals: vi.fn(async () => ({
        approvals: [approval()],
        serverTime: new Date().toISOString(),
      })),
      decide,
    } as unknown as ControlPlaneClient;

    const { result } = renderHook(() => useApprovalQueue(stub, "wsp_1", true, null));
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));

    await act(async () => {
      await result.current.decide("apr_1", "approve");
    });

    expect(decide).toHaveBeenCalledWith("apr_1", "approve");
    expect(result.current.approvals[0]?.status).toBe("expired");
    expect(result.current.notices.apr_1).toContain("410");
    expect(result.current.deciding.apr_1).toBeUndefined();
  });

  it("applies an approval event in place and starts its countdown", async () => {
    const stub = {
      approvals: vi.fn(async () => ({ approvals: [], serverTime: new Date().toISOString() })),
      decide: vi.fn(),
    } as unknown as ControlPlaneClient;

    const { result, rerender } = renderHook(
      ({ event }: { event: ControlPlaneEvent | null }) =>
        useApprovalQueue(stub, "wsp_1", true, event),
      { initialProps: { event: null as ControlPlaneEvent | null } },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    rerender({
      event: {
        id: "evt_1",
        workspaceId: "wsp_1",
        type: "approval.requested",
        payload: approval({ id: "apr_live" }),
        createdAt: new Date().toISOString(),
      },
    });

    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    expect(result.current.approvals[0]?.id).toBe("apr_live");
  });
});

describe("useTraceLedger", () => {
  it("verifies a deliberately mutated copy and keeps the verdict for it", async () => {
    const verify = vi.fn(async () => ({
      valid: false,
      chainValid: false,
      checkedCount: 1,
      failedIndex: 0,
      reason: "chain_broken_at_index_0",
    }));
    const stub = {
      traces: vi.fn(async () => ({
        traces: [trace],
        counts: { total: 1, valid: 1, invalid: 0 },
      })),
      trace: vi.fn(async () => trace),
      verify,
    } as unknown as ControlPlaneClient;

    const { result } = renderHook(() => useTraceLedger(stub, "wsp_1", true, null));
    await waitFor(() => expect(result.current.ledger?.counts.total).toBe(1));

    await act(async () => {
      result.current.select("trc_1");
    });
    await waitFor(() => expect(result.current.selected?.id).toBe("trc_1"));

    await act(async () => {
      await result.current.verifyTampered(trace.document, trace.publicKeyPem);
    });

    const [posted] = verify.mock.calls[0] as unknown as [Record<string, unknown>];
    const postedEntries = posted.entries as Array<{ reason: string }>;
    expect(postedEntries[0]?.reason).toContain("altered after signing");
    expect(result.current.verification.result?.valid).toBe(false);
    expect(result.current.verification.result?.failedIndex).toBe(0);
    expect(result.current.verification.tampered?.entryIndex).toBe(0);
  });

  it("says so when the record has no entry to tamper with", async () => {
    const verify = vi.fn();
    const stub = {
      traces: vi.fn(async () => ({ traces: [trace], counts: { total: 1, valid: 1, invalid: 0 } })),
      trace: vi.fn(async () => trace),
      verify,
    } as unknown as ControlPlaneClient;

    const { result } = renderHook(() => useTraceLedger(stub, "wsp_1", true, null));
    await waitFor(() => expect(result.current.ledger?.counts.total).toBe(1));

    await act(async () => {
      await result.current.verifyTampered({ verdict: "ALLOW" }, "key");
    });

    // Nothing was altered, so nothing was sent to the server...
    expect(verify).not.toHaveBeenCalled();
    expect(result.current.verification.running).toBe(false);
    expect(result.current.verification.result).toBeNull();
    expect(result.current.verification.tampered).toBeNull();
    // ...and the drawer is not left with a button that appears to do nothing.
    expect(result.current.verification.error?.message).toContain(
      "no trace entry to alter",
    );
  });

  it("keeps the valid verdict for the untampered bundle", async () => {
    const verify = vi.fn(async () => ({
      valid: true,
      chainValid: true,
      signatureValid: true,
      checkedCount: 1,
    }));
    const stub = {
      traces: vi.fn(async () => ({ traces: [trace], counts: { total: 1, valid: 1, invalid: 0 } })),
      trace: vi.fn(async () => trace),
      verify,
    } as unknown as ControlPlaneClient;

    const { result } = renderHook(() => useTraceLedger(stub, "wsp_1", true, null));
    await waitFor(() => expect(result.current.ledger?.counts.total).toBe(1));

    await act(async () => {
      await result.current.verify(trace.document, trace.publicKeyPem);
    });

    expect(result.current.verification.result?.valid).toBe(true);
    expect(result.current.verification.result?.checkedCount).toBe(1);
    expect(result.current.verification.tampered).toBeNull();
  });
});

describe("useEvidenceBundles / useEvidenceBundle", () => {
  const summary = {
    id: "evb_1",
    workspaceId: "wsp_1",
    bundleId: "bundle-1",
    bundleDigest: "a".repeat(64),
    receiptCount: 2,
    signerFingerprint: null,
    verified: true,
    createdAt: new Date().toISOString(),
  };

  it("loads the bundle list and reloads on an evidence.ingested event", async () => {
    const evidenceBundles = vi.fn(async () => ({ bundles: [summary] }));
    const stub = { evidenceBundles } as unknown as ControlPlaneClient;

    const { result, rerender } = renderHook(
      ({ event }: { event: ControlPlaneEvent | null }) =>
        useEvidenceBundles(stub, "wsp_1", true, event),
      { initialProps: { event: null as ControlPlaneEvent | null } },
    );
    await waitFor(() => expect(result.current.bundles).toHaveLength(1));
    expect(result.current.error).toBeNull();

    rerender({
      event: {
        id: "evt_1",
        workspaceId: "wsp_1",
        type: "evidence.ingested",
        payload: {},
        createdAt: new Date().toISOString(),
      },
    });
    await waitFor(() => expect(evidenceBundles).toHaveBeenCalledTimes(2));
  });

  it("surfaces a failed load as a named error, never as an empty ok list", async () => {
    const stub = {
      evidenceBundles: vi.fn(async () => {
        throw new ControlPlaneError("forbidden", "Not a member", 403);
      }),
    } as unknown as ControlPlaneClient;

    const { result } = renderHook(() => useEvidenceBundles(stub, "wsp_1", true, null));
    await waitFor(() => expect(result.current.error?.kind).toBe("forbidden"));
    expect(result.current.bundles).toHaveLength(0);
    expect(result.current.loading).toBe(false);
  });

  it("fetches one bundle's document on selection and stays null without one", async () => {
    const detail = { ...summary, document: { schema: "dirgha.evidence-bundle/1", receipts: [] } };
    const evidenceBundle = vi.fn(async () => detail);
    const stub = { evidenceBundle } as unknown as ControlPlaneClient;

    const idle = renderHook(() => useEvidenceBundle(stub, "wsp_1", null, true));
    expect(idle.result.current.bundle).toBeNull();
    expect(evidenceBundle).not.toHaveBeenCalled();

    const { result } = renderHook(() => useEvidenceBundle(stub, "wsp_1", "evb_1", true));
    await waitFor(() => expect(result.current.bundle?.document.schema).toBeDefined());
    expect(evidenceBundle).toHaveBeenCalledWith("evb_1", "wsp_1", expect.any(AbortSignal));
  });
});

describe("useStackHealth", () => {
  it("holds the projection with stack null and named unknowns, not invented state", async () => {
    const health = {
      workspaceId: "wsp_1",
      generatedAt: new Date().toISOString(),
      status: "unknown",
      service: { name: "dirgha-control-plane", version: "0.1.0", database: "ok" },
      receiptSchema: "dirgha.decision-receipt/1",
      bundleSchema: "dirgha.evidence-bundle/1",
      checkpointSchema: "dirgha.evidence-checkpoint/1",
      stack: null,
      unknowns: ["stack lockfile not configured (DIRGHA_STACK_LOCK_PATH unset)"],
    };
    const stub = { stackHealth: vi.fn(async () => health) } as unknown as ControlPlaneClient;

    const { result } = renderHook(() => useStackHealth(stub, "wsp_1", true));
    await waitFor(() => expect(result.current.health?.stack).toBeNull());
    expect(result.current.health?.unknowns[0]).toMatch(/not configured/);
    expect(result.current.error).toBeNull();
  });

  it("surfaces a failed read as a named error", async () => {
    const stub = {
      stackHealth: vi.fn(async () => {
        throw new ControlPlaneError("unauthorized", "Sign in required", 401);
      }),
    } as unknown as ControlPlaneClient;

    const { result } = renderHook(() => useStackHealth(stub, "wsp_1", true));
    await waitFor(() => expect(result.current.error?.kind).toBe("unauthorized"));
    expect(result.current.health).toBeNull();
  });
});
