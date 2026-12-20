/**
 * The Extensions page at the three shell widths (320 / 768 / 1440).
 *
 * jsdom has no layout engine, so this suite cannot prove pixels. It proves the
 * responsive decision the page makes (`data-narrow` from the shared media
 * query) and that no primary control is width-gated away: install, reload, the
 * enable switch, update, remove and the consent dialog stay reachable at every
 * width.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionRegistryClient, InstalledExtension } from "./extensionRegistry";
import { ExtensionsManagerPage } from "./ExtensionsManagerPage";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, unknown>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ""),
      ),
  }),
}));

const WIDTHS = [320, 768, 1440] as const;

function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: 900,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      const min = /min-width:\s*(\d+)px/.exec(query);
      const matches = max
        ? width <= Number(max[1])
        : min
          ? width >= Number(min[1])
          : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

const extension: InstalledExtension = {
  id: "acme.review-tools",
  name: "Review tools",
  version: "1.2.0",
  description: "Review code changes",
  enabled: false,
  capabilities: ["tools:provide", "filesystem:read"],
  source: "local",
  updateAvailable: { version: "1.3.0" },
  error: null,
};

function registry(): ExtensionRegistryClient {
  let current = [extension];
  return {
    availability: { available: true },
    list: async () => ({ extensions: current }),
    installFromManifest: async () => ({ extensions: current }),
    installFromPackage: async () => ({ extensions: current }),
    setEnabled: async (_id, enabled) => {
      current = current.map((item) => ({ ...item, enabled }));
      return { extensions: current };
    },
    update: async () => ({ extensions: current }),
    remove: async () => {
      current = [];
      return { extensions: current };
    },
  };
}

beforeEach(() => installViewport(1440));
afterEach(() => {
  cleanup();
  installViewport(1440);
});

describe.each(WIDTHS)("Extensions manager at %ipx", (width) => {
  it("marks the narrow layout and keeps every primary control reachable", async () => {
    installViewport(width);
    render(<ExtensionsManagerPage client={registry()} />);

    const section = await screen.findByRole("region", { name: "Extensions" });
    expect(section.getAttribute("data-narrow")).toBe(String(width <= 720));
    expect(window.innerWidth).toBe(width);

    await screen.findByText("Review tools");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install from manifest" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Enable Review tools" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(screen.getByText("Update 1.3.0 is available")).toBeTruthy();
  });

  it("keeps the install form and the consent dialog usable", async () => {
    installViewport(width);
    render(<ExtensionsManagerPage client={registry()} />);
    await screen.findByText("Review tools");

    fireEvent.click(screen.getByRole("button", { name: "Install from manifest" }));
    expect(screen.getByLabelText("Manifest JSON")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "Enable Review tools" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Adds agent tools")).toBeTruthy();
    expect(within(dialog).getByText("Reads workspace files")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Enable extension" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
  });
});
