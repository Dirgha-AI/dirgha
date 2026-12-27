/**
 * Voice input (dictation) settings card.
 *
 * Dictation is opt-in by presence: the app server reports a microphone only
 * when the user-level config has a `dictation` block. This card writes that
 * block through `settings/update` (user scope only — a project config cannot
 * redirect the microphone), so voice can be configured without editing
 * ~/.deepcode/deepcode_config.json by hand. It also records a short clip and
 * sends it to `dictation/transcribe`, so the saved endpoint can be tested
 * from here before the composer microphone is used.
 */

import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  ConfigScope,
  JsonObject,
  SettingsSnapshot,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  dictationFormFrom,
  dictationFormProblem,
  dictationPatch,
  dictationSignature,
  readDictationSettings,
  type DictationForm,
  type DictationFormProblem,
} from "../dictation/settings";
import styles from "../management/ManagementWorkspace.module.css";

const MIME_CANDIDATES = ["audio/webm", "audio/ogg", "audio/mp4"] as const;
const TEST_MAX_SECONDS = 10;

interface DictationSettingsCardProps {
  runtime: ClientRuntime;
  settings: SettingsSnapshot | null;
  busy: boolean;
  scope: ConfigScope;
  onUpdate(
    patch: JsonObject,
    scope: ConfigScope,
    riskAcknowledged?: boolean,
  ): Promise<boolean>;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function microphoneMessage(cause: unknown): string {
  const name =
    typeof cause === "object" && cause !== null && "name" in cause
      ? String((cause as { name: unknown }).name)
      : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow it for Dirgha in your system settings, then try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found on this machine.";
  }
  return `The microphone could not be opened (${messageOf(cause)}).`;
}

