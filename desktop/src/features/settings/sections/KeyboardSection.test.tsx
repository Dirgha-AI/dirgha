import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../../app/i18n";
import { __resetEscapeLayersForTests } from "../../../app/escapeLayer";
import type {
  ConfigScope,
  JsonObject,
  SettingsSnapshot,
} from "../../../generated/app-server";
import type { ClientRuntime } from "../../../rpc/contracts";
import { __resetDialogsForTests } from "../../../components/dialogStack";
import { KeyboardSection } from "./KeyboardSection";

const baseSettings: SettingsSnapshot = {
  configPath: "/tmp/deepcode_config.json",
  configRevision: "rev-test",
  agents: {},
  security: {},
  permissionModeExplicit: false,
  userAccessPreset: null,
  projectAccessPreset: null,
  resolvedDefaultSecurityProfile: {
    accessPreset: "ask",
    permissionMode: "default",
    commandSandbox: true,
    filesystemScope: "workspace",
    approvalPolicy: "on_request",
    permissionRules: [],
  },
  resolvedDefaultSecuritySource: "built_in",
  ignoredProjectSecurity: [],
  providers: [],
  models: [],
};

const fakeRuntime = {
  request: vi.fn(async () => ({})),
  onNotification: vi.fn(async () => () => {}),
} as unknown as ClientRuntime;

function renderKeyboard(initial: Record<string, string> = {}) {
  const updates: Array<{ patch: JsonObject; scope: ConfigScope }> = [];
  function Host() {
    const [settings, setSettings] = useState<SettingsSnapshot>(() => ({
      ...baseSettings,
      keybindings: initial,
    }));
    const onUpdate = async (patch: JsonObject, scope: ConfigScope) => {
      updates.push({ patch, scope });
      const keybindings = patch.keybindings;
      if (
        typeof keybindings === "object" &&
        keybindings !== null &&
        !Array.isArray(keybindings)
      ) {
        setSettings((current) => ({
          ...current,
          keybindings: keybindings as Record<string, string>,
        }));
      }
      return true;
    };
    return (
      <KeyboardSection
        runtime={fakeRuntime}
        project={null}
        settings={settings}
        busy={false}
        scope="user"
        onRefresh={async () => {}}
        onUpdate={onUpdate}
      />
    );
  }
  const view = render(<Host />);
  return { ...view, updates };
}

beforeAll(() => {
  initI18n();
});

beforeEach(() => {
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
});

describe("KeyboardSection", () => {
  it("lists actions with platform labels and accessible controls", () => {
    renderKeyboard();
    const table = screen.getByRole("table", { name: "Keyboard shortcuts" });
    expect(within(table).getByRole("columnheader", { name: "Action" })).toBeTruthy();
    expect(within(table).getByRole("columnheader", { name: "Shortcut" })).toBeTruthy();
    expect(screen.getByText("Ctrl+K")).toBeTruthy();
    expect(screen.getByText("Ctrl+N")).toBeTruthy();
    expect(screen.getByText("Ctrl+B")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Change shortcut for Open command palette" }),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Reset shortcut for Open command palette" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: "Reset all" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("captures Ctrl+Shift+P and persists it to user scope", async () => {
    const { updates } = renderKeyboard();
    const change = screen.getByRole("button", {
      name: "Change shortcut for Open command palette",
    });
    fireEvent.click(change);
    expect(change.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/Press a shortcut/)).toBeTruthy();
    fireEvent.keyDown(window, {
      key: "P",
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toEqual({
      patch: { keybindings: { "palette.open": "Mod+Shift+P" } },
      scope: "user",
    });
    await waitFor(() => expect(screen.getByText("Ctrl+Shift+P")).toBeTruthy());
  });

  it("ignores modifier-only presses and cancels capture with Escape", async () => {
    const { updates } = renderKeyboard();
    const change = screen.getByRole("button", {
      name: "Change shortcut for Open command palette",
    });
    fireEvent.click(change);
    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Shift", shiftKey: true });
    expect(screen.getByText(/Press a shortcut/)).toBeTruthy();
    expect(updates).toHaveLength(0);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText(/Press a shortcut/)).toBeNull());
    expect(updates).toHaveLength(0);
    expect(screen.getByText("Ctrl+K")).toBeTruthy();
  });

  it("shows a conflict dialog on collision and replaces only after confirmation", async () => {
    const { updates } = renderKeyboard();
    fireEvent.click(
      screen.getByRole("button", { name: "Change shortcut for New Session" }),
    );
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    const dialog = await screen.findByRole("alertdialog", {
      name: "Shortcut already in use",
    });
    expect(within(dialog).getByText(/Ctrl\+K is already assigned to Open command palette/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog", { name: "Shortcut already in use" })).toBeNull(),
    );
    expect(updates).toHaveLength(0);

    fireEvent.click(
      screen.getByRole("button", { name: "Change shortcut for New Session" }),
    );
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const second = await screen.findByRole("alertdialog", {
      name: "Shortcut already in use",
    });
    fireEvent.click(within(second).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toEqual({
      patch: {
        keybindings: {
          "action.new-thread": "Mod+K",
          "palette.open": "",
        },
      },
      scope: "user",
    });
    await waitFor(() => expect(screen.getByText("Unbound")).toBeTruthy());
  });

  it("resets one action and all actions back to defaults", async () => {
    const { updates } = renderKeyboard({
      "palette.open": "Mod+Shift+P",
      "action.new-thread": "Mod+J",
    });
    expect(screen.getByText("Ctrl+Shift+P")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Reset shortcut for Open command palette" }),
    );
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toEqual({
      patch: { keybindings: { "action.new-thread": "Mod+J" } },
      scope: "user",
    });
    await waitFor(() => expect(screen.getByText("Ctrl+K")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Reset all" }));
    await waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]).toEqual({ patch: { keybindings: {} }, scope: "user" });
    await waitFor(() => expect(screen.getByText("Ctrl+N")).toBeTruthy());
  });

  it("reads the persisted config back after a remount", async () => {
    let persisted: Record<string, string> = {};
    const first = renderKeyboard();
    fireEvent.click(
      screen.getByRole("button", { name: "Change shortcut for Open command palette" }),
    );
    fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(first.updates).toHaveLength(1));
    persisted = first.updates[0].patch.keybindings as Record<string, string>;
    expect(persisted).toEqual({ "palette.open": "Mod+Shift+P" });
    first.unmount();

    renderKeyboard(persisted);
    expect(screen.getByText("Ctrl+Shift+P")).toBeTruthy();
  });
});
