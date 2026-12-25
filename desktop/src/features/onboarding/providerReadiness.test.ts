import { describe, expect, it } from "vitest";

import type { ConnectionInfo } from "../../generated/app-server";
import { connectionIsUsable, hasUsableProvider } from "./providerReadiness";

function connection(overrides: Partial<ConnectionInfo> = {}): ConnectionInfo {
  return {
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
    ...overrides,
  };
}

const ollama = connection({
  id: "ollama",
  label: "Ollama",
  providerName: "ollama",
  apiBase: "http://localhost:11434/v1",
  apiKeyEnv: "OLLAMA_API_KEY",
  modelCatalog: "auto",
  configured: true,
  credentialSource: "not_required",
  local: true,
});

describe("provider readiness", () => {
  it("does not count a fresh profile's built-in local template", () => {
    const fresh = [
      connection({
        configured: false,
        credentialSource: "missing",
      }),
      ollama,
    ];
    expect(connectionIsUsable(ollama)).toBe(false);
    expect(hasUsableProvider(fresh)).toBe(false);
  });

  it("counts stored, environment, legacy and OAuth credentials", () => {
    for (const credentialSource of [
      "credential_store",
      "environment",
      "legacy_config",
      "oauth",
    ] as const) {
      expect(connectionIsUsable(connection({ credentialSource }))).toBe(true);
    }
  });

  it("counts a local endpoint once the user saved it as a connection", () => {
    expect(connectionIsUsable({ ...ollama, explicit: true })).toBe(true);
  });

  it("counts a local endpoint the Session selected", () => {
    expect(hasUsableProvider([ollama], "ollama")).toBe(true);
    expect(hasUsableProvider([ollama], "openai")).toBe(false);
  });

  it("does not count a selected connection whose credential is missing", () => {
    const oauthWithoutToken = connection({
      id: "oauth-provider",
      credentialSource: "missing",
      configured: true,
      explicit: true,
    });
    expect(hasUsableProvider([oauthWithoutToken], "oauth-provider")).toBe(false);
  });

  it("never counts an unconfigured or disabled connection", () => {
    expect(
      hasUsableProvider(
        [connection({ configured: false, credentialSource: "missing" })],
        "openai",
      ),
    ).toBe(false);
    expect(connectionIsUsable(connection({ enabled: false }))).toBe(false);
    expect(hasUsableProvider([ollama], "ollama")).toBe(true);
    expect(hasUsableProvider([{ ...ollama, enabled: false }], "ollama")).toBe(
      false,
    );
  });

  it("handles missing catalogs", () => {
    expect(hasUsableProvider(null)).toBe(false);
    expect(hasUsableProvider(undefined)).toBe(false);
    expect(hasUsableProvider([])).toBe(false);
  });
});
