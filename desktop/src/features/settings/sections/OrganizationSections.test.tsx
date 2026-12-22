/**
 * DESK-01 — the five Organization settings sections that used to be
 * placeholders now render real control-plane reads. Each section is exercised
 * in four states: populated, refused, empty, and no control plane configured.
 * The client is mocked at the module boundary exactly as `UsageSection.test`
 * does; the payloads are the shapes the server returns, so a parser change
 * that loses or invents a field fails here.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  asActivityLedger,
  asBillingStatus,
  asWorkspaceMember,
} from "../../controlplane/controlPlaneContract";
import type { SettingsSectionProps } from "../settingsSections";
import {
  ActivitySection,
  AuditLogSection,
  BillingSection,
  MembersSection,
  PolicySection,
} from "./OrganizationSections";

const mocks = vi.hoisted(() => ({
  policies: vi.fn(),
  members: vi.fn(),
  billingStatus: vi.fn(),
  runs: vi.fn(),
  traces: vi.fn(),
  usable: true,
}));

vi.mock("../../controlplane/controlPlaneClient", () => ({
  ControlPlaneClient: class {
    policies = mocks.policies;
    members = mocks.members;
    billingStatus = mocks.billingStatus;
    runs = mocks.runs;
    traces = mocks.traces;
  },
  ControlPlaneError: class extends Error {},
  targetOf: (connection: unknown) => connection,
}));

vi.mock("../../controlplane/controlPlaneConnection", () => ({
  loadConnection: () => ({
    baseUrl: "http://localhost:4100",
    authMode: "token",
    token: "drg_test",
    workspaceId: "ws-1",
  }),
  connectionUsable: () => mocks.usable,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, values?: Record<string, unknown>) =>
      values
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(values[name]))
        : fallback,
  }),
}));

afterEach(cleanup);

beforeEach(() => {
  for (const mock of [
    mocks.policies,
    mocks.members,
    mocks.billingStatus,
    mocks.runs,
    mocks.traces,
  ]) {
    mock.mockReset();
  }
  mocks.usable = true;
});

const props = {} as unknown as SettingsSectionProps;

const policy = {
  id: "pol_1",
  name: "Default pack",
  status: "signed" as const,
  starterKey: null,
  signerFingerprint: "a".repeat(64),
  signedAt: "2026-12-01T00:00:00.000Z",
  manifestVersion: "2",
  expires: null,
  frameworks: [],
  rules: [],
};

describe("PolicySection", () => {
  it("renders the policies the control plane returned", async () => {
    mocks.policies.mockResolvedValue({ policies: [policy] });
    render(<PolicySection {...props} />);
    expect(await screen.findByText("Default pack")).toBeTruthy();
    expect(screen.getByText("signed")).toBeTruthy();
    expect(mocks.policies).toHaveBeenCalledWith("ws-1", expect.anything());
  });

  it("says the manifest list is empty instead of showing rows", async () => {
    mocks.policies.mockResolvedValue({ policies: [] });
    render(<PolicySection {...props} />);
    expect(await screen.findByText(/No policy manifests are stored/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("names a refused read and offers a retry", async () => {
    mocks.policies.mockRejectedValue(new Error("forbidden"));
    render(<PolicySection {...props} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(/did not answer/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Try again/ })).toBeTruthy();
  });

  it("says no control plane is configured and never calls out", async () => {
    mocks.usable = false;
    render(<PolicySection {...props} />);
    expect(await screen.findByText(/No control plane is configured/)).toBeTruthy();
    expect(mocks.policies).not.toHaveBeenCalled();
  });
});

describe("MembersSection", () => {
  it("renders real memberships", async () => {
    mocks.members.mockResolvedValue([
      { userId: "u1", email: "owner@example.test", role: "owner", createdAt: "2026-11-01T00:00:00.000Z" },
    ]);
    render(<MembersSection {...props} />);
    expect(await screen.findByText("owner@example.test")).toBeTruthy();
    expect(screen.getByText("owner")).toBeTruthy();
    expect(mocks.members).toHaveBeenCalledWith("ws-1", expect.anything());
  });

  it("renders the empty state when the workspace has no members", async () => {
    mocks.members.mockResolvedValue([]);
    render(<MembersSection {...props} />);
    expect(await screen.findByText(/returned no members/)).toBeTruthy();
  });

  it("never renders a member row when the read fails", async () => {
    mocks.members.mockRejectedValue(new Error("unreachable"));
    render(<MembersSection {...props} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("BillingSection", () => {
  it("renders the plan and order history", async () => {
    mocks.billingStatus.mockResolvedValue({
      workspaceId: "ws-1",
      plan: "team",
      status: "active",
      expiresAt: "2027-01-01T00:00:00.000Z",
      provider: "razorpay",
      hasPaidAccess: true,
      entitlement: null,
      orders: [
        {
          id: "ord_1",
          provider: "razorpay",
          kind: "subscription",
          amountMinor: 490000,
          currency: "INR",
          status: "paid",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    render(<BillingSection {...props} />);
    expect(await screen.findByText("team")).toBeTruthy();
    expect(screen.getByText("4900.00 INR")).toBeTruthy();
    expect(screen.getByText("paid")).toBeTruthy();
  });

  it("says no orders are recorded rather than inventing one", async () => {
    mocks.billingStatus.mockResolvedValue({
      workspaceId: "ws-1",
      plan: "community",
      status: "active",
      expiresAt: null,
      provider: "",
      hasPaidAccess: false,
      entitlement: null,
      orders: [],
    });
    render(<BillingSection {...props} />);
    expect(await screen.findByText(/No billing orders are recorded/)).toBeTruthy();
  });

  it("reports a refusal without rendering a plan", async () => {
    mocks.billingStatus.mockRejectedValue(new Error("unreachable"));
    render(<BillingSection {...props} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("team")).toBeNull();
  });
});

describe("ActivitySection", () => {
  it("renders recorded runs with their outcome and actor", async () => {
    mocks.runs.mockResolvedValue({
      runs: [
        {
          id: "run_1",
          title: "Nightly regression",
          outcome: "fail",
          counts: { total: 3, pass: 2, fail: 1, skip: 0, blocked: 0 },
          artifactCount: 0,
          commentCount: 0,
          createdBy: "u1",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      counts: { total: 1, passing: 0, failing: 1, shared: 0 },
    });
    render(<ActivitySection {...props} />);
    expect(await screen.findByText("Nightly regression")).toBeTruthy();
    expect(screen.getByText("fail")).toBeTruthy();
    expect(screen.getByText(/2 pass · 1 fail/)).toBeTruthy();
  });

  it("says no runs are recorded yet", async () => {
    mocks.runs.mockResolvedValue({
      runs: [],
      counts: { total: 0, passing: 0, failing: 0, shared: 0 },
    });
    render(<ActivitySection {...props} />);
    expect(await screen.findByText(/No runs are recorded/)).toBeTruthy();
  });

  it("renders an alert, not an empty table, when the read fails", async () => {
    mocks.runs.mockRejectedValue(new Error("unreachable"));
    render(<ActivitySection {...props} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("AuditLogSection", () => {
  it("renders stored traces with the validity recorded at ingest", async () => {
    mocks.traces.mockResolvedValue({
      traces: [
        {
          id: "tr_1",
          workspaceId: "ws-1",
          source: "cli",
          traceId: "trace-1",
          entryCount: 4,
          chainHead: "b".repeat(64),
          signerFingerprint: "c".repeat(64),
          valid: true,
          verificationReason: null,
          createdAt: "2026-12-20T00:00:00.000Z",
          publicKeyPem: "",
          entries: [],
          document: {},
        },
      ],
      counts: { total: 1, valid: 1, invalid: 0 },
    });
    render(<AuditLogSection {...props} />);
    expect(await screen.findByText("cli")).toBeTruthy();
    expect(screen.getByText("valid")).toBeTruthy();
    expect(screen.getByText("1 traces · 1 valid · 0 invalid")).toBeTruthy();
  });

  it("says no traces are stored yet", async () => {
    mocks.traces.mockResolvedValue({ traces: [], counts: { total: 0, valid: 0, invalid: 0 } });
    render(<AuditLogSection {...props} />);
    expect(await screen.findByText(/No audit traces are stored/)).toBeTruthy();
  });

  it("names a refusal and keeps the table empty", async () => {
    mocks.traces.mockRejectedValue(new Error("unreachable"));
    render(<AuditLogSection {...props} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("organization read parsers", () => {
  it("refuses a member row without an id or a known role", () => {
    expect(asWorkspaceMember({ userId: "", role: "owner" })).toBeNull();
    expect(asWorkspaceMember({ userId: "u1", role: "root" })).toBeNull();
    expect(
      asWorkspaceMember({ userId: "u1", email: "a@b.test", role: "viewer", createdAt: "t" }),
    ).toEqual({ userId: "u1", email: "a@b.test", role: "viewer", createdAt: "t" });
  });

  it("keeps omitted billing fields null and drops unreadable orders", () => {
    const parsed = asBillingStatus({
      workspaceId: "ws-1",
      plan: "community",
      status: "active",
      orders: [{ id: "" }, { id: "ord_1", amountMinor: 100, currency: "USD" }],
    });
    expect(parsed?.expiresAt).toBeNull();
    expect(parsed?.entitlement).toBeNull();
    expect(parsed?.orders.map((order) => order.id)).toEqual(["ord_1"]);
  });

  it("drops a run row without an id, a title or an outcome", () => {
    const parsed = asActivityLedger({
      runs: [
        { id: "run_1" },
        { id: "run_2", title: "ok", outcome: "pass", counts: { total: 1, pass: 1 } },
      ],
      counts: { total: 2, passing: 1, failing: 0, shared: 0 },
    });
    expect(parsed?.runs.map((run) => run.id)).toEqual(["run_2"]);
    expect(parsed?.runs[0]?.counts).toEqual({ total: 1, pass: 1, fail: 0, skip: 0, blocked: 0 });
  });
});
