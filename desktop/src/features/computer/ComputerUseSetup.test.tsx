import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ClientRuntime } from "../../rpc/contracts";
import { ComputerUsePanel } from "./ComputerUsePanel";
import { ComputerUseSetup } from "./ComputerUseSetup";
import { FakeDesktopSavvyClient } from "./fakeSavvyClient";
import {
  createRuntimeSavvySetupRunner,
  type SavvySetupResult,
  type SavvySetupRunner,
} from "./savvySetup";

initI18n();

beforeEach(() => {
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function report(overrides: Partial<SavvySetupResult> = {}): SavvySetupResult {
  return {
    ok: true,
    dryRun: false,
    model: "ui-tars-1.5-7b",
    baseUrl: "http://127.0.0.1:8000/v1",
    engine: {
      installed: true,
      command: "/usr/local/bin/savvy",
      source: "path",
      installedNow: false,
    },
    enabled: true,
    steps: [
      {
        id: "engine",
        status: "pass",
        detail: "Savvy engine found at /usr/local/bin/savvy (path)",
        hint: null,
      },
      {
        id: "model",
        status: "warn",
        detail: "Model profile ui-tars-1.5-7b; model server not reachable at http://127.0.0.1:8000/v1",
        hint: "Serve a model with vllm serve",
      },
      {
        id: "enable",
        status: "pass",
        detail: "Enabled in /home/tester/.dirgha/config.json",
        hint: null,
      },
      {
        id: "smoke",
        status: "pass",
        detail: "savvy doctor: 7 passed, 2 warnings, 0 failed",
        hint: null,
      },
    ],
    nextSteps: ["Check the engine: dirgha computer status --json"],
    ...overrides,
  };
}

function makeRuntime(
  request: (method: string, params: unknown) => Promise<unknown>,
): ClientRuntime {
  return { request } as unknown as ClientRuntime;
}

describe("ComputerUseSetup", () => {
  it("shows the CLI command instead of a button when no runner is attached", () => {
    render(<ComputerUseSetup runner={null} />);
    expect(
      screen.getByRole("heading", { name: "Set up Dirgha Computer Use" }),
    ).toBeTruthy();
    expect(screen.getByText("dirgha computer setup")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Set up computer use" })).toBeNull();
  });

  it("runs setup with the chosen model and base URL and renders every step", async () => {
    const run = vi.fn(async () => report());
    const runner: SavvySetupRunner = { run };
    const onComplete = vi.fn();
    render(<ComputerUseSetup runner={runner} onComplete={onComplete} />);

    fireEvent.change(screen.getByLabelText("Model profile"), {
      target: { value: "qwen3-vl-4b" },
    });
    fireEvent.change(screen.getByLabelText("Model server URL (optional)"), {
      target: { value: "http://127.0.0.1:9000/v1" },
    });
    fireEvent.change(screen.getByLabelText("API key env var (optional)"), {
      target: { value: "SAVVY_API_KEY" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set up computer use" }));

    await waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        model: "qwen3-vl-4b",
        baseUrl: "http://127.0.0.1:9000/v1",
        apiKeyEnv: "SAVVY_API_KEY",
      }),
    );
    const status = await screen.findByRole("status");
    expect(status.getAttribute("data-ok")).toBe("true");
    expect(screen.getByText(/Setup complete with warnings/)).toBeTruthy();
    expect(screen.getByText("Install engine")).toBeTruthy();
    expect(screen.getByText("Savvy engine found at /usr/local/bin/savvy (path)")).toBeTruthy();
    expect(screen.getByText("Warning")).toBeTruthy();
    expect(screen.getByText("Serve a model with vllm serve")).toBeTruthy();
    expect(screen.getByText("Smoke test")).toBeTruthy();
    expect(screen.getByText("Check the engine: dirgha computer status --json")).toBeTruthy();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("omits an empty base URL from the request", async () => {
    const run = vi.fn(async () => report());
    render(<ComputerUseSetup runner={{ run }} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up computer use" }));
    await waitFor(() => expect(run).toHaveBeenCalledWith({ model: "ui-tars-1.5-7b" }));
  });

  it("shows an error alert when the setup RPC fails", async () => {
    const runner: SavvySetupRunner = {
      run: vi.fn(async () => {
        throw new Error("sidecar unavailable");
      }),
    };
    render(<ComputerUseSetup runner={runner} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up computer use" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("sidecar unavailable");
  });

  it("renders the incomplete state without calling onComplete when a step fails", async () => {
    const failed = report({
      ok: false,
      enabled: false,
      steps: [
        {
          id: "engine",
          status: "fail",
          detail: "pip install dirgha-savvy failed: externally-managed-environment",
          hint: "Install Python 3.11+ with pip, then retry",
        },
        { id: "model", status: "skipped", detail: "Skipped: no Savvy engine", hint: null },
        { id: "enable", status: "pass", detail: "Enabled", hint: null },
        { id: "smoke", status: "fail", detail: "Cannot run the smoke test", hint: null },
      ],
      nextSteps: ["Install Python 3.11+ with pip, then retry"],
    });
    const onComplete = vi.fn();
    render(<ComputerUseSetup runner={{ run: async () => failed }} onComplete={onComplete} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up computer use" }));
    const status = await screen.findByRole("status");
    expect(status.getAttribute("data-ok")).toBe("false");
    expect(screen.getByText(/Setup incomplete/)).toBeTruthy();
    expect(screen.getAllByText("Failed")).toHaveLength(2);
    expect(screen.getByText("Skipped")).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe("ComputerUsePanel setup flow", () => {
  it("shows the setup card when the engine is unavailable and hides it when available", async () => {
    const runner: SavvySetupRunner = { run: vi.fn(async () => report()) };
    const { unmount } = render(<ComputerUsePanel client={null} setup={runner} />);
    expect(
      screen.getByRole("heading", { name: "Set up Dirgha Computer Use" }),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Engine unavailable");
    unmount();

    render(<ComputerUsePanel client={new FakeDesktopSavvyClient()} setup={runner} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine available")).toBeTruthy(),
    );
    expect(screen.queryByRole("heading", { name: "Set up Dirgha Computer Use" })).toBeNull();
  });

  it("runs savvy/setup through the attached runtime", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "savvy/setup") return report();
      throw new Error(`unexpected method ${method}`);
    });
    render(<ComputerUsePanel client={null} runtime={makeRuntime(request)} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up computer use" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("savvy/setup", { model: "ui-tars-1.5-7b" }),
    );
    expect(await screen.findByText(/Setup complete/)).toBeTruthy();
  });

  it("createRuntimeSavvySetupRunner forwards optional fields only when set", async () => {
    const request = vi.fn(async () => report());
    const runner = createRuntimeSavvySetupRunner(makeRuntime(request));
    await runner.run({
      model: "fara1.5-9b",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKeyEnv: "SAVVY_API_KEY",
      dryRun: true,
    });
    expect(request).toHaveBeenCalledWith("savvy/setup", {
      model: "fara1.5-9b",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKeyEnv: "SAVVY_API_KEY",
      dryRun: true,
    });
    await runner.run({});
    expect(request).toHaveBeenLastCalledWith("savvy/setup", {});
  });

  it("shows the plain complete summary when every step passes", async () => {
    const clean = report({
      steps: report().steps.map((step) =>
        step.id === "model" ? { ...step, status: "pass" as const, hint: null } : step,
      ),
    });
    render(<ComputerUseSetup runner={{ run: async () => clean }} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up computer use" }));
    expect(
      await screen.findByText("Setup complete: engine, model, enable and smoke test finished."),
    ).toBeTruthy();
  });
});
