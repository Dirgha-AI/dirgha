import { describe, expect, it } from "vitest";
import {
  createAutoSpeechAdapter,
  createCapacitorSpeechAdapter,
  createUnavailableSpeechAdapter,
  createWebSpeechAdapter,
  normalizeSpeechPermission,
  SpeechUnavailableError,
  type CapacitorSpeechPluginLike,
  type SpeechError,
  type SpeechPermissionStatus,
  type SpeechResult,
  type WebSpeechRecognitionLike,
  type WebSpeechResultListLike,
} from "./adapter";
import type { PluginListenerHandleLike } from "../native/plugin-handle";

class FakeSpeechPlugin implements CapacitorSpeechPluginLike {
  availableResult = true;
  permission = "granted";
  requestResult: string | null = null;
  started = 0;
  stopped = 0;
  startResult: { matches?: string[] } | void = undefined;
  startOptions: Record<string, unknown> | null = null;
  partial: ((data: { partialResults?: string; matches?: string[] }) => void) | null = null;
  listening: ((data: { status?: string }) => void) | null = null;
  removed = 0;

  async available() {
    return { available: this.availableResult };
  }
  async checkPermissions() {
    return { speechRecognition: this.permission };
  }
  async requestPermissions() {
    if (this.requestResult) this.permission = this.requestResult;
    return { speechRecognition: this.permission };
  }
  async start(options: Parameters<CapacitorSpeechPluginLike["start"]>[0]) {
    this.started += 1;
    this.startOptions = options;
    return this.startResult;
  }
  async stop() {
    this.stopped += 1;
  }
  addListener(
    eventName: "partialResults" | "listeningState",
    listener:
      | ((data: { partialResults?: string; matches?: string[] }) => void)
      | ((data: { status?: string }) => void),
  ): PluginListenerHandleLike {
    if (eventName === "partialResults") {
      this.partial = listener as (data: { partialResults?: string; matches?: string[] }) => void;
    } else {
      this.listening = listener as (data: { status?: string }) => void;
    }
    return {
      remove: () => {
        this.removed += 1;
      },
    };
  }
  emitPartial(text: string) {
    this.partial?.({ partialResults: text });
  }
  emitListening(status: string) {
    this.listening?.({ status });
  }
}

class FakeRecognition implements WebSpeechRecognitionLike {
  lang = "";
  continuous = true;
  interimResults = false;
  maxAlternatives = 0;
  started = 0;
  stopped = 0;
  aborted = 0;
  onresult: WebSpeechRecognitionLike["onresult"] = null;
  onerror: WebSpeechRecognitionLike["onerror"] = null;
  onend: WebSpeechRecognitionLike["onend"] = null;

  start() {
    this.started += 1;
  }
  stop() {
    this.stopped += 1;
  }
  abort() {
    this.aborted += 1;
  }
  emitResults(
    results: Array<{ transcript: string; isFinal: boolean }>,
    resultIndex = 0,
  ) {
    const list = results.map((result) =>
      Object.assign([{ transcript: result.transcript, confidence: 0.9 }], {
        isFinal: result.isFinal,
      }),
    );
    this.onresult?.({
      resultIndex,
      results: list as unknown as WebSpeechResultListLike,
    });
  }
  emitError(error: string) {
    this.onerror?.({ error });
  }
  emitEnd() {
    this.onend?.();
  }
}

function collect() {
  const results: SpeechResult[] = [];
  const errors: SpeechError[] = [];
  let ends = 0;
  return {
    handlers: {
      onResult: (result: SpeechResult) => results.push(result),
      onError: (error: SpeechError) => errors.push(error),
      onEnd: () => {
        ends += 1;
      },
    },
    results,
    errors,
    ends: () => ends,
  };
}

