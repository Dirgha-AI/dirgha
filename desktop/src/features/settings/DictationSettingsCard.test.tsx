import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  DictationSettings,
  MethodParams,
  MethodResults,
  SettingsSnapshot,
} from "../../generated/app-server";
import type { ClientRuntime, RpcMethod } from "../../rpc/contracts";
import { DictationSettingsCard } from "./DictationSettingsCard";

const MODEL = "mlx-community/parakeet-tdt-0.6b-v3";
const PAYLOAD = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x01, 0x02, 0x03]);

const SAVED: DictationSettings = {
  endpoint: "http://127.0.0.1:8000/v1",
  model: MODEL,
  language: null,
  apiKeyEnv: null,
  timeoutSeconds: 60,
  maxAudioSeconds: 120,
};

function settings(dictation: DictationSettings | null = null): SettingsSnapshot {
  return {
    configPath: "/tmp/deepcode_config.json",
    configRevision: "rev-1",
    agents: {},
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
    dictation,
  } as unknown as SettingsSnapshot;
}

class FakeRuntime {
  transcript = { text: "hello from the microphone", model: MODEL };
  error: Error | null = null;
  readonly requests: Array<{ method: RpcMethod; params: unknown }> = [];

  async request<M extends RpcMethod>(
    method: M,
    params: MethodParams[M],
  ): Promise<MethodResults[M]> {
    this.requests.push({ method, params });
    if (method !== "dictation/transcribe") {
      throw new Error(`Unexpected method: ${method}`);
    }
    if (this.error) throw this.error;
    return this.transcript as MethodResults[M];
  }
}

class FakeTrack {
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

class FakeStream {
  readonly track = new FakeTrack();
  getTracks() {
    return [this.track];
  }
}

class FakeRecorder {
  static created: FakeRecorder[] = [];
  static isTypeSupported(type: string) {
    return type === "audio/webm";
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(
    readonly stream: FakeStream,
    readonly options?: { mimeType?: string; audioBitsPerSecond?: number },
  ) {
    this.mimeType = options?.mimeType ?? "";
    FakeRecorder.created.push(this);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.ondataavailable?.({
      data: new Blob([PAYLOAD.buffer as ArrayBuffer], { type: this.mimeType }),
    } as BlobEvent);
    this.onstop?.();
  }
}

let stream: FakeStream;
let getUserMedia: ReturnType<typeof vi.fn>;

beforeAll(() => initI18n());
beforeEach(() => {
  __setLocaleForTests("en");
  window.localStorage.clear();
  stream = new FakeStream();
  getUserMedia = vi.fn(async () => stream as unknown as MediaStream);
  FakeRecorder.created = [];
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia },
    configurable: true,
  });
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DictationSettingsCard", () => {
  it("is off by default and asks for a saved endpoint before testing", () => {
    const onUpdate = vi.fn(async () => true);
    render(
      <DictationSettingsCard
        runtime={new FakeRuntime() as unknown as ClientRuntime}
        settings={settings(null)}
        busy={false}
        scope="user"
        onUpdate={onUpdate}
      />,
    );

    const toggle = screen.getByLabelText("Enable voice input");
    expect(toggle).toHaveProperty("checked", false);
    expect(screen.queryByLabelText("Endpoint")).toBeNull();
    expect(screen.getByRole("button", { name: "Test microphone" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("status").textContent).toMatch(
      /Save a dictation endpoint first/,
    );
    expect(window.localStorage.length).toBe(0);
  });

  it("validates the form and saves the dictation block in user scope", async () => {
    const onUpdate = vi.fn(async () => true);
    render(
      <DictationSettingsCard
        runtime={new FakeRuntime() as unknown as ClientRuntime}
        settings={settings(null)}
        busy={false}
        scope="project"
        onUpdate={onUpdate}
      />,
    );

    fireEvent.click(screen.getByLabelText("Enable voice input"));
    const endpoint = screen.getByLabelText("Endpoint") as HTMLInputElement;
    const model = screen.getByLabelText("Model") as HTMLInputElement;
    expect(endpoint.value).toBe("http://127.0.0.1:8000/v1");
    expect(model.value).toBe(MODEL);

    fireEvent.change(endpoint, { target: { value: "ftp://not-http" } });
    fireEvent.click(screen.getByRole("button", { name: "Save voice settings" }));
    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/http:\/\/ or https:\/\//);

    fireEvent.change(endpoint, { target: { value: " http://127.0.0.1:8000/v1 " } });
    fireEvent.change(screen.getByLabelText("Language hint (optional)"), {
      target: { value: "en" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save voice settings" }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(onUpdate).toHaveBeenCalledWith(
      {
        dictation: {
          endpoint: "http://127.0.0.1:8000/v1",
          model: MODEL,
          language: "en",
          apiKeyEnv: null,
          timeoutSeconds: 60,
          maxAudioSeconds: 120,
        },
      },
      "user",
    );
  });

  it("reads a saved block and turns dictation off with a null patch", () => {
    const onUpdate = vi.fn(async () => true);
    render(
      <DictationSettingsCard
        runtime={new FakeRuntime() as unknown as ClientRuntime}
        settings={settings(SAVED)}
        busy={false}
        scope="user"
        onUpdate={onUpdate}
      />,
    );

    const toggle = screen.getByLabelText("Enable voice input");
    expect(toggle).toHaveProperty("checked", true);
    expect((screen.getByLabelText("Endpoint") as HTMLInputElement).value).toBe(
      SAVED.endpoint,
    );
    expect(screen.getByRole("status").textContent).toMatch(
      /Saved: mlx-community\/parakeet-tdt-0\.6b-v3 at http:\/\/127\.0\.0\.1:8000\/v1/,
    );

    fireEvent.click(toggle);
    expect(onUpdate).toHaveBeenCalledWith({ dictation: null }, "user");
    expect(screen.queryByLabelText("Endpoint")).toBeNull();
  });

  it("records a short clip, transcribes it through the saved endpoint, and shows the transcript", async () => {
    const runtime = new FakeRuntime();
    render(
      <DictationSettingsCard
        runtime={runtime as unknown as ClientRuntime}
        settings={settings(SAVED)}
        busy={false}
        scope="user"
        onUpdate={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test microphone" }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    const stop = await screen.findByRole("button", { name: "Stop and transcribe" });
    expect(screen.getByRole("status").textContent).toMatch(/Recording a short clip/);

    fireEvent.click(stop);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Transcript: hello from the microphone",
      ),
    );
    expect(runtime.requests).toHaveLength(1);
    const params = runtime.requests[0].params as MethodParams["dictation/transcribe"];
    expect(runtime.requests[0].method).toBe("dictation/transcribe");
    expect(params.mimeType).toBe("audio/webm");
    expect(atob(params.audio)).toBe(String.fromCharCode(...PAYLOAD));
    expect(stream.track.stopped).toBe(true);
  });

  it("reports a transcription failure without hiding the form", async () => {
    const runtime = new FakeRuntime();
    runtime.error = new Error("DICTATION_UNAVAILABLE: endpoint refused the clip");
    render(
      <DictationSettingsCard
        runtime={runtime as unknown as ClientRuntime}
        settings={settings(SAVED)}
        busy={false}
        scope="user"
        onUpdate={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test microphone" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Stop and transcribe" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Test failed: DICTATION_UNAVAILABLE",
      ),
    );
    expect(screen.getByLabelText("Endpoint")).toBeTruthy();
  });
});
