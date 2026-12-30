import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ProviderTestResult } from "../../generated/app-server";
import type { ConnectionCatalogController } from "../settings/useConnectionCatalog";
import { LocalModelSetup } from "./LocalModelSetup";
import type { LocalModelTransport } from "./transport";
import type {
  HardwareInfo,
  LocalRuntimeProbe,
  LocalRuntimeStatus,
  PullOutcome,
  PullProgress,
} from "./types";

beforeAll(() => {
  initI18n();
});
afterEach(cleanup);

function hardware(overrides: Partial<HardwareInfo> = {}): HardwareInfo {
  return {
    platform: "linux",
    arch: "x86_64",
    cpuCores: 8,
    totalRamMb: 16384,
    availableRamMb: 8192,
    gpuName: null,
    vramMb: null,
    unifiedMemory: false,
    ...overrides,
  };
}

function runtime(
  id: string,
  overrides: Partial<LocalRuntimeStatus> = {},
): LocalRuntimeStatus {
  return {
    id,
    label: id === "ollama" ? "Ollama" : id === "llamacpp" ? "llama.cpp" : "LM Studio",
    baseUrl:
      id === "ollama"
        ? "http://127.0.0.1:11434"
        : id === "llamacpp"
          ? "http://127.0.0.1:8080"
          : "http://127.0.0.1:1234",
    reachable: false,
    installed: false,
    version: null,
    models: [],
    error: null,
    ...overrides,
  };
}

function probe(...runtimes: LocalRuntimeStatus[]): LocalRuntimeProbe {
  return { runtimes };
}

function fakeTransport(options: {
  hardware?: HardwareInfo;
  probes?: LocalRuntimeProbe[];
  pull?: (model: string, onProgress: (progress: PullProgress) => void) => Promise<PullOutcome>;
} = {}): LocalModelTransport & {
  hardware: ReturnType<typeof vi.fn>;
  probe: ReturnType<typeof vi.fn>;
  pull: ReturnType<typeof vi.fn>;
  cancelPull: ReturnType<typeof vi.fn>;
  openInstallPage: ReturnType<typeof vi.fn>;
} {
  const probes = options.probes ?? [probe(runtime("ollama", { reachable: true, installed: true }))];
  let probeIndex = 0;
  const transport = {
    hardware: vi.fn(async () => options.hardware ?? hardware()),
    probe: vi.fn(async () => {
      const next = probes[Math.min(probeIndex, probes.length - 1)];
      probeIndex += 1;
      return next;
    }),
    pull: vi.fn(
      options.pull ??
        (async (model: string, onProgress: (progress: PullProgress) => void) => {
          onProgress({
            model,
            status: "pulling abc",
            completed: 50,
            total: 100,
            percent: 50,
            done: false,
            error: null,
          });
          onProgress({
            model,
            status: "success",
            completed: 100,
            total: 100,
            percent: 100,
            done: true,
            error: null,
          });
          return { model, ok: true, cancelled: false, error: null };
        }),
    ),
    cancelPull: vi.fn(async () => true),
    openInstallPage: vi.fn(async () => {}),
  };
  return transport;
}

function fakeController(): ConnectionCatalogController & {
  upsert: ReturnType<typeof vi.fn>;
  test: ReturnType<typeof vi.fn>;
} {
  return {
    catalog: null,
    loading: false,
    error: null,
    reload: vi.fn(async () => {}),
    login: vi.fn(),
    pollLogin: vi.fn(),
    cancelLogin: vi.fn(),
    logout: vi.fn(),
    upsert: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    test: vi.fn(
      async () =>
        ({
          connectionId: "ollama",
          status: "ready",
          ok: true,
          latencyMs: 12,
          modelCount: 1,
          error: null,
          stages: [],
        }) as unknown as ProviderTestResult,
    ),
    models: vi.fn(),
    discover: vi.fn(),
  } as unknown as ConnectionCatalogController & {
    upsert: ReturnType<typeof vi.fn>;
    test: ReturnType<typeof vi.fn>;
  };
}

