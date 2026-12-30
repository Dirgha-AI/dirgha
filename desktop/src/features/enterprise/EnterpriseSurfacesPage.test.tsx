import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { initI18n, __setLocaleForTests } from "../../app/i18n";
import {
  EnterpriseError,
  type ActivitySnapshot,
  type AuditSnapshot,
  type BillingSnapshot,
  type EnterpriseClient,
  type IdentitySnapshot,
  type MembersSnapshot,
  type PolicySnapshot,
} from "./enterpriseClient";
import type { ExportFile } from "./enterpriseExport";
import { EnterpriseSurfacesPage } from "./EnterpriseSurfacesPage";

const identity: IdentitySnapshot = {
  user: { id: "usr_1", email: "owner@example.com", name: "Ada" },
  workspaces: [{ id: "wsp_1", name: "Acme Workspace", role: "owner" }],
  providers: { github: true, google: false, oidc: true, password: true },
  mfa: { enabled: true, recoveryCodesRemaining: 5 },
};

const policies: PolicySnapshot = {
  policies: [
    {
      id: "pol_1",
      name: "Developer Safe",
      status: "signed",
      ruleCount: 2,
      frameworks: ["EU-AI-ACT"],
      signedAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "pol_2",
      name: "Draft policy",
      status: "draft",
      ruleCount: 1,
      frameworks: [],
      signedAt: null,
    },
  ],
};

const members: MembersSnapshot = {
  members: [
    { userId: "usr_1", email: "owner@example.com", role: "owner", joinedAt: "2026-01-01" },
  ],
  invites: [
    {
      id: "inv_1",
      email: "new@example.com",
      role: "viewer",
      createdAt: "2026-12-01",
      expiresAt: "2026-12-08",
    },
  ],
  seats: { used: 2, limit: 5 },
};

