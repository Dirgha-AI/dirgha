import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { ControlPlanePage } from "./ControlPlanePage";
import { saveConnection } from "./controlPlaneConnection";

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) } as unknown as Response;
}

beforeEach(() => {
  window.localStorage.clear();
  initI18n();
  __setLocaleForTests("en");
  // Answer the session probe so the page reaches its tabbed ready state
  // without touching the network; every other route returns an empty object.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/health")) return jsonResponse({ ok: true, status: "ok" });
      if (url.includes("/api/v1/auth/me")) {
        return jsonResponse({
          user: { id: "usr_1", email: "a@example.com", name: "A" },
          workspaces: [{ id: "wsp_1", name: "W", slug: "w" }],
        });
      }
      return jsonResponse({});
    }),
  );
  saveConnection({
    baseUrl: "http://127.0.0.1:4100",
    authMode: "token",
    token: "drg_test_token",
    workspaceId: null,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("control plane tabs keyboard", () => {
  it("moves between tabs with Arrow/Home/End and roves the tab stop", async () => {
    render(<ControlPlanePage />);
    const tabs = (await screen.findAllByRole("tab")) as HTMLButtonElement[];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Approvals0",
      "Traces0",
      "Policies0",
      "Automations",
    ]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);

    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /^Traces/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: /^Traces/ }));
    expect(screen.getAllByRole("tab").map((tab) => tab.tabIndex)).toEqual([-1, 0, -1, -1]);

    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(screen.getByRole("tab", { name: "Automations" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Automations" }));

    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /^Approvals/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: /^Approvals/ }));

    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Automations" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Automations" }));

    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(screen.getByRole("tab", { name: /^Approvals/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: /^Approvals/ }));
  });
});