describe("LocalModelSetup", () => {
  it("downloads the recommended model, connects it and makes it the default", async () => {
    const transport = fakeTransport({
      probes: [
        probe(runtime("ollama", { reachable: true, installed: true })),
        probe(
          runtime("ollama", {
            reachable: true,
            installed: true,
            models: [{ id: "qwen2.5-coder:7b", sizeBytes: 4_661_224_676 }],
          }),
        ),
      ],
    });
    const controller = fakeController();
    const onSetDefaultModel = vi.fn(async () => true);
    render(
      <LocalModelSetup
        controller={controller}
        transport={transport}
        onSetDefaultModel={onSetDefaultModel}
      />,
    );

    expect(await screen.findByText("16 GB RAM · 8 cores · no GPU detected")).toBeTruthy();
    expect(
      screen.getByText(/Qwen2\.5 Coder 7B \(4\.7 GB\) is the best fit for this computer/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Download & connect" }));

    await waitFor(() => {
      expect(screen.getByText("Local model ready")).toBeTruthy();
    });
    expect(transport.pull).toHaveBeenCalledWith("qwen2.5-coder:7b", expect.any(Function));
    expect(controller.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ollama",
        template: "ollama",
        auth: "none",
        apiBase: "http://127.0.0.1:11434/v1",
        manualModels: ["qwen2.5-coder:7b"],
      }),
    );
    expect(controller.test).toHaveBeenCalledWith("ollama", "qwen2.5-coder:7b", {
      mode: "quick",
    });
    expect(onSetDefaultModel).toHaveBeenCalledWith("ollama", "qwen2.5-coder:7b");
    expect(screen.getByText(/Works offline/)).toBeTruthy();
  });

  it("does not overwrite an existing connection with the same id", async () => {
    const transport = fakeTransport({
      probes: [probe(runtime("ollama", { reachable: true, installed: true }))],
    });
    const controller = fakeController();
    (controller as unknown as { catalog: unknown }).catalog = {
      connections: [
        {
          id: "ollama",
          label: "Ollama (remote)",
          providerName: "ollama",
          adapter: "openai_compat",
          apiBase: "http://192.168.1.50:11434/v1",
          apiKeyEnv: null,
          modelCatalog: "manual",
          manualModels: ["custom"],
          manualModelEntries: [],
          configured: true,
          credentialSource: "not_required",
          local: true,
          enabled: true,
          explicit: true,
        },
      ],
      templates: [],
      configPath: "",
      credentialPath: "",
    };
    const onSetDefaultModel = vi.fn(async () => true);
    render(
      <LocalModelSetup
        controller={controller}
        transport={transport}
        onSetDefaultModel={onSetDefaultModel}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Download & connect" }));
    await waitFor(() => {
      expect(screen.getByText("Local model ready")).toBeTruthy();
    });
    expect(controller.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ollama-2",
        apiBase: "http://127.0.0.1:11434/v1",
        manualModels: ["qwen2.5-coder:7b"],
      }),
    );
    expect(controller.test).toHaveBeenCalledWith("ollama-2", "qwen2.5-coder:7b", {
      mode: "quick",
    });
    expect(onSetDefaultModel).toHaveBeenCalledWith("ollama-2", "qwen2.5-coder:7b");
  });

  it("shows download progress while pulling", async () => {
    let finish: (outcome: PullOutcome) => void = () => {};
    const transport = fakeTransport({
      pull: (model, onProgress) =>
        new Promise<PullOutcome>((resolve) => {
          onProgress({
            model,
            status: "pulling abc",
            completed: 2_350_000_000,
            total: 4_700_000_000,
            percent: 50,
            done: false,
            error: null,
          });
          finish = resolve;
        }),
    });
    const controller = fakeController();
    render(<LocalModelSetup controller={controller} transport={transport} />);
    fireEvent.click(await screen.findByRole("button", { name: "Download & connect" }));

    const bar = await screen.findByRole("progressbar", {
      name: "Model download progress",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(screen.getByText(/Downloading 50% · 2\.4 GB of 4\.7 GB/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(transport.cancelPull).toHaveBeenCalledWith("qwen2.5-coder:7b");
    finish({ model: "qwen2.5-coder:7b", ok: false, cancelled: true, error: null });
    await waitFor(() => {
      expect(screen.queryByRole("progressbar")).toBeNull();
    });
    expect(controller.upsert).not.toHaveBeenCalled();
  });

  it("reports a failed download and keeps the retry available", async () => {
    const transport = fakeTransport({
      pull: async (model) => ({
        model,
        ok: false,
        cancelled: false,
        error: "not enough disk space",
      }),
    });
    render(<LocalModelSetup controller={fakeController()} transport={transport} />);
    fireEvent.click(await screen.findByRole("button", { name: "Download & connect" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("not enough disk space")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download & connect" })).toBeTruthy();
  });

  it("offers the install page and re-checks when Ollama is missing", async () => {
    const transport = fakeTransport({
      probes: [
        probe(runtime("ollama")),
        probe(runtime("ollama", { reachable: true, installed: true })),
      ],
    });
    render(<LocalModelSetup controller={fakeController()} transport={transport} />);
    expect(
      await screen.findByText(/Ollama is not installed\. Install it \(free\)/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Install Ollama" }));
    expect(transport.openInstallPage).toHaveBeenCalledWith("ollama");

    fireEvent.click(screen.getByRole("button", { name: "Re-check this computer" }));
    expect(
      await screen.findByRole("button", { name: "Download & connect" }),
    ).toBeTruthy();
  });

  it("asks the user to start Ollama when it is installed but stopped", async () => {
    const transport = fakeTransport({
      probes: [probe(runtime("ollama", { installed: true }))],
    });
    render(<LocalModelSetup controller={fakeController()} transport={transport} />);
    expect(await screen.findByText(/Ollama is installed but not running/)).toBeTruthy();
    expect(screen.getByText("ollama serve")).toBeTruthy();
  });

  it("uses an already-downloaded model without pulling", async () => {
    const transport = fakeTransport({
      probes: [
        probe(
          runtime("ollama", {
            reachable: true,
            installed: true,
            models: [{ id: "qwen2.5-coder:7b", sizeBytes: 4_661_224_676 }],
          }),
        ),
      ],
    });
    const controller = fakeController();
    render(<LocalModelSetup controller={controller} transport={transport} />);
    expect(
      await screen.findByText(/Ollama is running and qwen2\.5-coder:7b is already downloaded/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use this model" }));
    await waitFor(() => {
      expect(screen.getByText("Local model ready")).toBeTruthy();
    });
    expect(transport.pull).not.toHaveBeenCalled();
    expect(controller.upsert).toHaveBeenCalledTimes(1);
  });

  it("connects a running llama.cpp server", async () => {
    const transport = fakeTransport({
      probes: [
        probe(
          runtime("ollama"),
          runtime("llamacpp", {
            reachable: true,
            models: [{ id: "qwen2.5-coder-7b-instruct", sizeBytes: null }],
          }),
        ),
      ],
    });
    const controller = fakeController();
    render(<LocalModelSetup controller={controller} transport={transport} />);
    expect(
      await screen.findByText(/llama\.cpp is serving qwen2\.5-coder-7b-instruct/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use this model" }));
    await waitFor(() => {
      expect(controller.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "llamacpp",
          template: "vllm",
          apiBase: "http://127.0.0.1:8080/v1",
          manualModels: ["qwen2.5-coder-7b-instruct"],
        }),
      );
    });
  });

  it("points a machine that cannot run a local model at a cloud key", async () => {
    const transport = fakeTransport({
      hardware: hardware({ totalRamMb: 4096, cpuCores: 2 }),
      probes: [probe(runtime("ollama"))],
    });
    const onUseCloudKey = vi.fn();
    render(
      <LocalModelSetup
        controller={fakeController()}
        transport={transport}
        onUseCloudKey={onUseCloudKey}
      />,
    );
    expect(
      await screen.findByText(/This computer has 4 GB RAM; the smallest local model needs 8 GB/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use a cloud key instead" }));
    expect(onUseCloudKey).toHaveBeenCalledTimes(1);
  });

  it("lets the user pick a smaller model before downloading", async () => {
    const transport = fakeTransport({
      probes: [probe(runtime("ollama", { reachable: true, installed: true }))],
    });
    render(<LocalModelSetup controller={fakeController()} transport={transport} />);
    const picker = await screen.findByLabelText("Model");
    fireEvent.change(picker, { target: { value: "llama3.2:3b" } });
    expect(
      screen.getByText(/Llama 3\.2 3B \(2\.0 GB\) is the best fit for this computer/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Download & connect" }));
    await waitFor(() => {
      expect(transport.pull).toHaveBeenCalledWith("llama3.2:3b", expect.any(Function));
    });
  });

  it("surfaces a connection failure without claiming the model is ready", async () => {
    const transport = fakeTransport({
      probes: [probe(runtime("ollama", { reachable: true, installed: true }))],
    });
    const controller = fakeController();
    controller.upsert.mockRejectedValueOnce(new Error("provider/upsert refused"));
    render(<LocalModelSetup controller={controller} transport={transport} />);
    fireEvent.click(await screen.findByRole("button", { name: "Download & connect" }));
    expect(await screen.findByText("provider/upsert refused")).toBeTruthy();
    expect(screen.queryByText("Local model ready")).toBeNull();
  });

  it("shows a calm desktop-only note outside the Tauri host", async () => {
    render(<LocalModelSetup controller={fakeController()} />);
    expect(
      await screen.findByText("Local model setup runs in the Dirgha desktop app."),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("localizes the card in zh-CN", async () => {
    await __setLocaleForTests("zh-CN");
    try {
      const transport = fakeTransport({
        probes: [probe(runtime("ollama", { reachable: true, installed: true }))],
      });
      render(<LocalModelSetup controller={fakeController()} transport={transport} />);
      expect(await screen.findByText("在这台电脑上运行模型")).toBeTruthy();
    } finally {
      await __setLocaleForTests("en");
    }
  });
});
