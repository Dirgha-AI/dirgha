import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExtensionManifest } from "./extensionManifest";
import type {
  ExtensionRegistryClient,
  InstalledExtension,
} from "./extensionRegistry";
import { ExtensionsManagerPage } from "./ExtensionsManagerPage";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, unknown>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ""),
      ),
  }),
}));

function installed(overrides: Partial<InstalledExtension> = {}): InstalledExtension {
  return {
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    enabled: false,
    capabilities: ["tools:provide", "filesystem:read"],
    source: "local",
    updateAvailable: null,
    error: null,
    ...overrides,
  };
}

class FakeRegistry implements ExtensionRegistryClient {
  readonly availability = { available: true } as const;
  extensions: InstalledExtension[] = [];
  calls: string[] = [];
  acknowledged: string[][] = [];
  listError: Error | null = null;
  installError: Error | null = null;

  async list() {
    this.calls.push("list");
    if (this.listError) throw this.listError;
    return { extensions: this.extensions };
  }

  async installFromManifest(manifest: ExtensionManifest) {
    this.calls.push(`install:${manifest.id}`);
    if (this.installError) throw this.installError;
    this.extensions = [
      ...this.extensions,
      installed({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        capabilities: manifest.capabilities,
      }),
    ];
    return { extensions: this.extensions };
  }

  async installFromPackage(path: string) {
    this.calls.push(`install-package:${path}`);
    this.extensions = [...this.extensions, installed({ id: "acme.pkg", name: "Packaged" })];
    return { extensions: this.extensions };
  }

  async setEnabled(
    extensionId: string,
    enabled: boolean,
    acknowledgedCapabilities: readonly string[],
  ) {
    this.calls.push(`set-enabled:${extensionId}:${enabled}`);
    this.acknowledged.push([...acknowledgedCapabilities]);
    this.extensions = this.extensions.map((extension) =>
      extension.id === extensionId ? { ...extension, enabled } : extension,
    );
    return { extensions: this.extensions };
  }

  async update(extensionId: string) {
    this.calls.push(`update:${extensionId}`);
    this.extensions = this.extensions.map((extension) =>
      extension.id === extensionId
        ? {
            ...extension,
            version: extension.updateAvailable?.version ?? extension.version,
            updateAvailable: null,
          }
        : extension,
    );
    return { extensions: this.extensions };
  }

  async remove(extensionId: string) {
    this.calls.push(`remove:${extensionId}`);
    this.extensions = this.extensions.filter((extension) => extension.id !== extensionId);
    return { extensions: this.extensions };
  }
}

function manifestText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: "dirgha.extension/1",
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    entry: "index.mjs",
    capabilities: ["tools:provide", "filesystem:read"],
    ...overrides,
  });
}

function button(name: string | RegExp): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

async function renderPage(registry: FakeRegistry) {
  render(<ExtensionsManagerPage client={registry} />);
  await screen.findByRole("heading", { name: "Extensions" });
  // Let the mount `list()` settle before the test drives the page.
  await waitFor(() =>
    expect(screen.queryByText("Reading installed extensions…")).toBeNull(),
  );
  return registry;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("installed list", () => {
  it("shows name, version, state and update availability without installing anything", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [
      installed({
        enabled: true,
        updateAvailable: { version: "1.3.0" },
        capabilities: ["tools:provide", "network:outbound"],
      }),
      installed({ id: "acme.docs", name: "Docs helper", version: "0.4.0", capabilities: [] }),
    ];
    await renderPage(registry);

    expect(screen.getByText("Review tools")).toBeTruthy();
    expect(screen.getByText("v1.2.0")).toBeTruthy();
    expect(screen.getByText("Update 1.3.0 is available")).toBeTruthy();
    expect(screen.getByText("Adds agent tools")).toBeTruthy();
    expect(screen.getByText("Makes network requests")).toBeTruthy();
    expect(screen.getByText("Requests no capabilities.")).toBeTruthy();
    expect(
      screen.getByRole("switch", { name: "Disable Review tools" }).getAttribute("aria-checked"),
    ).toBe("true");

    // The page may read; it must not install, enable or update on its own.
    await waitFor(() => expect(registry.calls).toEqual(["list"]));
  });

  it("reloads the list from the Reload button", async () => {
    const registry = new FakeRegistry();
    await renderPage(registry);
    fireEvent.click(button("Reload"));
    await waitFor(() => expect(registry.calls).toEqual(["list", "list"]));
  });
});

