/**
 * Journey 2 — extensions: install from a manifest, review the capability
 * prompt, enable, then disable, all through Settings-free sidebar navigation
 * in the real shell at 1440px.
 *
 * The native extension host is replaced by one in-memory Tauri bridge fake;
 * the renderer still parses the manifest, builds the prompt and sends the
 * acknowledged capabilities back through the bridge contract.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import { __setLocaleForTests, initI18n } from "../app/i18n";
import type { ExtensionCapability } from "../features/extensions/manager/extensionManifest";
import type { InstalledExtension } from "../features/extensions/manager/extensionRegistry";
import {
  installDomStubs,
  installViewport,
  shellProject,
  shellThread,
} from "./shellHarness";
import { FakeShellRuntime } from "./shellRuntime";

vi.setConfig({ testTimeout: 120000, hookTimeout: 180000 });

type InvokeArgs = Record<string, unknown>;

interface InvokeCall {
  command: string;
  args: InvokeArgs;
}

function installFakeExtensionHost() {
  const host = {
    extensions: [] as InstalledExtension[],
    calls: [] as InvokeCall[],
  };
  const invoke = vi.fn(async (command: string, args: InvokeArgs = {}) => {
    host.calls.push({ command, args });
    if (command !== "extension_registry") {
      throw new Error(`Unexpected Tauri command: ${command}`);
    }
    const action = args.action;
    if (action === "list") {
      return { extensions: host.extensions };
    }
    if (action === "install" && args.source === "manifest") {
      const manifest = args.manifest as {
        id: string;
        name: string;
        version: string;
        description: string;
        capabilities: ExtensionCapability[];
      };
      host.extensions = [
        ...host.extensions,
        {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          description: manifest.description,
          enabled: false,
          capabilities: manifest.capabilities,
          source: "local",
          updateAvailable: null,
          error: null,
        },
      ];
      return { extensions: host.extensions };
    }
    if (action === "set-enabled") {
      host.extensions = host.extensions.map((extension) =>
        extension.id === args.extensionId
          ? { ...extension, enabled: args.enabled === true }
          : extension,
      );
      return { extensions: host.extensions };
    }
    throw new Error(`Unexpected extension action: ${String(action)}`);
  });
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    writable: true,
    value: { invoke },
  });
  return host;
}

beforeAll(async () => {
  installDomStubs();
  initI18n();
  // Warm the shell's real lazy route so the navigation assertion measures the
  // destination, not a cold module transform.
  await import("../features/management/ManagementWorkspace");
});

beforeEach(() => {
  __setLocaleForTests("en");
  installViewport(1440);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  installViewport(1440);
});

describe("desktop feature journeys — extensions", () => {
  it("installs a manifest, shows its capabilities, enables, then disables", async () => {
    const host = installFakeExtensionHost();
    const runtime = new FakeShellRuntime({
      projects: [shellProject()],
      threads: [shellThread()],
    });
    const manifest = {
      schema: "dirgha.extension/1",
      id: "acme.review-tools",
      name: "Review tools",
      version: "1.2.0",
      description: "Review code changes",
      entry: "index.mjs",
      capabilities: ["tools:provide", "filesystem:read"],
    };

    render(<App runtime={runtime} />);
    await screen.findByRole("heading", { name: "Release notes" }, { timeout: 30_000 });
    fireEvent.click(screen.getByRole("button", { name: "Extensions" }));
    await screen.findByRole("heading", { name: "Extensions" }, { timeout: 20_000 });
    await waitFor(() => expect(host.calls.some((c) => c.args.action === "list")).toBe(true));

    // Install from the pasted manifest.
    fireEvent.click(screen.getByRole("button", { name: "Install from manifest" }));
    await screen.findByLabelText("Manifest JSON");
    fireEvent.change(screen.getByLabelText("Manifest JSON"), {
      target: { value: JSON.stringify(manifest) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await screen.findByText("Review tools", {}, { timeout: 20_000 });
    expect(screen.getByText("Disabled")).toBeTruthy();
    const enableSwitch = screen.getByRole("switch", {
      name: "Enable Review tools",
    });
    expect(enableSwitch.getAttribute("aria-checked")).toBe("false");

    // Enabling asks first and lists every requested capability.
    fireEvent.click(enableSwitch);
    const prompt = await screen.findByRole(
      "alertdialog",
      { name: /Allow “Review tools” to run\?/ },
      { timeout: 20_000 },
    );
    expect(within(prompt).getByText("Adds agent tools")).toBeTruthy();
    expect(within(prompt).getByText("Reads workspace files")).toBeTruthy();
    expect(within(prompt).getAllByText("Medium risk")).toHaveLength(2);
    expect(within(prompt).getByText(/runs in the Dirgha host/)).toBeTruthy();
    fireEvent.click(within(prompt).getByRole("button", { name: "Enable extension" }));

    await waitFor(() =>
      expect(
        screen
          .getByRole("switch", { name: "Disable Review tools" })
          .getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(screen.getByText("Enabled")).toBeTruthy();
    const enableCall = host.calls.find(
      (call) => call.args.action === "set-enabled" && call.args.enabled === true,
    );
    expect(enableCall?.args.extensionId).toBe("acme.review-tools");
    expect(enableCall?.args.acknowledgedCapabilities).toEqual([
      "tools:provide",
      "filesystem:read",
    ]);

    // Disabling is immediate and acknowledges no new capabilities.
    fireEvent.click(screen.getByRole("switch", { name: "Disable Review tools" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("switch", { name: "Enable Review tools" })
          .getAttribute("aria-checked"),
      ).toBe("false"),
    );
    expect(screen.getByText("Disabled")).toBeTruthy();
    const disableCall = host.calls.find(
      (call) => call.args.action === "set-enabled" && call.args.enabled === false,
    );
    expect(disableCall?.args.acknowledgedCapabilities).toEqual([]);
  });
});
