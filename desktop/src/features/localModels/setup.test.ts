import { describe, expect, it } from "vitest";

import {
  connectionForLocalModel,
  localConnectionId,
  openAiBaseUrl,
  planLocalSetup,
  pullBytesLabel,
  pullStatusLabel,
} from "./setup";
import type {
  HardwareInfo,
  LocalRuntimeProbe,
  LocalRuntimeStatus,
  PullProgress,
} from "./types";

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

describe("planLocalSetup", () => {
  it("offers a one-click download when Ollama is running without the recommended model", () => {
    const plan = planLocalSetup(
      hardware(),
      probe(runtime("ollama", { reachable: true, installed: true, models: [] })),
    );
    expect(plan.kind).toBe("pull");
    if (plan.kind === "pull") {
      expect(plan.model.id).toBe("qwen2.5-coder:7b");
      expect(plan.runtime.baseUrl).toBe("http://127.0.0.1:11434");
    }
  });

  it("offers to use the model when Ollama already has it", () => {
    const plan = planLocalSetup(
      hardware(),
      probe(
        runtime("ollama", {
          reachable: true,
          installed: true,
          models: [{ id: "qwen2.5-coder:7b", sizeBytes: 4_661_224_676 }],
        }),
      ),
    );
    expect(plan.kind).toBe("ready");
    if (plan.kind === "ready") {
      expect(plan.installedModelId).toBe("qwen2.5-coder:7b");
      expect(plan.model?.label).toBe("Qwen2.5 Coder 7B");
    }
  });

  it("asks the user to start Ollama when it is installed but not running", () => {
    const plan = planLocalSetup(
      hardware(),
      probe(runtime("ollama", { reachable: false, installed: true })),
    );
    expect(plan.kind).toBe("start-ollama");
    if (plan.kind === "start-ollama") {
      expect(plan.model.id).toBe("qwen2.5-coder:7b");
    }
  });

  it("offers the install page when Ollama is missing", () => {
    const plan = planLocalSetup(hardware(), probe(runtime("ollama")));
    expect(plan.kind).toBe("install-ollama");
  });

  it("connects a running llama.cpp server instead of installing Ollama", () => {
    const plan = planLocalSetup(
      hardware(),
      probe(
        runtime("ollama"),
        runtime("llamacpp", {
          reachable: true,
          models: [{ id: "qwen2.5-coder-7b-instruct", sizeBytes: null }],
        }),
      ),
    );
    expect(plan.kind).toBe("connect-llamacpp");
    if (plan.kind === "connect-llamacpp") {
      expect(plan.modelId).toBe("qwen2.5-coder-7b-instruct");
      expect(plan.model?.id).toBe("qwen2.5-coder:7b");
    }
  });

  it("connects a running LM Studio server", () => {
    const plan = planLocalSetup(
      hardware(),
      probe(
        runtime("ollama"),
        runtime("lmstudio", {
          reachable: true,
          models: [{ id: "llama-3.2-3b-instruct", sizeBytes: null }],
        }),
      ),
    );
    expect(plan.kind).toBe("connect-lmstudio");
  });

  it("prefers pulling the recommended model over connecting another runtime", () => {
    const plan = planLocalSetup(
      hardware(),
      probe(
        runtime("ollama", { reachable: true, installed: true }),
        runtime("llamacpp", {
          reachable: true,
          models: [{ id: "some-model", sizeBytes: null }],
        }),
      ),
    );
    expect(plan.kind).toBe("pull");
  });

  it("reports no local fit on a machine below the smallest model", () => {
    const plan = planLocalSetup(
      hardware({ totalRamMb: 4096, cpuCores: 2 }),
      probe(runtime("ollama")),
    );
    expect(plan.kind).toBe("no-local-fit");
    if (plan.kind === "no-local-fit") {
      expect(plan.recommendation.primary).toBeNull();
    }
  });

  it("still uses an already-installed model on a small machine", () => {
    const plan = planLocalSetup(
      hardware({ totalRamMb: 4096, cpuCores: 2 }),
      probe(
        runtime("ollama", {
          reachable: true,
          installed: true,
          models: [{ id: "llama3.2:3b", sizeBytes: 2_019_393_189 }],
        }),
      ),
    );
    expect(plan.kind).toBe("ready");
    if (plan.kind === "ready") {
      expect(plan.installedModelId).toBe("llama3.2:3b");
    }
  });
});