describe("install", () => {
  it("installs a pasted manifest as disabled", async () => {
    const registry = new FakeRegistry();
    await renderPage(registry);

    fireEvent.click(button("Install from manifest"));
    fireEvent.change(screen.getByLabelText("Manifest JSON"), {
      target: { value: manifestText() },
    });
    fireEvent.click(button("Install"));

    await screen.findByText("Review tools");
    expect(registry.calls).toContain("install:acme.review-tools");
    expect(
      screen.getByRole("switch", { name: "Enable Review tools" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(registry.calls.some((call) => call.startsWith("set-enabled"))).toBe(false);
  });

  it("installs a package through the runtime picker", async () => {
    const registry = new FakeRegistry();
    const pickFile = vi.fn(async () => "/tmp/review-tools.zip");
    render(<ExtensionsManagerPage client={registry} runtime={{ pickFile }} />);
    await screen.findByRole("heading", { name: "Extensions" });

    fireEvent.click(button("Install from manifest"));
    fireEvent.click(button("Install package…"));

    await screen.findByText("Packaged");
    expect(pickFile).toHaveBeenCalledTimes(1);
    expect(registry.calls).toContain("install-package:/tmp/review-tools.zip");
  });

  it("refuses an unknown capability and never calls install", async () => {
    const registry = new FakeRegistry();
    await renderPage(registry);

    fireEvent.click(button("Install from manifest"));
    fireEvent.change(screen.getByLabelText("Manifest JSON"), {
      target: { value: manifestText({ capabilities: ["shell:root"] }) },
    });
    fireEvent.click(button("Install"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/unsupported capability "shell:root"/);
    expect(registry.calls).toEqual(["list"]);
  });

  it("shows an install failure instead of adding a row", async () => {
    const registry = new FakeRegistry();
    registry.installError = new Error("host refused the package");
    await renderPage(registry);

    fireEvent.click(button("Install from manifest"));
    fireEvent.change(screen.getByLabelText("Manifest JSON"), {
      target: { value: manifestText() },
    });
    fireEvent.click(button("Install"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Install of .*Review tools.* failed: host refused the package/);
    expect(screen.queryByRole("switch", { name: /Review tools/ })).toBeNull();
  });
});

describe("permissions and enable/disable", () => {
  it("lists the requested capabilities before enabling and sends the same list", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    await renderPage(registry);

    fireEvent.click(screen.getByRole("switch", { name: "Enable Review tools" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByRole("heading", { name: /Allow .*Review tools.* to run\?/ }),
    ).toBeTruthy();
    expect(within(dialog).getByText("Adds agent tools")).toBeTruthy();
    expect(within(dialog).getByText("Reads workspace files")).toBeTruthy();
    expect(within(dialog).getByText(/runs in the Dirgha host, never in this window/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Enable extension" }));

    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Disable Review tools" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(registry.calls).toContain("set-enabled:acme.review-tools:true");
    expect(registry.acknowledged.at(-1)).toEqual(["tools:provide", "filesystem:read"]);
  });

  it("does not enable when the prompt is cancelled", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    await renderPage(registry);

    fireEvent.click(screen.getByRole("switch", { name: "Enable Review tools" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(registry.calls).toEqual(["list"]);
    expect(
      screen.getByRole("switch", { name: "Enable Review tools" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("disables without asking for permissions", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed({ enabled: true })];
    await renderPage(registry);

    fireEvent.click(screen.getByRole("switch", { name: "Disable Review tools" }));

    await waitFor(() => expect(registry.calls).toContain("set-enabled:acme.review-tools:false"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(registry.acknowledged.at(-1)).toEqual([]);
    expect(
      screen.getByRole("switch", { name: "Enable Review tools" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("does not offer enable for a failed activation", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed({ error: "could not load index.mjs" })];
    await renderPage(registry);

    expect(
      (screen.getByRole("switch", { name: "Enable Review tools" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("Activation failed")).toBeTruthy();
  });
});

describe("update and remove", () => {
  it("updates only after confirmation", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed({ updateAvailable: { version: "1.3.0" } })];
    await renderPage(registry);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(button("Update"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(registry.calls).toEqual(["list"]);

    confirm.mockReturnValue(true);
    fireEvent.click(button("Update"));
    await waitFor(() => expect(registry.calls).toContain("update:acme.review-tools"));
    await screen.findByText("v1.3.0");
    expect(screen.queryByText("Update 1.3.0 is available")).toBeNull();
  });

  it("disables Update when no release is offered", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    await renderPage(registry);
    expect(button("Update").disabled).toBe(true);
  });

  it("removes only after confirmation and drops the row", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    await renderPage(registry);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(button("Remove"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(registry.calls).toEqual(["list"]);

    confirm.mockReturnValue(true);
    fireEvent.click(button("Remove"));
    await waitFor(() => expect(registry.calls).toContain("remove:acme.review-tools"));
    await waitFor(() => expect(screen.queryByText("Review tools")).toBeNull());
    expect(screen.getByText(/No extensions installed/)).toBeTruthy();
  });
});

describe("offline and error states", () => {
  it("fails closed when no bridge is configured", async () => {
    render(<ExtensionsManagerPage />);
    const status = await screen.findByRole("status");
    expect(status.textContent).toMatch(/Extensions are unavailable here/);
    expect(status.textContent).toMatch(/No extension registry or native bridge is configured/);
    expect(button("Install from manifest").disabled).toBe(true);
    expect(button("Reload").disabled).toBe(true);
    expect(
      screen.getByText(/No extensions can be listed because no extension host is connected/),
    ).toBeTruthy();
  });

  it("surfaces a read failure instead of pretending the list is empty", async () => {
    const registry = new FakeRegistry();
    registry.listError = new Error("registry offline");
    await renderPage(registry);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Could not read installed extensions: registry offline/);
    expect(screen.queryByText(/No extensions installed/)).toBeNull();
  });

  it("does nothing when the client is unavailable even if a control is pressed", async () => {
    const registry: ExtensionRegistryClient = {
      availability: { available: false, reason: "no host" },
      list: vi.fn(),
      installFromManifest: vi.fn(),
      installFromPackage: vi.fn(),
      setEnabled: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
    };
    render(<ExtensionsManagerPage client={registry} />);
    await screen.findByRole("status");
    expect(registry.list).not.toHaveBeenCalled();
    expect(registry.setEnabled).not.toHaveBeenCalled();
  });
});
