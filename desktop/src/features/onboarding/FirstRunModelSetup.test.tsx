import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ConnectionCatalogResult } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { useConnectionCatalog } from "../settings/useConnectionCatalog";
import { FirstRunModelSetup } from "./FirstRunModelSetup";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

const catalog: ConnectionCatalogResult = {
  connections: [],
  templates: [
    {
      name: "openai",
      label: "OpenAI",
      adapter: "openai_compat",
      defaultApiBase: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      requiresApiBase: false,
      local: false,
    },
  ],
  configPath: "/home/dirgha/.dirgha/config.json",
  credentialPath: "/home/dirgha/.dirgha/credentials.json",
};

function Harness({
  runtime,
  onSaved,
}: {
  runtime: ClientRuntime;
  onSaved: (connectionId: string, modelId: string) => void;
}) {
  const controller = useConnectionCatalog(runtime, null);
  return (
    <FirstRunModelSetup runtime={runtime} controller={controller} onSaved={onSaved} />
  );
}

it("tests the typed key before saving, then saves the provider and the picked model as the default", async () => {
  const onSaved = vi.fn();
  const request = vi.fn(
    async (method: string, _params?: unknown): Promise<unknown> => {
      if (method === "provider/list") return catalog;
      if (method === "provider/discover") {
        return {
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
          error: null,
        };
      }
      if (method === "provider/upsert") return catalog;
      if (method === "settings/update") return { settings: {} };
      throw new Error(`unexpected method ${method}`);
    },
  );
  const runtime = {
    request,
    onNotification: vi.fn(async () => () => undefined),
  } as unknown as ClientRuntime;

  render(<Harness runtime={runtime} onSaved={onSaved} />);

  fireEvent.change(await screen.findByLabelText("Provider"), {
    target: { value: "openai" },
  });
  fireEvent.change(screen.getByLabelText("API key"), {
    target: { value: "sk-test-not-a-real-key" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

  fireEvent.change(await screen.findByLabelText("Model"), {
    target: { value: "gpt-5" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save model" }));

  await waitFor(() => expect(onSaved).toHaveBeenCalledWith("openai", "gpt-5"));
  const calls = request.mock.calls;
  const methods = calls.map(([method]) => method);
  const discover = calls.find(([method]) => method === "provider/discover");
  expect(discover?.[1]).toMatchObject({
    connection: { id: "openai", apiKey: "sk-test-not-a-real-key" },
  });
  expect(methods.indexOf("provider/discover")).toBeLessThan(
    methods.indexOf("provider/upsert"),
  );
  const upsert = calls.find(([method]) => method === "provider/upsert");
  expect(upsert?.[1]).toMatchObject({
    connection: { id: "openai", template: "openai", apiKey: "sk-test-not-a-real-key" },
  });
  const update = calls.find(([method]) => method === "settings/update");
  expect(update?.[1]).toMatchObject({
    patch: { agents: { defaults: { connection: "openai", model: "gpt-5" } } },
  });
});
