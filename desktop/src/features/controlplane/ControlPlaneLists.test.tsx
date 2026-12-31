import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ApprovalRecord, TraceLedger } from "./controlPlaneContract";
import { ApprovalsPanel } from "./ApprovalsPanel";
import { TracesPanel } from "./TracesPanel";
import type { TraceLedgerState } from "./useControlPlane";

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "bash",
    action: "shell.run",
    target: "git push origin main",
    input: { command: "git push origin main" },
    hostDigest: "ab".repeat(32),
    ruleId: "s2-push",
    ttlSeconds: 45,
    requestedAt: "2026-11-30T07:00:00.000Z",
    expiresAt: "2026-11-30T07:00:45.000Z",
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    decisionSignature: null,
    secondsRemaining: 45,
    ...overrides,
  };
}

function ledgerWith(count: number): TraceLedger {
  const traces = Array.from({ length: count }, (_, index) => ({
    id: `trc_${index + 1}`,
    workspaceId: "wsp_1",
    source: "demo",
    traceId: `trace-${index + 1}`,
    entryCount: index + 1,
    chainHead: "ab".repeat(32),
    signerFingerprint: null,
    valid: index % 2 === 0,
    verificationReason: null,
    createdAt: "2026-11-30T07:00:00.000Z",
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\n",
    entries: [],
    document: {},
  }));
  return { traces, counts: { total: count, valid: count, invalid: 0 } };
}

function tracesState(ledger: TraceLedger): TraceLedgerState {
  const select = vi.fn();
  return {
    ledger,
    loading: false,
    error: null,
    selected: null,
    detailLoading: false,
    detailError: null,
    selectedId: null,
    verification: { running: false, result: null, tampered: null, error: null },
    reload: vi.fn(),
    select,
    verify: vi.fn(),
    verifyTampered: vi.fn(),
  } as unknown as TraceLedgerState;
}

beforeAll(() => {
  initI18n();
  __setLocaleForTests("en");
});

afterEach(cleanup);

describe("control plane listbox widgets keyboard", () => {
  it("moves approval options with Arrow/Home/End and keeps one option tabbable", () => {
    const rows = [approval({ id: "apr_1" }), approval({ id: "apr_2" }), approval({ id: "apr_3" })];
    render(
      <ApprovalsPanel
        approvals={rows}
        offsetMs={0}
        loading={false}
        error={null}
        deciding={{}}
        notices={{}}
        stream="live"
        onDecide={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    const options = screen.getAllByRole("option") as HTMLButtonElement[];
    expect(options.map((option) => option.tabIndex)).toEqual([0, -1, -1]);

    options[0]!.focus();
    fireEvent.keyDown(options[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[1]);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    expect(options.map((option) => option.tabIndex)).toEqual([-1, 0, -1]);

    fireEvent.keyDown(options[1]!, { key: "End" });
    expect(document.activeElement).toBe(options[2]);
    expect(options[2]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(options[2]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[0]);
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(options[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(options[2]);
    fireEvent.keyDown(options[2]!, { key: "Home" });
    expect(document.activeElement).toBe(options[0]);
  });

  it("moves trace options with Arrow/Home/End and selects them on the ledger", () => {
    const state = tracesState(ledgerWith(3));
    render(<TracesPanel ledger={state} />);
    const options = screen.getAllByRole("option") as HTMLButtonElement[];
    expect(options.map((option) => option.tabIndex)).toEqual([0, -1, -1]);

    options[0]!.focus();
    fireEvent.keyDown(options[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[1]);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    expect(state.select).toHaveBeenLastCalledWith("trc_2");

    fireEvent.keyDown(options[1]!, { key: "End" });
    expect(document.activeElement).toBe(options[2]);
    expect(state.select).toHaveBeenLastCalledWith("trc_3");
    expect(options.map((option) => option.tabIndex)).toEqual([-1, -1, 0]);

    fireEvent.keyDown(options[2]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[0]);
    expect(state.select).toHaveBeenLastCalledWith("trc_1");

    fireEvent.keyDown(options[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(options[2]);
    fireEvent.keyDown(options[2]!, { key: "Home" });
    expect(document.activeElement).toBe(options[0]);
  });
});
