import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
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
  it("is off by default with an honest disabled status", () => {
    render(<SavvySettings />);
    const toggle = screen.getByLabelText(
      "Enable Savvy computer use (experimental)",
    );
    expect(toggle).toHaveProperty("type", "checkbox");
    expect(toggle).toHaveProperty("checked", false);
    expect(window.localStorage.getItem(SAVVY_ENABLED_KEY)).toBeNull();
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Savvy is disabled.");
  });

  it("persists toggles to localStorage and updates the status role", () => {
    render(<SavvySettings />);
    const toggle = screen.getByLabelText(
      "Enable Savvy computer use (experimental)",
    );

    fireEvent.click(toggle);
    expect(toggle).toHaveProperty("checked", true);
    expect(window.localStorage.getItem(SAVVY_ENABLED_KEY)).toBe("true");
    expect(screen.getByRole("status").textContent).toMatch(/enabled/i);

    fireEvent.click(toggle);
    expect(toggle).toHaveProperty("checked", false);
    expect(window.localStorage.getItem(SAVVY_ENABLED_KEY)).toBe("false");
    expect(screen.getByRole("status").textContent).toBe("Savvy is disabled.");
  });

  it("reads the stored preference on mount", () => {
    window.localStorage.setItem(SAVVY_ENABLED_KEY, "true");
    render(<SavvySettings />);
    expect(
      screen.getByLabelText("Enable Savvy computer use (experimental)"),
    ).toHaveProperty("checked", true);
    expect(screen.getByRole("status").textContent).toMatch(/enabled/i);

    cleanup();
    window.localStorage.setItem(SAVVY_ENABLED_KEY, "false");
    render(<SavvySettings />);
    expect(
      screen.getByLabelText("Enable Savvy computer use (experimental)"),
    ).toHaveProperty("checked", false);
  });

  it("treats missing, corrupt, or non-true values as off", () => {
    expect(loadSavvyEnabled(null)).toBe(false);
    expect(loadSavvyEnabled(window.localStorage)).toBe(false);
    window.localStorage.setItem(SAVVY_ENABLED_KEY, "yes");
    expect(loadSavvyEnabled(window.localStorage)).toBe(false);
    window.localStorage.setItem(SAVVY_ENABLED_KEY, "{not json");
    expect(loadSavvyEnabled(window.localStorage)).toBe(false);
  });

  it("states the opt-in, CLI requirement, and guardrails honestly", () => {
    render(<SavvySettings />);
    expect(
      screen.getByRole("heading", { name: "Savvy" }),
    ).toBeTruthy();
    expect(
      screen.getByText(/optional computer-use safety layer/i),
    ).toBeTruthy();
    expect(screen.getByText(/disabled by default/i)).toBeTruthy();
    expect(screen.getByText(/dirgha savvy enable/)).toBeTruthy();
    expect(screen.getByText(/Desktop never installs it/i)).toBeTruthy();
    expect(
      screen.getByText(
        /Savvy runs through the Dirgha CLI MCP integration when installed and enabled there\./,
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/Desktop does not probe, install, or start Savvy/i),
    ).toBeTruthy();

    expect(
      screen.getByRole("heading", { name: "What Savvy does" }),
    ).toBeTruthy();
    for (const capability of ["Observe", "Plan", "Gate", "Act", "Receipt"]) {
      expect(screen.getByText(capability)).toBeTruthy();
    }
    expect(screen.getByText(/Dry-run is the default/i)).toBeTruthy();
    expect(screen.getByText(/requires explicit approval/i)).toBeTruthy();

    // Never claims a live connection or running state.
    expect(screen.queryByText(/Savvy is connected/i)).toBeNull();
    expect(screen.queryByText(/Savvy is running/i)).toBeNull();
  });

  it("makes no fetch or network calls on render or toggle", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<SavvySettings />);
    fireEvent.click(
      screen.getByLabelText("Enable Savvy computer use (experimental)"),
    );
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
