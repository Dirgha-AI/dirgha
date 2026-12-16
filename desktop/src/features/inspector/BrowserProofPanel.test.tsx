import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  BrowserProofDetail,
  BrowserProofSummary,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { BrowserProofPanel } from "./BrowserProofPanel";

initI18n();
__setLocaleForTests("en");

function proof(overrides: Partial<BrowserProofSummary> = {}): BrowserProofSummary {
  return {
    id: "proof-1",
    sessionId: "sess-1",
    action: "screenshot",
    url: "https://example.test/page",
    title: "Example page",
    path: "shot-1.png",
    createdAt: "2026-12-16T10:00:00.000Z",
    ...overrides,
  };
}

function detail(
  summary: BrowserProofSummary,
  overrides: Partial<BrowserProofDetail> = {},
): BrowserProofDetail {
  return { proof: summary, screenshot: "aGVsbG8=", reason: null, ...overrides };
}

function runtimeWith(
  proofs: BrowserProofSummary[],
  details: Record<string, BrowserProofDetail | Error>,
  listError?: Error,
): ClientRuntime {
  const request = vi.fn((method: string, params?: { id?: string }) => {
    if (method === "browser/proof/list") {
      return listError
        ? Promise.reject(listError)
        : Promise.resolve({ proofs });
    }
    if (method === "browser/proof/read") {
      const found = details[params?.id ?? ""];
      return found instanceof Error
        ? Promise.reject(found)
        : Promise.resolve(found);
    }
    return Promise.reject(new Error(`unexpected method ${method}`));
  });
  return { request } as unknown as ClientRuntime;
}

describe("BrowserProofPanel", () => {
  afterEach(cleanup);

  it("auto-selects the latest proof and shows its screenshot and metadata", async () => {
    const latest = proof();
    const older = proof({
      id: "proof-0",
      action: "content",
      title: "Older page",
      path: "",
      createdAt: "2026-12-15T10:00:00.000Z",
    });
    render(
      <BrowserProofPanel
        runtime={runtimeWith(
          [latest, older],
          { "proof-1": detail(latest), "proof-0": detail(older, { screenshot: null, reason: "no_screenshot" }) },
        )}
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/loading browser proof/i);
    const image = (await screen.findByAltText("Browser screenshot")) as HTMLImageElement;
    expect(image.src).toContain("data:image/png;base64,aGVsbG8=");
    expect(screen.getAllByText("screenshot").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Example page").length).toBeGreaterThan(0);
    expect(screen.getByText("sess-1")).toBeTruthy();
    expect(screen.getAllByText(/2026/).length).toBeGreaterThan(0);
    const link = screen.getByRole("link", { name: "Open page" });
    expect(link.getAttribute("href")).toBe("https://example.test/page");
  });

  it("shows an honest unavailable message when the screenshot is missing", async () => {
    const summary = proof({ path: "gone.png" });
    render(
      <BrowserProofPanel
        runtime={runtimeWith(
          [summary],
          { "proof-1": detail(summary, { screenshot: null, reason: "missing" }) },
        )}
      />,
    );
    await screen.findByText(/Screenshot unavailable/);
    expect(screen.getByText(/Screenshot file is missing/)).toBeTruthy();
    expect(screen.queryByAltText("Browser screenshot")).toBeNull();
  });

  it("shows the empty state when no proofs exist", async () => {
    render(<BrowserProofPanel runtime={runtimeWith([], {})} />);
    await screen.findByText("No browser proof has been recorded yet.");
  });

  it("shows the error state when the list request fails", async () => {
    render(
      <BrowserProofPanel
        runtime={runtimeWith([], {}, new Error("app server down"))}
      />,
    );
    await screen.findByText("app server down");
  });

  it("loads the selected proof detail when another entry is chosen", async () => {
    const first = proof();
    const second = proof({
      id: "proof-2",
      action: "content",
      title: "Second page",
      path: "",
      createdAt: "2026-12-14T10:00:00.000Z",
    });
    render(
      <BrowserProofPanel
        runtime={runtimeWith(
          [first, second],
          {
            "proof-1": detail(first),
            "proof-2": detail(second, { screenshot: null, reason: "no_screenshot" }),
          },
        )}
      />,
    );
    await screen.findByAltText("Browser screenshot");
    fireEvent.click(screen.getByRole("button", { name: /Second page/ }));
    await screen.findByText(/No screenshot was recorded/);
    expect(screen.getAllByText("Second page").length).toBeGreaterThan(0);
  });
});