describe("permission mapping", () => {
  it("maps platform values to the four honest states", () => {
    expect(normalizeSpeechPermission("granted")).toBe("granted");
    expect(normalizeSpeechPermission("denied")).toBe("denied");
    expect(normalizeSpeechPermission("restricted")).toBe("denied");
    expect(normalizeSpeechPermission("prompt")).toBe("prompt");
    expect(normalizeSpeechPermission("prompt-with-rationale")).toBe("prompt");
    expect(normalizeSpeechPermission("unknown-value")).toBe("unavailable");
    expect(normalizeSpeechPermission(undefined)).toBe("unavailable");
  });
});

describe("unavailable adapter", () => {
  it("is honest: unavailable everywhere and start throws", async () => {
    const adapter = createUnavailableSpeechAdapter("No microphone support.");
    expect(adapter.available).toBe(false);
    expect(adapter.kind).toBe("unavailable");
    expect(adapter.reason).toBe("No microphone support.");
    expect((await adapter.checkPermission()).state).toBe("unavailable");
    expect((await adapter.requestPermission()).state).toBe("unavailable");
    await expect(adapter.start(collect().handlers)).rejects.toBeInstanceOf(
      SpeechUnavailableError,
    );
  });
});

describe("native speech adapter", () => {
  it("reports granted, denied and unavailable permission states", async () => {
    const plugin = new FakeSpeechPlugin();
    const adapter = createCapacitorSpeechAdapter(plugin);
    expect((await adapter.checkPermission()).state).toBe("granted");

    plugin.permission = "denied";
    expect((await adapter.checkPermission()).state).toBe("denied");

    plugin.permission = "prompt";
    plugin.requestResult = "granted";
    expect((await adapter.requestPermission()).state).toBe("granted");

    plugin.availableResult = false;
    expect((await adapter.checkPermission()).state).toBe("unavailable");
  });

  it("streams partial results, then finalises on stop exactly once", async () => {
    const plugin = new FakeSpeechPlugin();
    const adapter = createCapacitorSpeechAdapter(plugin);
    const captured = collect();
    const session = await adapter.start(captured.handlers);

    plugin.emitPartial("hello");
    plugin.emitPartial("hello world");
    expect(captured.results).toEqual([
      { transcript: "hello", isFinal: false },
      { transcript: "hello world", isFinal: false },
    ]);

    await session.stop();
    expect(captured.results.at(-1)).toEqual({
      transcript: "hello world",
      isFinal: true,
    });
    expect(captured.ends()).toBe(1);
    await session.stop();
    expect(captured.ends()).toBe(1);
  });

  it("delivers a final result from the start() matches", async () => {
    const plugin = new FakeSpeechPlugin();
    plugin.startResult = { matches: ["typed by voice"] };
    const adapter = createCapacitorSpeechAdapter(plugin);
    const captured = collect();
    await adapter.start(captured.handlers);
    expect(captured.results).toEqual([
      { transcript: "typed by voice", isFinal: true },
    ]);
    expect(captured.ends()).toBe(1);
    expect(plugin.startOptions).toMatchObject({ partialResults: true, maxResults: 1 });
  });

  it("cancel discards the take without delivering results", async () => {
    const plugin = new FakeSpeechPlugin();
    const adapter = createCapacitorSpeechAdapter(plugin);
    const captured = collect();
    const session = await adapter.start(captured.handlers);
    await session.cancel();
    expect(plugin.stopped).toBe(1);
    plugin.emitPartial("arrives after cancel");
    expect(captured.results).toEqual([]);
    expect(captured.ends()).toBe(0);
    expect(plugin.removed).toBeGreaterThan(0);
  });

  it("maps a start failure to an error and an end", async () => {
    const plugin = new FakeSpeechPlugin();
    plugin.start = async () => {
      throw new Error("microphone busy");
    };
    const adapter = createCapacitorSpeechAdapter(plugin);
    const captured = collect();
    await adapter.start(captured.handlers);
    expect(captured.errors[0]?.message).toBe("microphone busy");
    expect(captured.ends()).toBe(1);
  });

  it("finalises from listeningState stopped", async () => {
    const plugin = new FakeSpeechPlugin();
    const adapter = createCapacitorSpeechAdapter(plugin);
    const captured = collect();
    await adapter.start(captured.handlers);
    plugin.emitPartial("done talking");
    plugin.emitListening("stopped");
    expect(captured.results.at(-1)?.isFinal).toBe(true);
    expect(captured.ends()).toBe(1);
  });
});