describe("connectionForLocalModel", () => {
  it("builds an Ollama connection on the OpenAI-compatible /v1 root", () => {
    const connection = connectionForLocalModel(
      "ollama",
      "qwen2.5-coder:7b",
      "http://127.0.0.1:11434",
    );
    expect(connection).toMatchObject({
      id: "ollama",
      template: "ollama",
      adapter: "openai_compat",
      auth: "none",
      apiBase: "http://127.0.0.1:11434/v1",
      modelCatalog: "manual",
      manualModels: ["qwen2.5-coder:7b"],
      enabled: true,
    });
  });

  it("uses the local vllm template for llama.cpp and LM Studio", () => {
    const llamacpp = connectionForLocalModel(
      "llamacpp",
      "qwen2.5-coder-7b-instruct",
      "http://127.0.0.1:8080/",
    );
    expect(llamacpp).toMatchObject({
      id: "llamacpp",
      template: "vllm",
      auth: "none",
      apiBase: "http://127.0.0.1:8080/v1",
      manualModels: ["qwen2.5-coder-7b-instruct"],
    });
    const lmstudio = connectionForLocalModel(
      "lmstudio",
      "llama-3.2-3b-instruct",
      "http://127.0.0.1:1234/v1",
    );
    expect(lmstudio.apiBase).toBe("http://127.0.0.1:1234/v1");
  });

  it("does not double the /v1 suffix", () => {
    expect(openAiBaseUrl("http://127.0.0.1:11434/v1/")).toBe(
      "http://127.0.0.1:11434/v1",
    );
    expect(openAiBaseUrl("http://127.0.0.1:11434")).toBe(
      "http://127.0.0.1:11434/v1",
    );
  });

  it("reuses an existing connection only when it is the same local endpoint", () => {
    const reused = connectionForLocalModel(
      "ollama",
      "qwen2.5-coder:7b",
      "http://127.0.0.1:11434",
      [
        {
          id: "ollama",
          apiBase: "http://127.0.0.1:11434/v1/",
          manualModels: ["llama3.2:3b"],
        },
      ],
    );
    expect(reused.id).toBe("ollama");
    expect(reused.manualModels).toEqual(["llama3.2:3b", "qwen2.5-coder:7b"]);
  });

  it("derives a new id instead of overwriting a different connection", () => {
    const other = connectionForLocalModel(
      "ollama",
      "qwen2.5-coder:7b",
      "http://127.0.0.1:11434",
      [{ id: "ollama", apiBase: "http://192.168.1.50:11434/v1", manualModels: ["custom"] }],
    );
    expect(other.id).toBe("ollama-2");
    expect(other.manualModels).toEqual(["qwen2.5-coder:7b"]);
    expect(other.apiBase).toBe("http://127.0.0.1:11434/v1");

    const third = connectionForLocalModel(
      "ollama",
      "qwen2.5-coder:7b",
      "http://127.0.0.1:11434",
      [{ id: "ollama" }, { id: "ollama-2" }],
    );
    expect(third.id).toBe("ollama-3");
  });

  it("matches the connection editor's id convention", () => {
    expect(localConnectionId("llamacpp")).toBe("llamacpp");
    expect(localConnectionId("llamacpp", ["llamacpp"])).toBe("llamacpp-2");
    expect(localConnectionId("llamacpp", ["llamacpp", "llamacpp-2"])).toBe(
      "llamacpp-3",
    );
  });
});

describe("pull labels", () => {
  const progress = (overrides: Partial<PullProgress> = {}): PullProgress => ({
    model: "qwen2.5-coder:7b",
    status: "pulling abc",
    completed: null,
    total: null,
    percent: null,
    done: false,
    error: null,
    ...overrides,
  });

  it("describes progress, completion and errors", () => {
    expect(pullStatusLabel(null)).toBe("Starting download…");
    expect(pullStatusLabel(progress({ percent: 42.4 }))).toBe("Downloading 42%");
    expect(pullStatusLabel(progress({ status: "pulling manifest" }))).toBe(
      "Reading model manifest…",
    );
    expect(pullStatusLabel(progress({ status: "verifying sha256 digest" }))).toBe(
      "Verifying download…",
    );
    expect(pullStatusLabel(progress({ done: true, status: "success" }))).toBe(
      "Download complete",
    );
    expect(pullStatusLabel(progress({ error: "disk full" }))).toBe("disk full");
  });

  it("formats byte counts in GB", () => {
    expect(pullBytesLabel(progress({ completed: 1_200_000_000, total: 4_700_000_000 }))).toBe(
      "1.2 GB of 4.7 GB",
    );
    expect(pullBytesLabel(progress())).toBeNull();
    expect(pullBytesLabel(null)).toBeNull();
  });
});
