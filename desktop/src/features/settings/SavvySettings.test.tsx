import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SavvyStatusResult } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  SAVVY_ENABLED_KEY,
  SavvySettings,
  loadSavvyEnabled,
} from "./SavvySettings";

function projectFile(relative: string): string {
  for (const candidate of [relative, `desktop/${relative}`]) {
    const full = resolve(process.cwd(), candidate);
    if (existsSync(full)) return readFileSync(full, "utf8");
  }
  throw new Error(`file not found: ${relative}`);
}

const CONFIG_PATH = "/home/tester/.dirgha/config.json";

function status(overrides: Partial<SavvyStatusResult> = {}): SavvyStatusResult {
  return {
    enabled: false,
    installed: false,
    command: null,
    source: null,
    configPath: CONFIG_PATH,
    hint: null,
    warning: null,
    ...overrides,
  };
}

function makeRuntime(
  request: (method: string, params: unknown) => Promise<unknown>,
): ClientRuntime {
  return { request } as unknown as ClientRuntime;
}

beforeAll(() => {
  initI18n();
});

beforeEach(() => {
  __setLocaleForTests("en");
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("SavvySettings", () => {
  it("is off by default, reads the CLI config over RPC, and shows its path", async () => {
    const request = vi.fn(async () => status());
    render(<SavvySettings runtime={makeRuntime(request)} />);

    const toggle = await screen.findByLabelText(
      "Enable Dirgha Computer Use (experimental)",
    );
    expect(toggle).toHaveProperty("type", "checkbox");
    expect(toggle).toHaveProperty("checked", false);
    expect(request).toHaveBeenCalledWith("savvy/status", {});
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Dirgha Computer Use is disabled.");
    expect(region.getAttribute("data-connection")).toBe("rpc");
    expect(screen.getByText(/CLI config: \/home\/tester\/\.dirgha/)).toBeTruthy();
    expect(window.localStorage.getItem(SAVVY_ENABLED_KEY)).toBeNull();
  });

  it("writes savvy.enabled through savvy/set-enabled and renders the returned status", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "savvy/status") return status();
      return status({
        enabled: true,
        installed: true,
        command: "/usr/local/bin/savvy",
        source: "path",
      });
    });
    render(<SavvySettings runtime={makeRuntime(request)} />);

    const toggle = await screen.findByLabelText(
      "Enable Dirgha Computer Use (experimental)",
    );
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle).toHaveProperty("checked", true);
    });
    expect(request).toHaveBeenCalledWith("savvy/set-enabled", { enabled: true });
    const region = screen.getByRole("status");
    expect(region.textContent).toContain("/usr/local/bin/savvy");
    expect(region.textContent).toMatch(/preference enabled/i);
    // Never claims a live connection or running state.
    expect(screen.queryByText(/Savvy is connected/i)).toBeNull();
    expect(screen.queryByText(/Savvy is running/i)).toBeNull();
    // The RPC path is the source of truth; localStorage is not written.
    expect(window.localStorage.getItem(SAVVY_ENABLED_KEY)).toBeNull();
  });

  it("reports enabled-but-missing honestly with the install hint", async () => {
    const request = vi.fn(async () =>
      status({
        enabled: true,
        installed: false,
        hint: "Savvy is enabled but not installed. Install it with: pip install dirgha-savvy (or set SAVVY_BIN to the executable).",
      }),
    );
    render(<SavvySettings runtime={makeRuntime(request)} />);

    const toggle = await screen.findByLabelText(
      "Enable Dirgha Computer Use (experimental)",
    );
    expect(toggle).toHaveProperty("checked", true);
    expect(screen.getByRole("status").textContent).toMatch(/no savvy executable was found/i);
    expect(screen.getByRole("note").textContent).toContain("pip install dirgha-savvy");
    // One install line, not two near-identical sentences.
    expect(screen.getAllByText(/pip install dirgha-savvy/)).toHaveLength(1);
  });

  it("falls back to localStorage when no runtime is available and says so", async () => {
    window.localStorage.setItem(SAVVY_ENABLED_KEY, "true");
    render(<SavvySettings />);

    const toggle = await screen.findByLabelText(
      "Enable Dirgha Computer Use (experimental)",
    );
    expect(toggle).toHaveProperty("checked", true);
    const region = screen.getByRole("status");
    expect(region.getAttribute("data-connection")).toBe("local");
    expect(region.textContent).toMatch(/this device only/i);
    expect(region.textContent).toContain("dirgha savvy enable");

    fireEvent.click(toggle);
    expect(toggle).toHaveProperty("checked", false);
    expect(window.localStorage.getItem(SAVVY_ENABLED_KEY)).toBe("false");
  });

  it("falls back to localStorage and warns when the RPC write fails", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "savvy/status") return status();
      throw new Error("sidecar unavailable");
    });
    render(<SavvySettings runtime={makeRuntime(request)} />);

    const toggle = await screen.findByLabelText(
      "Enable Dirgha Computer Use (experimental)",
    );
    fireEvent.click(toggle);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not be updated/i);
    expect(window.localStorage.getItem(SAVVY_ENABLED_KEY)).toBe("true");
    expect(screen.getByRole("status").getAttribute("data-connection")).toBe("local");
  });

  it("treats missing, corrupt, or non-true local values as off", () => {
    expect(loadSavvyEnabled(null)).toBe(false);
    expect(loadSavvyEnabled(window.localStorage)).toBe(false);
    window.localStorage.setItem(SAVVY_ENABLED_KEY, "yes");
    expect(loadSavvyEnabled(window.localStorage)).toBe(false);
    window.localStorage.setItem(SAVVY_ENABLED_KEY, "{not json");
    expect(loadSavvyEnabled(window.localStorage)).toBe(false);
  });

  it("states the opt-in, CLI requirement, and guardrails honestly", async () => {
    const request = vi.fn(async () => status());
    render(<SavvySettings runtime={makeRuntime(request)} />);
    expect(await screen.findByRole("heading", { name: "Dirgha Computer Use (Savvy)" })).toBeTruthy();
    expect(
      screen.getByText(/optional computer-use safety layer/i),
    ).toBeTruthy();
    expect(screen.getByText(/disabled by default/i)).toBeTruthy();
    expect(screen.getByText(/dirgha savvy enable/)).toBeTruthy();
    expect(screen.getByText(/This toggle never installs or starts it/i)).toBeTruthy();
    expect(screen.getByText(/Set up action in the Computer Use panel/i)).toBeTruthy();
    expect(
      screen.getByText(
        /Dirgha Computer Use runs through the Dirgha CLI MCP integration when installed and enabled there\./,
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/use Set up in the Computer Use panel/i),
    ).toBeTruthy();

    expect(
      screen.getByRole("heading", { name: "What Dirgha Computer Use does" }),
    ).toBeTruthy();
    for (const capability of ["Observe", "Plan", "Gate", "Act", "Receipt"]) {
      expect(screen.getByText(capability)).toBeTruthy();
    }
    expect(screen.getByText(/Dry-run is the default/i)).toBeTruthy();
    expect(screen.getByText(/requires explicit approval/i)).toBeTruthy();
  });

  it("makes no fetch or network calls on render or toggle", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const request = vi.fn(async (method: string) =>
      method === "savvy/status" ? status() : status({ enabled: true }),
    );
    render(<SavvySettings runtime={makeRuntime(request)} />);
    const toggle = await screen.findByLabelText(
      "Enable Dirgha Computer Use (experimental)",
    );
    fireEvent.click(toggle);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses warm tokens only, with no raw hex, blue, emoji, or network code", () => {
    const tsx = projectFile("src/features/settings/SavvySettings.tsx");
    const css = projectFile("src/features/settings/SavvySettings.module.css");
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    for (const source of [tsx, css]) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i);
      expect(source).not.toMatch(/\bblue\b/i);
      expect(source).not.toMatch(emoji);
    }
    expect(tsx).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/);
    // Colors in the stylesheet come from design tokens only.
    expect(css).toMatch(/var\(--signal\)/);
    expect(css).toMatch(/var\(--text-primary\)/);
    expect(css).not.toMatch(
      /(?:^|[;{\s])(?:color|background|border-color)\s*:\s*(?!\s*var\()/im,
    );
  });
});
