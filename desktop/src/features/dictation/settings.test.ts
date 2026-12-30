import { describe, expect, it } from "vitest";

import type { DictationSettings, SettingsSnapshot } from "../../generated/app-server";
import {
  DEFAULT_DICTATION_ENDPOINT,
  DEFAULT_DICTATION_MAX_AUDIO_SECONDS,
  DEFAULT_DICTATION_MODEL,
  DEFAULT_DICTATION_TIMEOUT_SECONDS,
  dictationFormFrom,
  dictationFormProblem,
  dictationPatch,
  dictationSignature,
  readDictationSettings,
} from "./settings";

const SAVED: DictationSettings = {
  endpoint: "http://127.0.0.1:8000/v1",
  model: "mlx-community/parakeet-tdt-0.6b-v3",
  language: "en",
  apiKeyEnv: "OPENAI_API_KEY",
  timeoutSeconds: 45,
  maxAudioSeconds: 90,
};

describe("dictation settings helpers", () => {
  it("reads the saved block from the settings snapshot", () => {
    expect(readDictationSettings(null)).toBeNull();
    expect(readDictationSettings({} as SettingsSnapshot)).toBeNull();
    expect(
      readDictationSettings({ dictation: SAVED } as unknown as SettingsSnapshot),
    ).toEqual(SAVED);
  });

  it("starts disabled with sensible defaults and fills the form from a saved block", () => {
    expect(dictationFormFrom(null)).toEqual({
      enabled: false,
      endpoint: DEFAULT_DICTATION_ENDPOINT,
      model: DEFAULT_DICTATION_MODEL,
      language: "",
      apiKeyEnv: "",
      timeoutSeconds: String(DEFAULT_DICTATION_TIMEOUT_SECONDS),
      maxAudioSeconds: String(DEFAULT_DICTATION_MAX_AUDIO_SECONDS),
    });
    expect(dictationFormFrom(SAVED)).toEqual({
      enabled: true,
      endpoint: SAVED.endpoint,
      model: SAVED.model,
      language: "en",
      apiKeyEnv: "OPENAI_API_KEY",
      timeoutSeconds: "45",
      maxAudioSeconds: "90",
    });
  });

  it("builds the enable patch with null for empty optional fields", () => {
    const patch = dictationPatch({
      enabled: true,
      endpoint: "  http://127.0.0.1:8000/v1  ",
      model: "  mlx-community/parakeet-tdt-0.6b-v3 ",
      language: " ",
      apiKeyEnv: "",
      timeoutSeconds: "60",
      maxAudioSeconds: "120",
    });
    expect(patch).toEqual({
      dictation: {
        endpoint: "http://127.0.0.1:8000/v1",
        model: "mlx-community/parakeet-tdt-0.6b-v3",
        language: null,
        apiKeyEnv: null,
        timeoutSeconds: 60,
        maxAudioSeconds: 120,
      },
    });
  });

  it("accepts the local runner and keeps explicit optional values", () => {
    expect(
      dictationPatch({
        enabled: true,
        endpoint: "local",
        model: "parakeet",
        language: "pt",
        apiKeyEnv: "ASR_TOKEN",
        timeoutSeconds: "30",
        maxAudioSeconds: "45",
      }),
    ).toEqual({
      dictation: {
        endpoint: "local",
        model: "parakeet",
        language: "pt",
        apiKeyEnv: "ASR_TOKEN",
        timeoutSeconds: 30,
        maxAudioSeconds: 45,
      },
    });
  });

  it("disables dictation with a null block", () => {
    expect(dictationPatch({ ...dictationFormFrom(SAVED), enabled: false })).toEqual({
      dictation: null,
    });
  });

  it("names the first invalid field and refuses to build a patch", () => {
    const base = dictationFormFrom(SAVED);
    expect(dictationFormProblem({ ...base, endpoint: "" })).toBe("endpoint");
    expect(dictationFormProblem({ ...base, endpoint: "ftp://host" })).toBe("endpoint");
    expect(dictationFormProblem({ ...base, endpoint: "http://" })).toBe("endpoint");
    expect(
      dictationFormProblem({ ...base, endpoint: "http://127.0.0.1:8000/v1?x=1" }),
    ).toBe("endpoint");
    expect(
      dictationFormProblem({ ...base, endpoint: "http://127.0.0.1:8000/v1#frag" }),
    ).toBe("endpoint");
    expect(
      dictationFormProblem({ ...base, endpoint: "http://user:pass@127.0.0.1:8000/v1" }),
    ).toBe("endpoint");
    expect(dictationFormProblem({ ...base, model: "  " })).toBe("model");
    expect(dictationFormProblem({ ...base, timeoutSeconds: "0" })).toBe("timeoutSeconds");
    expect(dictationFormProblem({ ...base, timeoutSeconds: "601" })).toBe("timeoutSeconds");
    expect(dictationFormProblem({ ...base, timeoutSeconds: "abc" })).toBe("timeoutSeconds");
    expect(dictationFormProblem({ ...base, maxAudioSeconds: "0" })).toBe("maxAudioSeconds");
    expect(dictationFormProblem({ ...base, maxAudioSeconds: "1.5" })).toBe("maxAudioSeconds");
    expect(dictationFormProblem({ ...base, maxAudioSeconds: "601" })).toBe("maxAudioSeconds");
    expect(dictationFormProblem(base)).toBeNull();
    expect(dictationPatch({ ...base, model: "" })).toBeNull();
  });

  it("signs the saved block stably so the form resets only on a real change", () => {
    expect(dictationSignature(null)).toBe("null");
    expect(dictationSignature(SAVED)).toBe(dictationSignature({ ...SAVED }));
    expect(dictationSignature(SAVED)).not.toBe(
      dictationSignature({ ...SAVED, model: "other" }),
    );
  });
});
