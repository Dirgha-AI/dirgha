/**
 * Desktop D6: first-run and model-picker copy uses plain words.
 *
 * "Turn", "Session", "credential" and "Thinking" are internal vocabulary; a
 * first-time user meets "chat", "needs an API key" and "Reasoning effort".
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ConnectionCatalogResult, Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ModelPicker } from "../execution/ModelPicker";
import { OnboardingChecklist } from "./OnboardingChecklist";

const JARGON = /\b(Turn|Turns|Session|Sessions|credential|credentials|Thinking)\b/;

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

const memoryStorage = () => ({
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
});

describe("first-run copy", () => {
  it("keeps internal vocabulary out of the onboarding checklist", () => {
    render(<OnboardingChecklist storage={memoryStorage()} />);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Get to your first chat");
    expect(text).toContain("Choose a model");
    expect(text).not.toMatch(JARGON);
  });

  it("keeps internal vocabulary out of the model picker", async () => {
    const catalog: ConnectionCatalogResult = {
      connections: [
        {
          id: "openai",
          label: "OpenAI",
          providerName: "openai",
          adapter: "openai_compat",
          apiBase: "https://api.openai.com/v1",
          apiKeyEnv: "OPENAI_API_KEY",
          modelCatalog: "openai",
          manualModels: [],
          manualModelEntries: [],
          configured: true,
          credentialSource: "credential_store",
          local: false,
          enabled: true,
          explicit: false,
        },
        {
          id: "blocked",
          label: "Blocked",
          providerName: "blocked",
          adapter: "openai_compat",
          apiBase: "https://blocked.example/v1",
          apiKeyEnv: "BLOCKED_API_KEY",
          modelCatalog: "auto",
          manualModels: [],
          manualModelEntries: [],
          configured: false,
          credentialSource: "missing",
          local: false,
          enabled: true,
          explicit: false,
        },
      ],
      templates: [],
      configPath: "/home/dirgha/.dirgha/config.json",
      credentialPath: "/home/dirgha/.dirgha/credentials.json",
    };
    const runtime = {
      request: vi.fn(async (method: string) => {
        if (method === "provider/list") return catalog;
        if (method === "model/list") {
          return {
            connectionId: "openai",
            models: [
              {
                id: "gpt-5",
                name: "GPT-5",
                contextWindow: 400000,
                maxOutputTokens: 128000,
                supportedParameters: [],
                reasoning: null,
              },
            ],
            source: "remote",
            stale: false,
            error: null,
            refreshedAt: null,
          };
        }
        throw new Error(`unexpected method ${method}`);
      }),
      onNotification: vi.fn(async () => () => undefined),
    } as unknown as ClientRuntime;
    const thread = {
      id: "thread-1",
      projectId: "project-1",
      parentThreadId: null,
      title: "chat",
      mode: "code",
      status: "idle",
      model: "gpt-5",
      connectionId: "openai",
      reasoningEffort: "medium",
      contextWindow: null,
      accessPresetOverride: null,
      workspacePath: "/repo",
      worktreePath: null,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      archivedAt: null,
    } as Thread;

    render(
      <ModelPicker
        runtime={runtime}
        project={null}
        thread={thread}
        settings={null}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    const trigger = await screen.findByRole("button", {
      name: (name) => name.startsWith("Model for this chat:") && name.includes("gpt-5"),
    });
    fireEvent.click(trigger);
    const menu = await screen.findByRole("dialog");
    expect(menu.textContent).toContain("Model for this chat");
    expect(menu.textContent).toContain("Reasoning effort");
    expect(menu.textContent).not.toMatch(JARGON);
  });
});
