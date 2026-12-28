import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  ConnectionInfo,
  ProviderTestResult,
} from "../../generated/app-server";
import { ConnectionVerification } from "./ConnectionVerification";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

const ollama: ConnectionInfo = {
  id: "ollama",
  label: "Ollama",
  providerName: "ollama",
  adapter: "openai_compat",
  apiBase: "http://localhost:11434/v1",
  apiKeyEnv: null,
  modelCatalog: "auto",
  manualModels: [],
  manualModelEntries: [],
  configured: true,
  credentialSource: "not_required",
  local: true,
  enabled: true,
  explicit: true,
};

const failed: ProviderTestResult = {
  connectionId: "ollama",
  status: "error",
  ok: false,
  latencyMs: 12,
  modelCount: 0,
  error: "ConnectError: model verification could not be completed",
  stages: [
    {
      id: "credential",
      status: "passed",
      detail: "This connection does not require a credential",
      latencyMs: null,
      modelCount: null,
      modelId: null,
    },
    {
      id: "catalog",
      status: "failed",
      detail: "ConnectError: model verification could not be completed",
      latencyMs: 12,
      modelCount: 0,
      modelId: null,
    },
    {
      id: "model",
      status: "not_run",
      detail: "Not checked",
      latencyMs: null,
      modelCount: null,
      modelId: null,
    },
  ],
};

it("maps a failed stage's raw ConnectError to a sentence with a next step", () => {
  render(<ConnectionVerification result={failed} connection={ollama} />);

  expect(
    screen.getByText(/Ollama isn't running at http:\/\/localhost:11434/),
  ).toBeTruthy();
  expect(screen.queryByText(/ConnectError/)).toBeNull();
});

it("keeps an unknown failure detail as it is", () => {
  const unusual: ProviderTestResult = {
    ...failed,
    stages: [
      failed.stages[0]!,
      { ...failed.stages[1]!, detail: "provider returned an unexpected payload" },
      failed.stages[2]!,
    ],
  };
  render(<ConnectionVerification result={unusual} connection={ollama} />);
  expect(
    screen.getByText("provider returned an unexpected payload"),
  ).toBeTruthy();
});
