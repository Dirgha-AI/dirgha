import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

  it("keeps catalog rows through a failed refresh and retries the same list operation", async () => {
    const client = new FakeMarketplace();
    client.entries = [entry];
    render(<MarketplacePanel client={client} registry={registry()} />);
    expect(await screen.findByRole("button", { name: /Review tools/ })).toBeTruthy();

    client.listError = new Error("refresh offline");
    const reload = button("Reload catalog");
    reload.focus();
    fireEvent.click(reload);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", {
      name: "The extension catalog could not be loaded",
    })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Review tools/ })).toBeTruthy();

    const retryList = client.list.bind(client);
    let finishRetry!: () => void;
    vi.spyOn(client, "list").mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finishRetry = resolve; });
      return retryList();
    });
    client.listError = null;
    const retry = within(alert).getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    const pending = within(alert).getByRole("button", { name: "Retrying…" });
    expect(pending.hasAttribute("disabled")).toBe(false);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(alert.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(pending);
    expect(screen.getByRole("button", { name: /Review tools/ })).toBeTruthy();
    finishRetry();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    // Allow worker scheduling behind the passive cleanup during the loaded full suite.
    await waitFor(() => expect(document.activeElement).toBe(reload), { timeout: 5000 });
    expect(client.calls).toEqual(["list", "list", "list"]);
  });

  it("retains reload focus and coalesces repeated activation during a pending catalog read", async () => {
    const client = new FakeMarketplace();
    client.entries = [entry];
    let finishReload!: () => void;
    const originalList = client.list.bind(client);
    vi.spyOn(client, "list")
      .mockImplementationOnce(originalList)
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { finishReload = resolve; });
        return originalList();
      });
    render(<MarketplacePanel client={client} registry={registry()} />);
    expect(await screen.findByRole("button", { name: /Review tools/ })).toBeTruthy();
    await waitFor(() => expect(client.list).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(button("Reload catalog").getAttribute("aria-busy")).toBeNull());
    const reload = button("Reload catalog");
    reload.focus();
    fireEvent.click(reload, { detail: 0 });
    const pending = button("Reloading catalog…");
    expect(pending).toBe(reload);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    await waitFor(() => expect(client.list).toHaveBeenCalledTimes(2));
    fireEvent.click(pending, { detail: 0 });
    fireEvent.keyDown(pending, { key: "Enter" });
    fireEvent.keyDown(pending, { key: " " });
    expect(client.list).toHaveBeenCalledTimes(2);
    finishReload();
    await waitFor(() => expect(client.list).toHaveBeenCalledTimes(2));
    expect(client.calls).toEqual(["list", "list"]);
    await screen.findByRole("button", { name: "Reload catalog" });
    expect(document.activeElement).toBe(reload);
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
    let finishRetry!: () => void;
    const install = vi.fn<ExtensionRegistryClient["installFromManifest"]>()
      .mockRejectedValueOnce(new Error("host refused the package"))
      .mockImplementationOnce(async () => new Promise((resolve) => {
        finishRetry = () => resolve({ extensions: [] });
      }));
    const registryClient = registry({ installFromManifest: install });
    render(<MarketplacePanel client={client} registry={registryClient} />);

    fireEvent.click(await screen.findByRole("button", { name: /Review tools/ }));
    const article = await screen.findByRole("article");
    const installButton = within(article).getByRole("button", { name: "Install" });
    installButton.focus();
    fireEvent.click(installButton);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/host refused the package/);
    expect(screen.queryByRole("status")).toBeNull();
    const retry = within(alert).getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    const pending = within(alert).getByRole("button", { name: "Retrying…" });
    expect(pending.hasAttribute("disabled")).toBe(false);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(alert.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(pending);
    expect(installButton).toHaveProperty("disabled", false);
    expect(installButton.getAttribute("aria-disabled")).toBe("true");
    finishRetry();

    const status = await screen.findByRole("status");
    expect(status.textContent).toMatch(/Review tools 1\.2\.0 was installed disabled/);
    await waitFor(() => expect(document.activeElement).toBe(installButton));
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("does not attribute a late install outcome to another selected entry", async () => {
    const other = { ...entry, id: "acme.other", name: "Other notes" };
    const client = new FakeMarketplace();
    client.entries = [entry, other];
    client.details.set(entry.id, detail);
    client.details.set(other.id, {
      ...detail,
      ...other,
      manifest: JSON.stringify({ ...JSON.parse(detail.manifest), ...other }),
    });
    let release!: () => void;
    const install = vi.fn<ExtensionRegistryClient["installFromManifest"]>(async () =>
      new Promise<Awaited<ReturnType<ExtensionRegistryClient["installFromManifest"]>>>((resolve) => {
        release = () => resolve({ extensions: [] });
      }),
    );
    render(<MarketplacePanel client={client} registry={registry({ installFromManifest: install })} />);
    fireEvent.click(await screen.findByRole("button", { name: /Review tools/ }));
    fireEvent.click(within(await screen.findByRole("article")).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /Other notes/ }));
    await screen.findByRole("heading", { name: "Other notes" });
    release();
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    const article = await screen.findByRole("article");
    expect(within(article).queryByRole("alert")).toBeNull();
    expect(within(article).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(install).toHaveBeenCalledWith(JSON.parse(detail.manifest));
    expect(within(article).queryByText(/Review tools .* was installed/)).toBeNull();
  });

  it("surfaces a detail read failure", async () => {
    const client = new FakeMarketplace();
    client.entries = [entry];
    client.detailError = new Error("detail offline");
    render(<MarketplacePanel client={client} registry={registry()} />);

    fireEvent.click(await screen.findByRole("button", { name: /Review tools/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Could not open .*acme\.review-tools.*: detail offline/);

    const retryDetail = client.detail.bind(client);
    let finishRetry!: () => void;
    vi.spyOn(client, "detail").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finishRetry = resolve; });
      return retryDetail(...args);
    });
    client.detailError = null;
    client.details.set(entry.id, detail);
    const retry = within(alert).getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    const pending = within(alert).getByRole("button", { name: "Retrying…" });
    expect(pending.hasAttribute("disabled")).toBe(false);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(alert.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(pending);
    finishRetry();
    await screen.findByRole("article");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
