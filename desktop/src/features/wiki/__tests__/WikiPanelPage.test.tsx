import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildWikiIndex } from "../wikiModel";
import type { WikiClient, WikiLoadResult } from "../wikiClient";
import { WikiPanelPage } from "../WikiPanelPage";
import { sampleWikiModel } from "./fixture";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, unknown>) =>
      String(fallback).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ""),
      ),
  }),
}));

const WIDTHS = [320, 768, 1440] as const;

function installWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      return {
        get matches() {
          return max ? width <= Number(max[1]) : false;
        },
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      };
    },
  });
}

function readyResult(): WikiLoadResult {
  const model = sampleWikiModel();
  return { status: "ready", model, ...buildWikiIndex(model) };
}

function readyClient(): WikiClient {
  return { id: "fake", load: async () => readyResult() };
}

afterEach(() => {
  cleanup();
  installWidth(1440);
});

installWidth(1440);

describe("WikiPanelPage", () => {
  it("lays out compactly at 320 and 768 and fully at 1440", async () => {
    for (const width of WIDTHS) {
      installWidth(width);
      const { unmount } = render(<WikiPanelPage client={readyClient()} />);
      expect(await screen.findByRole("searchbox", { name: "Search wiki" })).toBeTruthy();
      const panel = screen.getByTestId("wiki-panel");
      expect(panel.getAttribute("data-layout")).toBe(
        width <= 900 ? "compact" : "full",
      );
      expect(panel.getAttribute("data-status")).toBe("ready");
      // Every width keeps the tree and the reader in the DOM.
      expect(screen.getByRole("navigation", { name: "Wiki pages" })).toBeTruthy();
      expect(screen.getByRole("article")).toBeTruthy();
      unmount();
    }
  });

  it("navigates the tree from a page to one of its headings", async () => {
    render(<WikiPanelPage client={readyClient()} />);
    expect(await screen.findByRole("heading", { name: "Tech stack" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "src/auth" }));
    const article = await screen.findByRole("article");
    expect(article.getAttribute("aria-label")).toBe("src/auth");
    const heading = await screen.findByRole("heading", {
      name: "src/auth/login.ts",
    });
    expect(heading.id).toBe("src-auth-login-ts");

    const treeHeading = screen.getByRole("button", {
      name: "src/auth/login.ts",
    });
    fireEvent.click(treeHeading);
    expect(treeHeading.getAttribute("aria-current")).toBe("location");
  });

  it("filters pages and headings with search", async () => {
    render(<WikiPanelPage client={readyClient()} />);
    const search = await screen.findByRole("searchbox", { name: "Search wiki" });

    fireEvent.change(search, { target: { value: "login" } });
    expect(screen.getByRole("button", { name: "src/auth" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "src/cli" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Overview" })).toBeNull();
    expect(screen.getByRole("button", { name: "src/auth/login.ts" })).toBeTruthy();

    fireEvent.change(search, { target: { value: "no-such-page" } });
    expect(screen.getByRole("status").textContent).toContain("No pages match");
  });

  it("shows an honest empty state when no wiki was generated", async () => {
    const client: WikiClient = {
      id: "missing",
      load: async () => ({
        status: "missing",
        message: "No generated wiki was found for this repository.",
      }),
    };
    render(<WikiPanelPage client={client} projectName="demo-repo" />);
    expect(await screen.findByText("No wiki yet")).toBeTruthy();
    expect(screen.getByTestId("wiki-panel").getAttribute("data-status")).toBe(
      "missing",
    );
    expect(screen.queryByRole("navigation", { name: "Wiki pages" })).toBeNull();
    expect(screen.getByText(/does not build it/)).toBeTruthy();
  });

  it("shows an offline state and retries without stale content", async () => {
    const load = vi
      .fn<WikiClient["load"]>()
      .mockResolvedValueOnce({
        status: "offline",
        message: "The app server is offline.",
        code: "NOT_CONNECTED",
        retryable: true,
      })
      .mockResolvedValueOnce(readyResult());
    const client: WikiClient = { id: "flaky", load };

    render(<WikiPanelPage client={client} />);
    expect(await screen.findByText("Wiki unavailable")).toBeTruthy();
    expect(screen.getByText("The app server is offline.")).toBeTruthy();
    expect(screen.getByText("NOT_CONNECTED")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Wiki pages" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    await waitFor(() =>
      expect(screen.getByTestId("wiki-panel").getAttribute("data-status")).toBe(
        "ready",
      ),
    );
    expect(load).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("navigation", { name: "Wiki pages" })).toBeTruthy();
  });

  it("opens a source file through the injected callback", async () => {
    const onOpenSource = vi.fn();
    render(
      <WikiPanelPage client={readyClient()} onOpenSource={onOpenSource} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "src/auth" }));
    const link = await screen.findByRole("button", {
      name: "Open src/auth/login.ts",
    });
    fireEvent.click(link);
    expect(onOpenSource).toHaveBeenCalledWith("src/auth/login.ts");
  });

  it("names the repository and counts pages", async () => {
    render(<WikiPanelPage client={readyClient()} />);
    expect(await screen.findByText("demo-repo")).toBeTruthy();
    expect(screen.getByText("4 pages")).toBeTruthy();
  });
});
