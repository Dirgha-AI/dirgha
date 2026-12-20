import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SettingsSnapshot } from "../../generated/app-server";
import { NextEditSettingsCard } from "./NextEditSettingsCard";

function settings(overrides: Record<string, unknown> = {}): SettingsSnapshot {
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
    providers: [],
    models: [],
    ...overrides,
  } as unknown as SettingsSnapshot;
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

describe("NextEditSettingsCard", () => {
  it("is off by default and writes the shared editor preference", () => {
    const onUpdate = vi.fn(async () => true);
    render(
      <NextEditSettingsCard
        settings={settings()}
        busy={false}
        scope="user"
        onUpdate={onUpdate}
      />,
    );
    const toggle = screen.getByLabelText("Enable inline editor suggestions");
    expect(toggle).toHaveProperty("checked", false);
    expect(screen.getByRole("status").textContent).toMatch(
      /Editor suggestions are off/,
    );
    expect(window.localStorage.length).toBe(0);

    fireEvent.click(toggle);
    expect(onUpdate).toHaveBeenCalledWith(
      { editor: { inlineCompletions: { enabled: true } } },
      "user",
    );
    expect(window.localStorage.length).toBe(0);
  });

  it("reads the shared preference and budget when enabled", () => {
    render(
      <NextEditSettingsCard
        settings={settings({
          editor: {
            inlineCompletions: {
              enabled: true,
              debounceMs: 120,
              latencyBudgetMs: 500,
              maxTokens: 64,
            },
          },
        })}
        busy={false}
        scope="user"
        onUpdate={vi.fn(async () => true)}
      />,
    );
    expect(
      screen.getByLabelText("Enable inline editor suggestions"),
    ).toHaveProperty("checked", true);
    expect(screen.getByRole("status").textContent).toMatch(
      /Editor suggestions are on/,
    );
    expect(screen.getByText(/cancelled after a 500 ms latency budget/)).toBeTruthy();
  });

  it("disables the toggle while a settings update is in flight", () => {
    render(
      <NextEditSettingsCard
        settings={settings()}
        busy
        scope="user"
        onUpdate={vi.fn(async () => true)}
      />,
    );
    expect(
      screen.getByLabelText("Enable inline editor suggestions"),
    ).toHaveProperty("disabled", true);
  });
});
