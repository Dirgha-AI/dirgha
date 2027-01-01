/**
 * WCAG 2.5.3 (label in name) for the composer's model trigger.
 *
 * The trigger shows the model on a <strong> and the reasoning effort on an
 * <em>. Its accessible name has to carry that same text: an aria-label of just
 * "Session model" made axe's label-content-name-mismatch fire on every render
 * (serious, one node per viewport and state).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  ConnectionCatalogResult,
  ModelCatalogResult,
  Thread,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ModelPicker } from "./ModelPicker";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

// The catalog hook is optional and self-hides on failure, so an offline runtime
// still renders the trigger with its configured defaults.
const runtime = {
  request: vi.fn(async () => {
    throw new Error("offline in test");
  }),
  onNotification: vi.fn(async () => () => undefined),
} as unknown as ClientRuntime;

const thread = {
  id: "thread-1",
  projectId: "project-1",
  parentThreadId: null,
  title: "Session",
  mode: "code",
  status: "idle",
  model: "gpt-5",
  connectionId: null,
  reasoningEffort: "medium",
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: "/repo",
  worktreePath: null,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  archivedAt: null,
} as Thread;

it("includes the visible model and effort in the trigger's accessible name", () => {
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

  const trigger = screen.getByRole("button", {
    name: (name) =>
      name.startsWith("Model for this chat:") &&
      name.includes("gpt-5") &&
      name.includes("Medium"),
  });
  expect(trigger.textContent).toContain("gpt-5");
  expect(trigger.textContent).toContain("Medium");
});

it("says it is still checking the model while the catalog is unknown, never a configured one", () => {
  render(
    <ModelPicker
      runtime={runtime}
      project={null}
      thread={null}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: (name) =>
      name.startsWith("Model for this chat:") &&
      name.includes("Checking model") &&
      name.includes("Auto"),
  });
  expect(trigger.textContent).toContain("Checking model…");
  expect(trigger.textContent).not.toContain("Configured model");
});

const freshCatalog: ConnectionCatalogResult = {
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
      configured: false,
      credentialSource: "missing",
      local: false,
      enabled: true,
      explicit: false,
    },
    {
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
      explicit: false,
    },
  ],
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

const openAiModels: ModelCatalogResult = {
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

function catalogRuntime(
  options: { catalog?: ConnectionCatalogResult; modelError?: string } = {},
): ClientRuntime {
  return {
    request: vi.fn(async (method: string) => {
      if (method === "provider/list") return options.catalog ?? freshCatalog;
      if (method === "model/list") {
        if (options.modelError) throw new Error(options.modelError);
        return openAiModels;
      }
      if (method === "provider/discover") {
        return { models: openAiModels.models, error: null };
      }
      if (method === "provider/upsert") return options.catalog ?? freshCatalog;
      if (method === "settings/update") return { settings: {} };
      throw new Error(`unexpected method ${method}`);
    }),
    onNotification: vi.fn(async () => () => undefined),
  } as unknown as ClientRuntime;
}

it("offers Set up a model in the chip when no provider is usable", async () => {
  render(
    <ModelPicker
      runtime={catalogRuntime()}
      project={null}
      thread={thread}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: (name) =>
      name.startsWith("Model for this chat:") && name.includes("Set up a model"),
  });
  expect(trigger.textContent).toContain("Set up a model");
  expect(trigger.textContent).not.toContain("Configured model");
  expect(trigger.textContent).not.toContain("gpt-5");
});

it("reads No model selected when a usable provider exists but no model is chosen", async () => {
  const usableCatalog: ConnectionCatalogResult = {
    ...freshCatalog,
    connections: [
      {
        ...freshCatalog.connections[0]!,
        configured: true,
        credentialSource: "credential_store",
        explicit: true,
      },
      freshCatalog.connections[1]!,
    ],
  };
  render(
    <ModelPicker
      runtime={catalogRuntime({ catalog: usableCatalog })}
      project={null}
      thread={{ ...thread, model: null, connectionId: null }}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: (name) =>
      name.startsWith("Model for this chat:") && name.includes("No model selected"),
  });
  expect(trigger.textContent).toContain("No model selected");
  expect(trigger.textContent).not.toContain("Configured model");
});

it("shows the model name once the Session selects a local template", async () => {
  render(
    <ModelPicker
      runtime={catalogRuntime()}
      project={null}
      thread={{ ...thread, connectionId: "ollama" }}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: (name) => name.startsWith("Model for this chat:") && name.includes("gpt-5"),
  });
  expect(trigger.textContent).not.toContain("No model connected");
});

it("walks provider → key → test → pick → save when the Session connection has no credential", async () => {
  const onChange = vi.fn();
  render(
    <ModelPicker
      runtime={catalogRuntime()}
      project={null}
      thread={{ ...thread, connectionId: "openai" }}
      settings={null}
      disabled={false}
      onChange={onChange}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: (name) =>
      name.startsWith("Model for this chat:") && name.includes("Set up a model"),
  });
  fireEvent.click(trigger);

  const provider = (await screen.findByLabelText("Provider")) as HTMLSelectElement;
  expect(provider.value).toBe("openai");
  fireEvent.change(screen.getByLabelText("API key"), {
    target: { value: "sk-test-not-a-real-key" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

  const model = (await screen.findByLabelText("Model")) as HTMLSelectElement;
  fireEvent.change(model, { target: { value: "gpt-5" } });
  fireEvent.click(screen.getByRole("button", { name: "Save model" }));

  await waitFor(() =>
    expect(onChange).toHaveBeenCalledWith("openai", "gpt-5", "auto", null),
  );
});

it("maps a raw connection error to a sentence with a next step", async () => {
  const savedOpenAi: ConnectionCatalogResult = {
    ...freshCatalog,
    connections: [
      { ...freshCatalog.connections[0]!, configured: true, credentialSource: "credential_store", explicit: true },
      freshCatalog.connections[1]!,
    ],
  };
  render(
    <ModelPicker
      runtime={catalogRuntime({
        catalog: savedOpenAi,
        modelError: "ConnectError: [Errno 111] Connection refused",
      })}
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

  await waitFor(() =>
    expect(screen.getByText(/Could not reach the provider/)).toBeTruthy(),
  );
  expect(screen.queryByText(/ConnectError/)).toBeNull();
});

it("labels the refresh control with a tooltip and names why it is unavailable", async () => {
  const localCatalog: ConnectionCatalogResult = {
    ...freshCatalog,
    connections: freshCatalog.connections.map((connection) =>
      connection.id === "ollama" ? { ...connection, explicit: true } : connection,
    ),
  };
  render(
    <ModelPicker
      runtime={catalogRuntime({ catalog: localCatalog })}
      project={null}
      thread={{ ...thread, connectionId: "ollama" }}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: (name) => name.startsWith("Model for this chat:"),
  });
  fireEvent.click(trigger);

  fireEvent.change(await screen.findByLabelText("Connection"), {
    target: { value: "openai" },
  });

  const blockedRefresh = await screen.findByRole("button", {
    name: "Refresh model catalog",
  });
  expect((blockedRefresh as HTMLButtonElement).disabled).toBe(true);
  expect(blockedRefresh.getAttribute("title")).toBe(
    "Connect a model provider to refresh",
  );
});

it("tooltips the refresh control with its action when a model can be refreshed", async () => {
  const usableCatalog: ConnectionCatalogResult = {
    ...freshCatalog,
    connections: freshCatalog.connections.map((connection) =>
      connection.id === "openai"
        ? { ...connection, configured: true, credentialSource: "credential_store" }
        : connection,
    ),
  };
  render(
    <ModelPicker
      runtime={catalogRuntime({ catalog: usableCatalog })}
      project={null}
      thread={{ ...thread, connectionId: "openai" }}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: (name) => name.startsWith("Model for this chat:") && name.includes("gpt-5"),
  });
  fireEvent.click(trigger);

  const refresh = await screen.findByRole("button", { name: "Refresh model catalog" });
  expect(refresh.getAttribute("title")).toBe("Refresh model catalog");
  await waitFor(() =>
    expect((refresh as HTMLButtonElement).disabled).toBe(false),
  );
});

it("words a blocked connection plainly and hides the empty search box", async () => {
  // A saved local connection (Ollama) is usable, so the picker opens the
  // connection dialog while the Session's own OpenAI connection lacks a key.
  const localCatalog: ConnectionCatalogResult = {
    ...freshCatalog,
    connections: freshCatalog.connections.map((connection) =>
      connection.id === "ollama" ? { ...connection, explicit: true } : connection,
    ),
  };
  render(
    <ModelPicker
      runtime={catalogRuntime({ catalog: localCatalog })}
      project={null}
      thread={{ ...thread, connectionId: "openai" }}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  fireEvent.click(
    await screen.findByRole("button", {
      name: (name) => name.startsWith("Model for this chat:"),
    }),
  );

  const option = await screen.findByRole("option", {
    name: "OpenAI · needs an API key",
  });
  expect((option as HTMLOptionElement).disabled).toBe(true);
  // Nothing can be searched while the connection has no key: the picker
  // does not show an empty, focused search field in that state.
  expect(screen.queryByPlaceholderText("Search model IDs")).toBeNull();
});
it("enables Apply and confirms the model as soon as an exact model ID is typed", async () => {
  const savedOpenAi: ConnectionCatalogResult = {
    ...freshCatalog,
    connections: [
      { ...freshCatalog.connections[0]!, configured: true, credentialSource: "credential_store", explicit: true },
      freshCatalog.connections[1]!,
    ],
  };
  const onChange = vi.fn();
  render(
    <ModelPicker
      runtime={catalogRuntime({ catalog: savedOpenAi })}
      project={null}
      thread={thread}
      settings={null}
      disabled={false}
      onChange={onChange}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: (name) => name.startsWith("Model for this chat:") && name.includes("gpt-5"),
  });
  fireEvent.click(trigger);

  fireEvent.change(await screen.findByLabelText("Model ID"), {
    target: { value: "Qwen/Qwen3-32B" },
  });
  expect(screen.getByRole("note").textContent).toContain(
    "Not in catalog — use anyway",
  );
  const applyButton = screen.getByRole("button", {
    name: "Apply",
  }) as HTMLButtonElement;
  expect(applyButton.disabled).toBe(false);
  fireEvent.click(applyButton);
  expect(onChange).toHaveBeenCalledWith("openai", "Qwen/Qwen3-32B", "auto", null);
});