function preferredMimeType(): string {
  const Recorder = globalThis.MediaRecorder;
  if (typeof Recorder?.isTypeSupported !== "function") return "";
  for (const candidate of MIME_CANDIDATES) {
    if (Recorder.isTypeSupported(candidate)) return candidate;
  }
  return "";
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export function DictationSettingsCard({
  runtime,
  settings,
  busy,
  onUpdate,
}: DictationSettingsCardProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const toggleId = useId();
  const endpointId = useId();
  const endpointLabelId = useId();
  const endpointHintId = useId();
  const modelId = useId();
  const modelLabelId = useId();
  const modelHintId = useId();
  const languageId = useId();
  const languageLabelId = useId();
  const languageHintId = useId();
  const apiKeyEnvId = useId();
  const apiKeyEnvLabelId = useId();
  const apiKeyEnvHintId = useId();
  const timeoutId = useId();
  const timeoutLabelId = useId();
  const maxAudioId = useId();
  const maxAudioLabelId = useId();
  const errorId = useId();
  const testStatusId = useId();

  const saved = readDictationSettings(settings);
  const signature = dictationSignature(saved);
  const [form, setForm] = useState<DictationForm>(() =>
    dictationFormFrom(saved),
  );
  const [showProblem, setShowProblem] = useState(false);
  const [testState, setTestState] = useState<
    "idle" | "recording" | "transcribing"
  >("idle");
  const [testTranscript, setTestTranscript] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mimeRef = useRef("");
  const discardRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setForm(dictationFormFrom(JSON.parse(signature) as typeof saved));
    setShowProblem(false);
  }, [signature]);

  const releaseStream = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      discardRef.current = true;
      try {
        recorderRef.current?.stop();
      } catch {
        // The recorder was already inactive.
      }
      releaseStream();
    },
    [],
  );

  const problem = dictationFormProblem(form);
  const problemText = (kind: DictationFormProblem | null): string | null => {
    if (kind === "endpoint") {
      return t(
        "settings.dictation.problemEndpoint",
        "Enter an http:// or https:// base URL, or `local` for a local Parakeet runner.",
      );
    }
    if (kind === "model") {
      return t(
        "settings.dictation.problemModel",
        "Enter the model name the transcription server should use.",
      );
    }
    if (kind === "timeoutSeconds") {
      return t(
        "settings.dictation.problemTimeout",
        "Timeout must be between 1 and 600 seconds.",
      );
    }
    if (kind === "maxAudioSeconds") {
      return t(
        "settings.dictation.problemMaxAudio",
        "Maximum recording length must be a whole number from 1 to 600 seconds.",
      );
    }
    return null;
  };

  const update = (field: keyof DictationForm, value: string | boolean) => {
    setForm((current) => ({ ...current, [field]: value }));
    setShowProblem(false);
  };

  const save = (patch: JsonObject) => {
    void onUpdate(patch, "user");
  };

  const onToggle = (enabled: boolean) => {
    if (!enabled) {
      setForm((current) => ({ ...current, enabled: false }));
      setShowProblem(false);
      save({ dictation: null });
      return;
    }
    setForm((current) => ({ ...current, enabled: true }));
  };

  const onSave = () => {
    const patch = dictationPatch(form);
    if (!patch) {
      setShowProblem(true);
      return;
    }
    save(patch);
  };

  const finishTest = async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    releaseStream();
    const chunks = chunksRef.current;
    chunksRef.current = [];
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (discardRef.current) {
      discardRef.current = false;
      setTestState("idle");
      return;
    }
    const mimeType = (
      recorder?.mimeType ||
      mimeRef.current ||
      chunks[0]?.type ||
      ""
    )
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!chunks.length || !mimeType) {
      setTestState("idle");
      setTestError(
        t(
          "settings.dictation.testEmpty",
          "The recording was empty; nothing was transcribed.",
        ),
      );
      return;
    }
    setTestState("transcribing");
    try {
      const audio = await blobToBase64(new Blob(chunks, { type: mimeType }));
      const result = await runtime.request("dictation/transcribe", {
        audio,
        mimeType,
      });
      setTestTranscript(
        result.text ||
          t("settings.dictation.testSilent", "(no speech detected)"),
      );
    } catch (cause) {
      setTestError(messageOf(cause));
    } finally {
      setTestState("idle");
    }
  };

  const startTest = async () => {
    setTestTranscript(null);
    setTestError(null);
    const Recorder = globalThis.MediaRecorder;
    if (
      typeof Recorder === "undefined" ||
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setTestError(
        t(
          "settings.dictation.testUnavailable",
          "Recording is not available in this environment.",
        ),
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = preferredMimeType();
      const recorder = mimeType
        ? new Recorder(stream, { mimeType, audioBitsPerSecond: 32_000 })
        : new Recorder(stream, { audioBitsPerSecond: 32_000 });
      recorderRef.current = recorder;
      chunksRef.current = [];
      mimeRef.current = mimeType;
      discardRef.current = false;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        void finishTest();
      };
      recorder.start();
      setTestState("recording");
      timerRef.current = setTimeout(() => {
        recorderRef.current?.stop();
      }, TEST_MAX_SECONDS * 1000);
    } catch (cause) {
      releaseStream();
      setTestError(microphoneMessage(cause));
    }
  };

  const stopTest = () => {
    recorderRef.current?.stop();
  };

  const testDisabled = busy || saved === null || testState === "transcribing";

  return (
    <section className={styles.formCard} aria-labelledby={headingId}>
      <header>
        <div>
          <h2 id={headingId}>
            {t("settings.dictation.title", "Voice input (dictation)")}
          </h2>
          <p className={styles.cardDescription}>
            {t(
              "settings.dictation.description",
              "Push-to-talk dictation in the composer, transcribed by an OpenAI-compatible speech-to-text endpoint such as a local Parakeet server. Off by default; the microphone appears only after a dictation block is saved in your user config.",
            )}
          </p>
        </div>
      </header>

      <div className={styles.formGrid}>
        <label htmlFor={toggleId}>
          <input
            id={toggleId}
            type="checkbox"
            checked={form.enabled}
            disabled={busy}
            onChange={(event) => onToggle(event.target.checked)}
          />{" "}
          {t("settings.dictation.toggle", "Enable voice input")}
        </label>

        {form.enabled ? (
          <>
            <label htmlFor={endpointId}>
              <span id={endpointLabelId}>
                {t("settings.dictation.endpoint", "Endpoint")}
              </span>
              <input
                id={endpointId}
                type="text"
                value={form.endpoint}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                placeholder="http://127.0.0.1:8000/v1"
                aria-labelledby={endpointLabelId}
                aria-describedby={
                  showProblem && problem === "endpoint"
                    ? `${endpointHintId} ${errorId}`
                    : endpointHintId
                }
                onChange={(event) => update("endpoint", event.target.value)}
              />
              <small id={endpointHintId}>
                {t(
                  "settings.dictation.endpointHint",
                  "Base URL of the transcription server (it posts to <endpoint>/audio/transcriptions), or `local` for a local Parakeet runner.",
                )}
              </small>
            </label>
            <label htmlFor={modelId}>
              <span id={modelLabelId}>
                {t("settings.dictation.model", "Model")}
              </span>
              <input
                id={modelId}
                type="text"
                value={form.model}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                placeholder="mlx-community/parakeet-tdt-0.6b-v3"
                aria-labelledby={modelLabelId}
                aria-describedby={
                  showProblem && problem === "model"
                    ? `${modelHintId} ${errorId}`
                    : modelHintId
                }
                onChange={(event) => update("model", event.target.value)}
              />
              <small id={modelHintId}>
                {t(
                  "settings.dictation.modelHint",
                  "The model name the server should transcribe with.",
                )}
              </small>
            </label>
            <label htmlFor={languageId}>
              <span id={languageLabelId}>
                {t("settings.dictation.language", "Language hint (optional)")}
              </span>
              <input
                id={languageId}
                type="text"
                value={form.language}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                placeholder="en"
                aria-labelledby={languageLabelId}
                aria-describedby={languageHintId}
                onChange={(event) => update("language", event.target.value)}
              />
              <small id={languageHintId}>
                {t(
                  "settings.dictation.languageHint",
                  "Leave empty to let the model detect the language.",
                )}
              </small>
            </label>
            <label htmlFor={apiKeyEnvId}>
              <span id={apiKeyEnvLabelId}>
                {t("settings.dictation.apiKeyEnv", "API key env var (optional)")}
              </span>
              <input
                id={apiKeyEnvId}
                type="text"
                value={form.apiKeyEnv}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                placeholder="OPENAI_API_KEY"
                aria-labelledby={apiKeyEnvLabelId}
                aria-describedby={apiKeyEnvHintId}
                onChange={(event) => update("apiKeyEnv", event.target.value)}
              />
              <small id={apiKeyEnvHintId}>
                {t(
                  "settings.dictation.apiKeyEnvHint",
                  "Name of the environment variable holding the bearer token. The secret is never stored in the config file.",
                )}
              </small>
            </label>
            <label htmlFor={timeoutId}>
              <span id={timeoutLabelId}>
                {t("settings.dictation.timeout", "Timeout (seconds)")}
              </span>
              <input
                id={timeoutId}
                type="number"
                min={1}
                max={600}
                value={form.timeoutSeconds}
                disabled={busy}
                aria-labelledby={timeoutLabelId}
                aria-describedby={
                  showProblem && problem === "timeoutSeconds" ? errorId : undefined
                }
                onChange={(event) => update("timeoutSeconds", event.target.value)}
              />
            </label>
            <label htmlFor={maxAudioId}>
              <span id={maxAudioLabelId}>
                {t("settings.dictation.maxAudio", "Max recording (seconds)")}
              </span>
              <input
                id={maxAudioId}
                type="number"
                min={1}
                max={600}
                value={form.maxAudioSeconds}
                disabled={busy}
                aria-labelledby={maxAudioLabelId}
                aria-describedby={
                  showProblem && problem === "maxAudioSeconds" ? errorId : undefined
                }
                onChange={(event) => update("maxAudioSeconds", event.target.value)}
              />
            </label>
          </>
        ) : null}
      </div>

      {showProblem && problemText(problem) ? (
        <p id={errorId} role="alert" className={styles.note}>
          {problemText(problem)}
        </p>
      ) : null}

      <div className={styles.formActions}>
        {form.enabled ? (
          <button type="button" disabled={busy} onClick={onSave}>
            {t("settings.dictation.save", "Save voice settings")}
          </button>
        ) : null}
        <button
          type="button"
          disabled={testDisabled}
          aria-describedby={testStatusId}
          onClick={() => {
            if (testState === "recording") stopTest();
            else void startTest();
          }}
        >
          {testState === "recording"
            ? t("settings.dictation.testStop", "Stop and transcribe")
            : testState === "transcribing"
              ? t("settings.dictation.testTranscribing", "Transcribing…")
              : t("settings.dictation.test", "Test microphone")}
        </button>
      </div>

      <p id={testStatusId} role="status" className={styles.note}>
        {testState === "recording"
          ? t(
              "settings.dictation.testRecording",
              "Recording a short clip — stop to transcribe it.",
            )
          : testTranscript !== null
            ? t("settings.dictation.testResult", "Transcript: {{text}}", {
                text: testTranscript,
              })
            : testError !== null
              ? t("settings.dictation.testFailed", "Test failed: {{error}}", {
                  error: testError,
                })
              : saved === null
                ? t(
                    "settings.dictation.testNeedsSave",
                    "Save a dictation endpoint first, then test the microphone.",
                  )
                : t(
                    "settings.dictation.testReady",
                    "Saved: {{model}} at {{endpoint}}. The composer shows a microphone button.",
                    { model: saved.model, endpoint: saved.endpoint },
                  )}
      </p>
    </section>
  );
}
