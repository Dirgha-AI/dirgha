import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExtensionManifest } from "./extensionManifest";
import {
  ExtensionRegistryUnavailableError,
  type ExtensionRegistryClient,
  type InstalledExtension,
} from "./extensionRegistry";
import { ExtensionsManagerPage } from "./ExtensionsManagerPage";
import { setConfirmHandler } from "../../../platform/confirmAction";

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
  enableError: Error | null = null;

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
    if (this.enableError) throw this.enableError;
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
    const reload = button("Reload");
    reload.focus();
    fireEvent.click(reload);
    await waitFor(() => expect(registry.calls).toEqual(["list", "list"]));
    await waitFor(() => expect(reload).toBe(document.activeElement));
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe("install", () => {
  it("installs a pasted manifest as disabled", async () => {
    const registry = new FakeRegistry();
    await renderPage(registry);

    fireEvent.click(button("Install from manifest"));
    await screen.findByLabelText("Manifest JSON");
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
    await screen.findByLabelText("Manifest JSON");
    fireEvent.click(button("Install package…"));

    await screen.findByText("Packaged");
    expect(pickFile).toHaveBeenCalledTimes(1);
    expect(registry.calls).toContain("install-package:/tmp/review-tools.zip");
  });

  it("retains the package-install button and suppresses repeats across picking and installation", async () => {
    const registry = new FakeRegistry();
    let finishPick!: () => void;
    const pickFile = vi.fn()
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { finishPick = resolve; });
        return "/tmp/review-tools.zip";
      })
      .mockResolvedValue("/tmp/review-tools.zip");
    render(<ExtensionsManagerPage client={registry} runtime={{ pickFile }} />);
    await waitFor(() => expect(registry.calls).toEqual(["list"]));
    fireEvent.click(button("Install from manifest"));
    await screen.findByLabelText("Manifest JSON");
    const install = button("Install package…");
    install.focus();
    fireEvent.click(install, { detail: 0 });
    await waitFor(() => expect(pickFile).toHaveBeenCalledTimes(1));
    expect(install.getAttribute("aria-busy")).toBe("true");
    expect(install.disabled).toBe(false);
    expect(document.activeElement).toBe(install);
    fireEvent.click(install, { detail: 0 });
    expect(pickFile).toHaveBeenCalledTimes(1);
    finishPick();

    const installPackage = registry.installFromPackage.bind(registry);
    let finishInstall!: () => void;
    vi.spyOn(registry, "installFromPackage").mockImplementationOnce(async (path) => {
      await new Promise<void>((resolve) => { finishInstall = resolve; });
      return installPackage(path);
    });
    fireEvent.click(install, { detail: 0 });
    await waitFor(() => expect(registry.installFromPackage).toHaveBeenCalledTimes(1));
    expect(install.getAttribute("aria-busy")).toBe("true");
    expect(install.disabled).toBe(false);
    expect(document.activeElement).toBe(install);
    fireEvent.click(install, { detail: 0 });
    expect(registry.installFromPackage).toHaveBeenCalledTimes(1);
    finishInstall();
    await screen.findByText("Packaged");
    await waitFor(() => expect(install.getAttribute("aria-busy")).toBeNull());
    expect(document.activeElement).toBe(install);
  });

  it("keeps the form-owned manifest submission single-flight and focused", async () => {
    const registry = new FakeRegistry();
    const originalInstall = registry.installFromManifest.bind(registry);
    let finish!: () => void;
    vi.spyOn(registry, "installFromManifest").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return originalInstall(...args);
    });
    await renderPage(registry);
    fireEvent.click(button("Install from manifest"));
    await screen.findByLabelText("Manifest JSON");
    fireEvent.change(screen.getByLabelText("Manifest JSON"), {
      target: { value: manifestText() },
    });
    const install = button("Install");
    install.focus();
    fireEvent.submit(install.closest("form")!);
    await waitFor(() => expect(registry.installFromManifest).toHaveBeenCalledTimes(1));
    expect(install.getAttribute("aria-busy")).toBe("true");
    expect(install.disabled).toBe(false);
    expect(document.activeElement).toBe(install);
    fireEvent.submit(install.closest("form")!);
    fireEvent.click(install);
    expect(registry.installFromManifest).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    await screen.findByRole("switch", { name: "Enable Review tools" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Install" })).toBeNull());
    expect(screen.queryByRole("form", { name: "Install extension" })).toBeNull();
    expect(registry.calls.filter((call) => call === "install:acme.review-tools")).toHaveLength(1);
  });

  it("refuses an unknown capability and never calls install", async () => {
    const registry = new FakeRegistry();
    await renderPage(registry);

    fireEvent.click(button("Install from manifest"));
    await screen.findByLabelText("Manifest JSON");
    fireEvent.change(screen.getByLabelText("Manifest JSON"), {
      target: { value: manifestText({ capabilities: ["shell:root"] }) },
    });
    fireEvent.click(button("Install"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/unsupported capability "shell:root"/);
    expect(within(alert).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(registry.calls).toEqual(["list"]);
  });

  it("shows an install failure instead of adding a row", async () => {
    const registry = new FakeRegistry();
    registry.installError = new Error("host refused the package");
    await renderPage(registry);

    fireEvent.click(button("Install from manifest"));
    await screen.findByLabelText("Manifest JSON");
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

  it("keeps focus on the switch and blocks repeated disable requests", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed({ enabled: true })];
    await renderPage(registry);
    const originalSetEnabled = registry.setEnabled.bind(registry);
    let finishDisable!: () => void;
    vi.spyOn(registry, "setEnabled").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finishDisable = resolve; });
      return originalSetEnabled(...args);
    });
    const trigger = screen.getByRole("switch", { name: "Disable Review tools" });
    trigger.focus();
    fireEvent.click(trigger, { detail: 0 });
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(trigger).toHaveProperty("disabled", false);
    expect(document.activeElement).toBe(trigger);
    await waitFor(() => expect(registry.setEnabled).toHaveBeenCalledTimes(1));
    fireEvent.click(trigger, { detail: 0 });
    expect(registry.setEnabled).toHaveBeenCalledTimes(1);
    finishDisable();
    await screen.findByRole("switch", { name: "Enable Review tools" });
    await waitFor(() => expect(registry.calls.filter((call) => call === "set-enabled:acme.review-tools:false")).toHaveLength(1));
    expect(document.activeElement).toBe(trigger);
    expect(registry.acknowledged).toEqual([[]]);
  });

  it("keeps keyboard focus on the enable switch while the operation completes", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    await renderPage(registry);
    const setEnabled = registry.setEnabled.bind(registry);
    let allowCompletion!: () => void;
    vi.spyOn(registry, "setEnabled").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { allowCompletion = resolve; });
      return setEnabled(...args);
    });
    const trigger = screen.getByRole("switch", { name: "Enable Review tools" });
    trigger.focus();
    fireEvent.click(trigger);
    const prompt = await screen.findByRole("alertdialog");
    const cancel = within(prompt).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    const confirm = within(prompt).getByRole("button", { name: "Enable extension" });
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() => expect(registry.setEnabled).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(confirm.getAttribute("aria-busy")).toBe("true"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBe(prompt);
    await waitFor(() => expect(confirm).toHaveProperty("disabled", false));
    expect(confirm.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(confirm);
    fireEvent.click(confirm);
    fireEvent.click(cancel);
    expect(registry.setEnabled).toHaveBeenCalledTimes(1);

    allowCompletion();
    await waitFor(() => expect(
      screen.getByRole("switch", { name: "Disable Review tools" }),
    ).toBe(document.activeElement));
    expect(document.activeElement).not.toBe(document.body);
    expect(registry.acknowledged).toEqual([["tools:provide", "filesystem:read"]]);
  });

  it("keeps the installed row and retries the exact failed enable with the same consent", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    registry.enableError = new Error("registry mutation failed");
    await renderPage(registry);

    const trigger = screen.getByRole("switch", { name: "Enable Review tools" });
    trigger.focus();
    fireEvent.click(trigger);
    const prompt = await screen.findByRole("alertdialog");
    fireEvent.click(within(prompt).getByRole("button", { name: "Enable extension" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", {
      name: "The extension change could not be completed",
    })).toBeTruthy();
    expect(screen.getByText("Review tools")).toBeTruthy();
    expect(alert.contains(document.activeElement)).toBe(false);

    fireEvent.click(within(prompt).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(alert));
    const completeEnable = registry.setEnabled.bind(registry);
    let finishRetry!: () => void;
    vi.spyOn(registry, "setEnabled").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finishRetry = resolve; });
      return completeEnable(...args);
    });
    registry.enableError = null;
    const retry = within(alert).getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);

    const pending = within(alert).getByRole("button", { name: "Retrying…" });
    expect(pending.hasAttribute("disabled")).toBe(false);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(alert.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(pending);
    expect(screen.getByRole("switch", { name: "Enable Review tools" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("switch", { name: "Enable Review tools" }).getAttribute("aria-disabled")).toBe("true");
    finishRetry();

    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(registry.calls.filter((call) => call === (
      "set-enabled:acme.review-tools:true"
    ))).toHaveLength(2);
    expect(registry.acknowledged).toEqual([
      ["tools:provide", "filesystem:read"],
      ["tools:provide", "filesystem:read"],
    ]);
    await waitFor(() => expect(
      screen.getByRole("switch", { name: "Disable Review tools" }),
    ).toBe(document.activeElement));
  });

  it("replays the same enable consent after a retry itself fails", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    registry.enableError = new Error("initial host failure");
    await renderPage(registry);
    const trigger = screen.getByRole("switch", { name: "Enable Review tools" });
    trigger.focus();
    fireEvent.click(trigger);
    const confirm = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Enable extension" });
    confirm.focus();
    fireEvent.click(confirm);
    const alert = await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(alert));

    registry.enableError = new Error("retry host failure");
    const failedRetry = within(alert).getByRole("button", { name: "Try again" });
    failedRetry.focus();
    fireEvent.click(failedRetry);
    await screen.findByText(/Enabling “Review tools” failed: retry host failure/);
    // An explicit Retry replays the original acknowledgement, not a new consent dialog.
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(failedRetry.getAttribute("aria-disabled")).toBeNull());
    expect(document.activeElement).toBe(failedRetry);

    registry.enableError = null;
    const retry = within(screen.getByRole("alert")).getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(registry.calls.filter((call) => call === "set-enabled:acme.review-tools:true")).toHaveLength(3);
    expect(registry.acknowledged).toEqual([
      ["tools:provide", "filesystem:read"],
      ["tools:provide", "filesystem:read"],
      ["tools:provide", "filesystem:read"],
    ]);
    await waitFor(() => expect(
      screen.getByRole("switch", { name: "Disable Review tools" }),
    ).toBe(document.activeElement));
  });

  it("does not infer permission denial from registry host unavailability", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    registry.enableError = new ExtensionRegistryUnavailableError(
      "The extension host disconnected",
    );
    await renderPage(registry);

    fireEvent.click(screen.getByRole("switch", { name: "Enable Review tools" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Enable extension" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", { name: "The extension change could not be completed" })).toBeTruthy();
    expect(within(alert).queryByRole("heading", { name: "Permission required" })).toBeNull();
    expect(screen.getByText("Review tools")).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("clears a failed enable retry when a subsequent manifest is invalid", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    registry.enableError = new Error("registry mutation failed");
    await renderPage(registry);
    fireEvent.click(screen.getByRole("switch", { name: "Enable Review tools" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Enable extension" }));
    await screen.findByRole("alert");
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /^(Cancel|取消)$/ }));
    fireEvent.click(button("Install from manifest"));
    await screen.findByLabelText("Manifest JSON");
    fireEvent.change(screen.getByLabelText("Manifest JSON"), { target: { value: "not valid JSON" } });
    fireEvent.click(button("Install"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The manifest is not valid JSON");
    expect(within(alert).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(registry.acknowledged).toHaveLength(1);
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
  it("holds an update throughout confirmation and mutation without repeat requests", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed({ updateAvailable: { version: "1.3.0" } })];
    await renderPage(registry);
    let allowConfirmation!: (confirmed: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => { allowConfirmation = resolve; }));
    const restoreConfirm = setConfirmHandler(confirm);
    try {
      const update = button("Update");
      update.focus();
      fireEvent.click(update, { detail: 0 });
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      expect(update.getAttribute("aria-busy")).toBe("true");
      expect(update.disabled).toBe(false);
      expect(document.activeElement).toBe(update);
      fireEvent.click(update, { detail: 0 });
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      expect(registry.calls).toEqual(["list"]);
      const completeUpdate = registry.update.bind(registry);
      let finishUpdate!: () => void;
      vi.spyOn(registry, "update").mockImplementationOnce(async (id) => {
        await new Promise<void>((resolve) => { finishUpdate = resolve; });
        return completeUpdate(id);
      });
      allowConfirmation(true);
      await waitFor(() => expect(registry.update).toHaveBeenCalledTimes(1));
      expect(update.getAttribute("aria-busy")).toBe("true");
      expect(update.disabled).toBe(false);
      expect(document.activeElement).toBe(update);
      fireEvent.click(update, { detail: 0 });
      expect(registry.update).toHaveBeenCalledTimes(1);
      finishUpdate();
      await screen.findByText("v1.3.0");
      expect(registry.calls.filter((call) => call === "update:acme.review-tools")).toHaveLength(1);
    } finally {
      setConfirmHandler(restoreConfirm);
    }
  });

  it("keeps the removal control focused while its confirmation is pending", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    await renderPage(registry);
    let allowConfirmation!: (confirmed: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => { allowConfirmation = resolve; }));
    const restoreConfirm = setConfirmHandler(confirm);
    try {
      const remove = button("Remove");
      remove.focus();
      fireEvent.click(remove, { detail: 0 });
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      expect(remove.getAttribute("aria-busy")).toBe("true");
      expect(remove.disabled).toBe(false);
      expect(document.activeElement).toBe(remove);
      fireEvent.click(remove, { detail: 0 });
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      allowConfirmation(false);
      await waitFor(() => expect(remove.getAttribute("aria-busy")).toBeNull());
      expect(document.activeElement).toBe(remove);
      expect(registry.calls).toEqual(["list"]);
      expect(screen.getByText("Review tools")).toBeTruthy();
    } finally {
      setConfirmHandler(restoreConfirm);
    }
  });

  it("updates only after confirmation", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed({ updateAvailable: { version: "1.3.0" } })];
    await renderPage(registry);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(button("Update"));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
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
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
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

  it("retains a successful snapshot when refresh fails and retries the list read", async () => {
    const registry = new FakeRegistry();
    registry.extensions = [installed()];
    await renderPage(registry);

    registry.listError = new Error("refresh offline");
    const reload = button("Reload");
    reload.focus();
    fireEvent.click(reload);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", { name: "Extensions could not be loaded" })).toBeTruthy();
    expect(screen.getByText("Review tools")).toBeTruthy();

    const retryList = registry.list.bind(registry);
    let finishRetry!: () => void;
    vi.spyOn(registry, "list").mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finishRetry = resolve; });
      return retryList();
    });
    registry.listError = null;
    const retry = within(alert).getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    const pending = within(alert).getByRole("button", { name: "Retrying…" });
    expect(pending.hasAttribute("disabled")).toBe(false);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(alert.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(pending);
    expect(screen.getByText("Review tools")).toBeTruthy();
    finishRetry();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(reload));
    expect(registry.calls).toEqual(["list", "list", "list"]);
    expect(screen.getByText("Review tools")).toBeTruthy();
  });

  it("separates the initial loading status from an empty installed list", async () => {
    const registry = new FakeRegistry();
    let resolveList!: (value: { extensions: InstalledExtension[] }) => void;
    vi.spyOn(registry, "list").mockImplementationOnce(() => new Promise((resolve) => {
      resolveList = resolve;
    }));
    render(<ExtensionsManagerPage client={registry} />);
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Reading installed extensions…");
    expect(screen.queryByText(/No extensions installed/)).toBeNull();

    resolveList({ extensions: [] });
    await screen.findByText(/No extensions installed/);
    expect(screen.queryByRole("status")).toBeNull();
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
