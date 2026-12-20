import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExtensionRegistryClient } from "../manager/extensionRegistry";
import { MarketplacePanel } from "./MarketplacePanel";
import { createUnavailableMarketplace, type MarketplaceClient } from "./marketplaceClient";
import type {
  MarketplaceCatalogDetail,
  MarketplaceCatalogEntry,
} from "./marketplaceCatalog";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, unknown>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ""),
      ),
  }),
}));

const entry: MarketplaceCatalogEntry = {
  id: "acme.review-tools",
  name: "Review tools",
  version: "1.2.0",
  description: "Review code changes",
  publisher: "Acme",
  capabilities: ["tools:provide", "filesystem:read"],
};

const detail: MarketplaceCatalogDetail = {
  ...entry,
  manifest: JSON.stringify({
    schema: "dirgha.extension/1",
    id: entry.id,
    name: entry.name,
    version: entry.version,
    description: entry.description,
    entry: "index.mjs",
    capabilities: entry.capabilities,
  }),
};

class FakeMarketplace implements MarketplaceClient {
  readonly availability = { available: true } as const;
  entries: MarketplaceCatalogEntry[] = [];
  details = new Map<string, MarketplaceCatalogDetail>();
  calls: string[] = [];
  listError: Error | null = null;
  detailError: Error | null = null;

  async list() {
    this.calls.push("list");
    if (this.listError) throw this.listError;
    return this.entries;
  }

  async detail(id: string) {
    this.calls.push(`detail:${id}`);
    if (this.detailError) throw this.detailError;
    const found = this.details.get(id);
    if (!found) throw new Error(`no detail for ${id}`);
    return found;
  }
}

function registry(
  overrides: Partial<ExtensionRegistryClient> = {},
): ExtensionRegistryClient {
  return {
    availability: { available: true },
    list: vi.fn(async () => ({ extensions: [] })),
    installFromManifest: vi.fn(async () => ({ extensions: [] })),
    installFromPackage: vi.fn(async () => ({ extensions: [] })),
    setEnabled: vi.fn(async () => ({ extensions: [] })),
    update: vi.fn(async () => ({ extensions: [] })),
    remove: vi.fn(async () => ({ extensions: [] })),
    ...overrides,
  };
}

function button(name: string | RegExp): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MarketplacePanel states", () => {
  it("fails closed with the reason when no catalog source exists", async () => {
    render(
      <MarketplacePanel
        client={createUnavailableMarketplace("no catalog here")}
        registry={registry()}
      />,
    );
    const status = await screen.findByRole("status");
    expect(status.textContent).toMatch(/The marketplace is unavailable here/);
    expect(status.textContent).toMatch(/no catalog here/);
    expect(button("Reload catalog").disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.getByText(/No catalog can be listed/)).toBeTruthy();
  });

  it("shows an empty catalog as empty, not as an error", async () => {
    render(<MarketplacePanel client={new FakeMarketplace()} registry={registry()} />);
    await screen.findByText(/The marketplace catalog is empty/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces a catalog read failure instead of pretending it is empty", async () => {
    const client = new FakeMarketplace();
    client.listError = new Error("catalog offline");
    render(<MarketplacePanel client={client} registry={registry()} />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(
      /Could not read the marketplace catalog: catalog offline/,
    );
    expect(screen.queryByText(/marketplace catalog is empty/)).toBeNull();
  });
});

describe("MarketplacePanel detail and install", () => {
  it("opens an entry, shows its capabilities and installs it through the registry", async () => {
    const client = new FakeMarketplace();
    client.entries = [entry];
    client.details.set(entry.id, detail);
    const registryClient = registry();
    render(<MarketplacePanel client={client} registry={registryClient} />);

    fireEvent.click(await screen.findByRole("button", { name: /Review tools/ }));
    const article = await screen.findByRole("article");
    expect(
      within(article).getByRole("heading", { name: "Review tools" }),
    ).toBeTruthy();
    expect(within(article).getByText("Adds agent tools")).toBeTruthy();
    expect(within(article).getByText("Reads workspace files")).toBeTruthy();
    expect(within(article).getByText(/by Acme · v1\.2\.0/)).toBeTruthy();

    fireEvent.click(within(article).getByRole("button", { name: "Install" }));

    const status = await screen.findByRole("status");
    expect(status.textContent).toMatch(/Review tools 1\.2\.0 was installed disabled/);
    expect(registryClient.installFromManifest).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "acme.review-tools",
        capabilities: ["tools:provide", "filesystem:read"],
      }),
    );
  });

  it("shows a registry refusal as an alert and stays open", async () => {
    const client = new FakeMarketplace();
    client.entries = [entry];
    client.details.set(entry.id, detail);
    const registryClient = registry({
      installFromManifest: vi.fn(async () => {
        throw new Error("host refused the package");
      }),
    });
    render(<MarketplacePanel client={client} registry={registryClient} />);

    fireEvent.click(await screen.findByRole("button", { name: /Review tools/ }));
    const article = await screen.findByRole("article");
    fireEvent.click(within(article).getByRole("button", { name: "Install" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/host refused the package/);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("surfaces a detail read failure", async () => {
    const client = new FakeMarketplace();
    client.entries = [entry];
    client.detailError = new Error("detail offline");
    render(<MarketplacePanel client={client} registry={registry()} />);

    fireEvent.click(await screen.findByRole("button", { name: /Review tools/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Could not open .*acme\.review-tools.*: detail offline/);
  });
});