const billing: BillingSnapshot = {
  plan: "team",
  status: "active",
  expiresAt: "2027-01-01T00:00:00.000Z",
  provider: "razorpay",
  hasPaidAccess: true,
  usage: { used: 120, limit: 500, remaining: 380 },
  invoices: [
    {
      id: "ord_1",
      provider: "razorpay",
      kind: "subscription",
      amountMinor: 499900,
      currency: "inr",
      status: "paid",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

const activity: ActivitySnapshot = {
  events: [
    {
      id: "run_1",
      title: "Nightly scan",
      outcome: "pass",
      createdBy: "usr_1",
      createdAt: "2026-12-19T00:00:00.000Z",
      traceId: "trc_1",
    },
  ],
};

const audit: AuditSnapshot = {
  entries: [
    {
      id: "trc_1",
      source: "gateway",
      traceId: "trace-1",
      entryCount: 3,
      valid: true,
      verificationReason: null,
      chainHead: "a".repeat(64),
      createdAt: "2026-12-19T00:00:00.000Z",
    },
    {
      id: "trc_2",
      source: "lokahi",
      traceId: "trace-2",
      entryCount: 5,
      valid: false,
      verificationReason: "chain_broken, index 1",
      chainHead: "b".repeat(64),
      createdAt: "2026-12-19T01:00:00.000Z",
    },
  ],
  valid: 1,
  invalid: 1,
};

function makeClient(overrides: Partial<EnterpriseClient> = {}): EnterpriseClient {
  return {
    identity: vi.fn(async () => identity),
    policies: vi.fn(async () => policies),
    members: vi.fn(async () => members),
    billing: vi.fn(async () => billing),
    activity: vi.fn(async () => activity),
    auditLog: vi.fn(async () => audit),
    ...overrides,
  };
}

function offline(method: keyof EnterpriseClient, message = "The control plane did not answer."): EnterpriseClient {
  return makeClient({
    [method]: vi.fn(async () => {
      throw new EnterpriseError("unreachable", message);
    }),
  });
}

function renderPage(client: EnterpriseClient, saveFile = vi.fn<(file: ExportFile) => void>()) {
  render(
    <EnterpriseSurfacesPage client={client} workspaceId="wsp_1" saveFile={saveFile} />,
  );
  return saveFile;
}

function openTab(name: string): void {
  fireEvent.click(screen.getByRole("tab", { name }));
}

beforeAll(() => {
  initI18n();
});

afterEach(cleanup);

describe("EnterpriseSurfacesPage", () => {
  it("renders all six views from the injected client", async () => {
    renderPage(makeClient());

    expect(await screen.findByText("owner@example.com")).toBeTruthy();
    expect(screen.getByText("Enabled · 5 recovery codes left")).toBeTruthy();

    openTab("Policy");
    expect(await screen.findByText("1 signed · 1 draft · 3 tool rules")).toBeTruthy();
    expect(screen.getByText("Signed · enforced")).toBeTruthy();
    expect(screen.getByText("Draft · not enforced")).toBeTruthy();

    openTab("Members");
    expect(await screen.findByText("2 of 5 seats in use")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText("new@example.com")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();

    openTab("Billing");
    expect(await screen.findByText("INR 4999.00")).toBeTruthy();
    expect(screen.getByText("120 of 500 used · 380 remaining")).toBeTruthy();
    expect(screen.getByText("team")).toBeTruthy();

    openTab("Activity");
    expect(await screen.findByText("Nightly scan")).toBeTruthy();
    expect(screen.getByText("pass")).toBeTruthy();

    openTab("Audit log");
    expect(await screen.findByText("gateway")).toBeTruthy();
    expect(screen.getByText("1 valid · 1 invalid · 2 shown")).toBeTruthy();
  });

  it("keeps Refresh focused and prevents duplicate reads while a real request is pending", async () => {
    let finishRefresh!: () => void;
    const identityRead = vi.fn<EnterpriseClient["identity"]>()
      .mockResolvedValue(identity);
    renderPage(makeClient({ identity: identityRead }));
    expect(await screen.findByText("owner@example.com")).toBeTruthy();
    // The page and its Identity view each perform their own initial read.
    await waitFor(() => expect(identityRead).toHaveBeenCalledTimes(2));
    identityRead.mockImplementationOnce(() => new Promise((resolve) => {
      finishRefresh = () => resolve(identity);
    }));
    const refresh = screen.getByRole("button", { name: "Refresh" });
    refresh.focus();
    fireEvent.click(refresh);
    await waitFor(() => expect(identityRead).toHaveBeenCalledTimes(3));
    const pending = screen.getByRole("button", { name: "Refreshing…" });
    expect(pending).toBe(refresh);
    expect(pending).toHaveProperty("disabled", false);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(refresh);
    fireEvent.click(pending, { detail: 0 });
    expect(identityRead).toHaveBeenCalledTimes(3);
    finishRefresh();
    await screen.findByRole("button", { name: "Refresh" });
    expect(document.activeElement).toBe(refresh);
  });

  it("localizes provider availability without changing identifiers or account data", async () => {
    await __setLocaleForTests("zh-CN");
    try {
      renderPage(makeClient());
      expect(await screen.findByText("密码: 已提供")).toBeTruthy();
      expect(screen.getByText("GitHub: 已提供")).toBeTruthy();
      expect(screen.getByText("Google: 未提供")).toBeTruthy();
      expect(screen.getByText("SSO (OIDC): 已提供")).toBeTruthy();
      expect(screen.getByText("owner@example.com")).toBeTruthy();
    } finally {
      await __setLocaleForTests("en");
    }
  });

  it("presents a cached authorization failure without a transport retry", async () => {
    const policies = vi
      .fn<EnterpriseClient["policies"]>()
      .mockResolvedValueOnce({ policies: [] })
      .mockRejectedValueOnce(new EnterpriseError("forbidden", "This role cannot read policies."));
    renderPage(makeClient({ policies }));
    expect(await screen.findByText("owner@example.com")).toBeTruthy();
    openTab("Policy");
    expect(await screen.findByText("0 signed · 0 draft · 0 tool rules")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", { name: "Permission required" })).toBeTruthy();
    expect(within(alert).getByText(/last successful response is retained below/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByTestId("enterprise-stale")).toBeNull();
    expect(screen.getByText("0 signed · 0 draft · 0 tool rules")).toBeTruthy();
    expect(policies).toHaveBeenCalledTimes(2);
  });

  it("says explicitly when pending invites are not readable for this role", async () => {
    renderPage(makeClient({ members: vi.fn(async () => ({ ...members, invites: null, seats: null })) }));
    openTab("Members");
    expect(
      await screen.findByText(/Pending invitations need an admin role to read/),
    ).toBeTruthy();
  });

  it("renders an offline notice and no rows when there is no connection at all", async () => {
    render(<EnterpriseSurfacesPage client={null} workspaceId="wsp_1" />);
    const notice = await screen.findByTestId("enterprise-offline");
    expect(within(notice).getByText(/no control-plane connection/)).toBeTruthy();
    expect(within(notice).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("says it is reading while the first answer is in flight", async () => {
    const pending = new Promise<never>(() => {});
    renderPage(makeClient({ identity: vi.fn(() => pending) }));
    expect(
      await screen.findByText("Reading Identity from the control plane…"),
    ).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  const views: Array<[string, keyof EnterpriseClient]> = [
    ["Identity", "identity"],
    ["Policy", "policies"],
    ["Members", "members"],
    ["Billing", "billing"],
    ["Activity", "activity"],
    ["Audit log", "auditLog"],
  ];

  it.each(views)(
    "%s shows an explicit offline state with Retry and no rows",
    async (name, method) => {
      renderPage(offline(method));
      openTab(name);
      const notice = await screen.findByTestId("enterprise-offline");
      expect(within(notice).getByRole("button", { name: "Try again" })).toBeTruthy();
      expect(within(notice).getByText(/did not answer/)).toBeTruthy();
      expect(screen.queryByRole("table")).toBeNull();
    },
  );

  it.each(views)("%s recovers on Retry after an offline first read", async (name, method) => {
    let fail = true;
    const client = makeClient({
      [method]: vi.fn(async () => {
        if (fail) throw new EnterpriseError("unreachable", "The control plane did not answer.");
        return ({ identity, policies, members, billing, activity, auditLog: audit } as const)[
          method === "policies"
            ? "policies"
            : method === "auditLog"
              ? "auditLog"
              : method
        ];
      }),
    });
    renderPage(client);
    openTab(name);
    const notice = await screen.findByTestId("enterprise-offline");
    fail = false;
    fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("enterprise-offline")).toBeNull());
    expect(screen.queryAllByRole("table").length).toBeGreaterThan(0);
  });

  it("keeps the last rows marked stale when a refresh fails, and Retry replaces them", async () => {
    let fail = false;
    const read = vi.fn(async () => {
      if (fail) throw new EnterpriseError("unreachable", "The control plane stopped answering.");
      return members;
    });
    renderPage(makeClient({ members: read }));
    openTab("Members");
    expect(await screen.findByText("owner@example.com")).toBeTruthy();

    fail = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const stale = await screen.findByTestId("enterprise-stale");
    expect(within(stale).getByText(/stopped answering/)).toBeTruthy();
    // The old rows are still on screen, under the stale warning.
    expect(screen.getByText("owner@example.com")).toBeTruthy();

    fail = false;
    fireEvent.click(within(stale).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByTestId("enterprise-stale")).toBeNull());
    expect(screen.getByText("owner@example.com")).toBeTruthy();
  });

  it.each([
    ["unauthorized", 401],
    ["forbidden", 403],
  ] as const)("presents typed %s failures as permission recovery without retry", async (kind, status) => {
    renderPage(makeClient({
      identity: vi.fn(async () => {
        throw new EnterpriseError(kind, "The workspace role cannot read this surface.", status);
      }),
    }));
    const alert = await screen.findByRole("alert");
    expect(alert.dataset.kind).toBe("permission");
    expect(within(alert).getByText(/workspace administrator/)).toBeTruthy();
    expect(within(alert).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(alert).getByText("The workspace role cannot read this surface.")).toBeTruthy();
  });

  it("moves the selected tab with the arrow, Home and End keys", async () => {
    renderPage(makeClient());
    const identityTab = screen.getByRole("tab", { name: "Identity" });
    identityTab.focus();

    fireEvent.keyDown(identityTab, { key: "ArrowRight" });
    const policyTab = screen.getByRole("tab", { name: "Policy" });
    expect(policyTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(policyTab);
    await screen.findByText("1 signed · 1 draft · 3 tool rules");

    fireEvent.keyDown(policyTab, { key: "End" });
    const auditTab = screen.getByRole("tab", { name: "Audit log" });
    expect(auditTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(auditTab);

    fireEvent.keyDown(auditTab, { key: "Home" });
    expect(screen.getByRole("tab", { name: "Identity" }).getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(screen.getByRole("tab", { name: "Identity" }), { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Audit log" }).getAttribute("aria-selected")).toBe("true");
  });

  it("keeps one tab in the tab order (roving tabindex)", () => {
    renderPage(makeClient());
    const tabs = screen.getAllByRole("tab");
    expect(tabs.filter((tab) => tab.getAttribute("tabindex") === "0")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "Identity" }).getAttribute("tabindex")).toBe("0");
  });
});

describe("EnterpriseSurfacesPage at three widths", () => {
  function setWidth(width: number): void {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    fireEvent(window, new Event("resize"));
  }

  it("drops secondary columns at 320 and restores them at 768 and 1440", async () => {
    renderPage(makeClient());
    await screen.findByText("owner@example.com");

    setWidth(320);
    expect(document.querySelector('[data-layout="compact"]')).not.toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Workspace id" })).toBeNull();

    setWidth(768);
    expect(document.querySelector('[data-layout="medium"]')).not.toBeNull();
    expect(screen.getByRole("columnheader", { name: "Workspace id" })).toBeTruthy();

    setWidth(1440);
    expect(document.querySelector('[data-layout="wide"]')).not.toBeNull();
    expect(screen.getByRole("columnheader", { name: "Workspace id" })).toBeTruthy();
  });
});

describe("EnterpriseSurfacesPage exports", () => {
  const hostileIdentity: IdentitySnapshot = {
    ...identity,
    workspaces: [{ id: "wsp_1", name: "Acme / ../ Workspace", role: "owner" }],
  };

  it("writes the audit log to JSON and CSV with a sanitized filename", async () => {
    const saveFile = renderPage(makeClient({ identity: vi.fn(async () => hostileIdentity) }));
    openTab("Audit log");
    await screen.findByText("gateway");

    fireEvent.click(screen.getByRole("button", { name: "Export JSON" }));
    expect(saveFile).toHaveBeenCalledTimes(1);
    const json = saveFile.mock.calls[0][0];
    expect(json.filename).toMatch(/^dirgha-audit-log-Acme-\.\.-Workspace-\d{8}-\d{6}\.json$/);
    expect(json.filename).not.toMatch(/[/\\]/);
    const parsed = JSON.parse(json.content) as { rowCount: number; rows: Array<{ id: string }> };
    expect(parsed.rowCount).toBe(2);
    expect(parsed.rows.map((row) => row.id)).toEqual(["trc_1", "trc_2"]);

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const csv = saveFile.mock.calls[1][0];
    expect(csv.filename.endsWith(".csv")).toBe(true);
    expect(csv.content.split("\n")[0]).toContain("verificationReason");
    // A comma inside a reason is quoted, not treated as a new column.
    expect(csv.content).toContain('"chain_broken, index 1"');
  });

  it("exports only the rows the audit search shows", async () => {
    const saveFile = renderPage(makeClient());
    openTab("Audit log");
    await screen.findByText("gateway");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the audit log" }), {
      target: { value: "lokahi" },
    });
    expect(screen.queryByText("gateway")).toBeNull();
    expect(screen.getByText("1 valid · 1 invalid · 1 shown")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Export JSON" }));
    const parsed = JSON.parse(saveFile.mock.calls[0][0].content) as {
      rowCount: number;
      rows: Array<{ id: string }>;
    };
    expect(parsed.rowCount).toBe(1);
    expect(parsed.rows[0].id).toBe("trc_2");
  });

  it("exports activity as CSV", async () => {
    const saveFile = renderPage(makeClient());
    openTab("Activity");
    await screen.findByText("Nightly scan");
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const csv = saveFile.mock.calls[0][0];
    expect(csv.filename.startsWith("dirgha-activity-")).toBe(true);
    expect(csv.content.split("\n")[0]).toContain("title");
    expect(csv.content).toContain("Nightly scan");
  });

  it("does not offer an export when there is nothing real to export", async () => {
    renderPage(
      makeClient({
        auditLog: vi.fn(async () => ({ entries: [], valid: 0, invalid: 0 })),
      }),
    );
    openTab("Audit log");
    await screen.findByText(/No audit traces/);
    expect(screen.getByRole("button", { name: "Export JSON" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Export CSV" }).hasAttribute("disabled")).toBe(true);
  });
});