describe("web speech adapter", () => {
  it("is unavailable when the browser has no recognition", async () => {
    const adapter = createWebSpeechAdapter({ recognitionFactory: null });
    expect(adapter.available).toBe(false);
    expect((await adapter.checkPermission()).state).toBe("unavailable");
    await expect(adapter.start(collect().handlers)).rejects.toBeInstanceOf(
      SpeechUnavailableError,
    );
  });

  it("streams interim and final results and ends", async () => {
    const recognition = new FakeRecognition();
    const adapter = createWebSpeechAdapter({ recognitionFactory: () => recognition });
    expect(adapter.available).toBe(true);
    const captured = collect();

    const session = await adapter.start(captured.handlers, { language: "en-IN" });
    expect(recognition.lang).toBe("en-IN");
    expect(recognition.interimResults).toBe(true);

    recognition.emitResults([{ transcript: "hel", isFinal: false }]);
    recognition.emitResults([{ transcript: "hello", isFinal: true }]);
    expect(captured.results).toEqual([
      { transcript: "hel", isFinal: false },
      { transcript: "hello", isFinal: true },
    ]);
    expect(captured.ends()).toBe(1);
    expect(session.mode).toBe("unknown");
  });

  it("caches a denied permission after a not-allowed error", async () => {
    const recognition = new FakeRecognition();
    const adapter = createWebSpeechAdapter({ recognitionFactory: () => recognition });
    const captured = collect();
    await adapter.start(captured.handlers);
    recognition.emitError("not-allowed");
    expect(captured.errors[0]?.code).toBe("not-allowed");
    expect(captured.ends()).toBe(1);
    expect((await adapter.checkPermission()).state).toBe("denied");
  });

  it("stop resolves after the recognition ends", async () => {
    const recognition = new FakeRecognition();
    const adapter = createWebSpeechAdapter({ recognitionFactory: () => recognition });
    const session = await adapter.start(collect().handlers);
    let stopped = false;
    const pending = session.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    recognition.emitEnd();
    await pending;
    expect(stopped).toBe(true);
    expect(recognition.stopped).toBe(1);
  });

  it("cancel aborts and suppresses late results", async () => {
    const recognition = new FakeRecognition();
    const adapter = createWebSpeechAdapter({ recognitionFactory: () => recognition });
    const captured = collect();
    const session = await adapter.start(captured.handlers);
    await session.cancel();
    expect(recognition.aborted).toBe(1);
    recognition.emitResults([{ transcript: "late", isFinal: true }]);
    expect(captured.results).toEqual([]);
  });
});

describe("auto selection", () => {
  it("prefers the native plugin when it loads", async () => {
    const plugin = new FakeSpeechPlugin();
    const adapter = await createAutoSpeechAdapter({ loadNative: async () => plugin });
    expect(adapter.kind).toBe("native");
  });

  it("falls back to Web Speech, then to unavailable", async () => {
    const recognition = new FakeRecognition();
    const web = await createAutoSpeechAdapter({
      loadNative: async () => null,
      createWeb: () => recognition,
    });
    expect(web.kind).toBe("web");

    const none = await createAutoSpeechAdapter({
      loadNative: async () => null,
      createWeb: null,
    });
    expect(none.kind).toBe("unavailable");
    expect(none.available).toBe(false);
  });

  it("falls back when the native loader throws", async () => {
    const adapter = await createAutoSpeechAdapter({
      loadNative: async () => {
        throw new Error("plugin exploded");
      },
      createWeb: null,
    });
    expect(adapter.kind).toBe("unavailable");
  });
});

describe("permission status shape", () => {
  it("carries an optional detail for the UI", () => {
    const status: SpeechPermissionStatus = { state: "prompt", detail: "asks on start" };
    expect(status.detail).toBe("asks on start");
  });
});
