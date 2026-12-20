import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SettingsSnapshot } from "../../generated/app-server";
import { InlineCompletionsCard } from "./InlineCompletionsCard";

function settings(overrides: Partial<SettingsSnapshot> = {}): SettingsSnapshot {
  return {
    configPath: "/tmp/deepcode_config.json",
    configRevision: "rev-1",
    agents: { defaults: { model: "test-model" } },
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
    providers: [
      {
        id: "local",
        name: "ollama",
        label: "Local",
        configured: true,
        credentialSource: "not_required",
        apiBase: "http://127.0.0.1:11434/v1",
        local: true,
      },
    ],
    models: [],
    ...overrides,
  };
}

beforeAll(() => initI18n());
beforeEach(() => {
  __setLocaleForTests("en");
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("InlineCompletionsCard", () => {
  it("is off by default and persists the toggle through settings/update", () => {
    const onUpdate = vi.fn(async () => true);
    render(
      <InlineCompletionsCard
        settings={settings()}
        busy={false}
        scope="user"
        onUpdate={onUpdate}
      />,
    );
    const toggle = screen.getByLabelText(
      "Enable inline ghost-text suggestions",
    );
    expect(toggle).toHaveProperty("checked", false);
    expect(screen.getByRole("status").textContent).toMatch(
      /Ghost text is off/,
    );
    expect(window.localStorage.length).toBe(0);

    fireEvent.click(toggle);
    expect(onUpdate).toHaveBeenCalledWith(
      { editor: { inlineCompletions: { enabled: true } } },
      "user",
    );
    expect(window.localStorage.length).toBe(0);
  });

  it("shows the enabled state only when a model and provider exist", () => {
    const enabled = {
      inlineCompletions: {
        enabled: true,
        debounceMs: 120,
        latencyBudgetMs: 800,
        maxTokens: 64,
      },
    };
    const { rerender } = render(
      <InlineCompletionsCard
        settings={settings({ editor: { inlineCompletions: enabled.inlineCompletions } })}
        busy={false}
        scope="user"
        onUpdate={vi.fn(async () => true)}
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/Ghost text is on/);
    expect(screen.getByRole("status").textContent).toMatch(/Tab accepts/);
    expect(
      screen.getByText(/Requests debounce for 120 ms.*800 ms/),
    ).toBeTruthy();

    rerender(
      <InlineCompletionsCard
        settings={settings({
          editor: { inlineCompletions: enabled.inlineCompletions },
          providers: [],
        })}
        busy={false}
        scope="user"
        onUpdate={vi.fn(async () => true)}
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(
      /no model provider is configured/,
    );
  });

  it("disables the toggle while a settings update is in flight", () => {
    render(
      <InlineCompletionsCard
        settings={settings()}
        busy
        scope="user"
        onUpdate={vi.fn(async () => true)}
      />,
    );
    expect(
      screen.getByLabelText("Enable inline ghost-text suggestions"),
    ).toHaveProperty("disabled", true);
  });
});
