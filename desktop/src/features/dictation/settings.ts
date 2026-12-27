/**
 * Pure helpers for the dictation settings card: read the saved block from
 * the settings snapshot, shape the form, validate it, and build the
 * `settings/update` patch.
 *
 * The app server owns the authoritative validation (endpoint URL rules,
 * ranges); these checks only stop an obviously incomplete form from being
 * sent and give the user a specific message.
 */

import type {
  DictationSettings,
  JsonObject,
  SettingsSnapshot,
} from "../../generated/app-server";

export interface DictationForm {
  enabled: boolean;
  endpoint: string;
  model: string;
  language: string;
  apiKeyEnv: string;
  timeoutSeconds: string;
  maxAudioSeconds: string;
}

export const DEFAULT_DICTATION_ENDPOINT = "http://127.0.0.1:8000/v1";
export const DEFAULT_DICTATION_MODEL = "mlx-community/parakeet-tdt-0.6b-v3";
export const DEFAULT_DICTATION_TIMEOUT_SECONDS = 60;
export const DEFAULT_DICTATION_MAX_AUDIO_SECONDS = 120;

export function readDictationSettings(
  settings: SettingsSnapshot | null,
): DictationSettings | null {
  return settings?.dictation ?? null;
}

export function dictationFormFrom(
  saved: DictationSettings | null,
): DictationForm {
  if (!saved) {
    return {
      enabled: false,
      endpoint: DEFAULT_DICTATION_ENDPOINT,
      model: DEFAULT_DICTATION_MODEL,
      language: "",
      apiKeyEnv: "",
      timeoutSeconds: String(DEFAULT_DICTATION_TIMEOUT_SECONDS),
      maxAudioSeconds: String(DEFAULT_DICTATION_MAX_AUDIO_SECONDS),
    };
  }
  return {
    enabled: true,
    endpoint: saved.endpoint,
    model: saved.model,
    language: saved.language ?? "",
    apiKeyEnv: saved.apiKeyEnv ?? "",
    timeoutSeconds: String(saved.timeoutSeconds),
    maxAudioSeconds: String(saved.maxAudioSeconds),
  };
}

export type DictationFormProblem =
  | "endpoint"
  | "model"
  | "timeoutSeconds"
  | "maxAudioSeconds";

/** The first field that stops the form from being saved, or null. */
export function dictationFormProblem(
  form: DictationForm,
): DictationFormProblem | null {
  if (!form.enabled) return null;
  const endpoint = form.endpoint.trim();
  if (!endpoint) return "endpoint";
  if (endpoint !== "local") {
    // Mirror the server's endpoint trust-boundary rules: absolute http(s) URL
    // with a host, no embedded credentials, no query or fragment.
    if (!/^https?:\/\/[^\s/?#]+/i.test(endpoint)) return "endpoint";
    if (/[?#]/.test(endpoint)) return "endpoint";
    const authority = endpoint.replace(/^https?:\/\//i, "").split("/")[0];
    if (authority.includes("@")) return "endpoint";
  }
  if (!form.model.trim()) return "model";
  const timeout = Number(form.timeoutSeconds);
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 600) {
    return "timeoutSeconds";
  }
  const maxAudio = Number(form.maxAudioSeconds);
  if (!Number.isInteger(maxAudio) || maxAudio < 1 || maxAudio > 600) {
    return "maxAudioSeconds";
  }
  return null;
}

/** The `settings/update` patch for the form, or null when it is invalid. */
export function dictationPatch(form: DictationForm): JsonObject | null {
  if (!form.enabled) return { dictation: null };
  if (dictationFormProblem(form) !== null) return null;
  return {
    dictation: {
      endpoint: form.endpoint.trim(),
      model: form.model.trim(),
      language: form.language.trim() || null,
      apiKeyEnv: form.apiKeyEnv.trim() || null,
      timeoutSeconds: Number(form.timeoutSeconds),
      maxAudioSeconds: Number(form.maxAudioSeconds),
    },
  };
}

/** Stable signature of the saved block, so the form resets only on a real change. */
export function dictationSignature(saved: DictationSettings | null): string {
  return JSON.stringify(saved ?? null);
}
