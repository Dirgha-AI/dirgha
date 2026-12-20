/**
 * Accessible hold-to-talk control.
 *
 * Pure state-to-copy mapping plus a plain DOM builder, so the same view runs
 * in the WebView, in a browser, and under jsdom in tests. The button is a real
 * `<button>` with an accessible name, `aria-pressed` and a described-by hint;
 * status changes are announced through a polite live region.
 */

import type { DictationState } from "./dictation";

export type DictationTone =
  | "neutral"
  | "listening"
  | "denied"
  | "offline"
  | "unavailable"
  | "error";

export interface DictationControlDescription {
  label: string;
  hint: string;
  liveMessage: string;
  disabled: boolean;
  pressed: boolean;
  tone: DictationTone;
}

export function describeDictationState(
  state: DictationState,
): DictationControlDescription {
  const heard = state.transcript.trim();
  switch (state.phase) {
    case "requesting-permission":
      return {
        label: "Requesting microphone permission",
        hint: "Allow microphone access to dictate, or use the keyboard microphone.",
        liveMessage: "Requesting microphone permission.",
        disabled: false,
        pressed: true,
        tone: "listening",
      };
    case "listening":
      return {
        label: "Stop dictation",
        hint: "Listening. Release to insert the transcript, or cancel to discard it.",
        liveMessage: heard ? `Listening: ${heard}` : "Listening.",
        disabled: false,
        pressed: true,
        tone: "listening",
      };
    case "denied":
      return {
        label: "Dictation unavailable: microphone access denied",
        hint: "Microphone access was denied. Enable it in system settings or use the keyboard microphone.",
        liveMessage: "Microphone access was denied.",
        disabled: false,
        pressed: false,
        tone: "denied",
      };
    case "offline":
      return {
        label: "Dictation unavailable offline",
        hint: "You are offline. Dictation needs a connection, or use the keyboard microphone.",
        liveMessage: "You are offline. Dictation is unavailable.",
        disabled: false,
        pressed: false,
        tone: "offline",
      };
    case "unavailable":
      return {
        label: "Dictation unavailable",
        hint: "Speech recognition is not available in this build. Use the keyboard microphone.",
        liveMessage: state.error ?? "Speech recognition is not available.",
        disabled: true,
        pressed: false,
        tone: "unavailable",
      };
    case "error":
      return {
        label: "Retry dictation",
        hint: state.error
          ? `${state.error} Try again or use the keyboard microphone.`
          : "Dictation failed. Try again or use the keyboard microphone.",
        liveMessage: state.error ?? "Dictation failed.",
        disabled: false,
        pressed: false,
        tone: "error",
      };
    case "idle":
    default:
      return {
        label: "Start dictation",
        hint: "Hold to dictate. Release to insert the transcript.",
        liveMessage: heard ? `Dictation: ${heard}` : "Dictation ready.",
        disabled: false,
        pressed: false,
        tone: "neutral",
      };
  }
}

export interface DictationControlOptions {
  /** Prefix for generated ids; one control per screen by default. */
  idPrefix?: string;
}

export interface DictationControlElements {
  root: HTMLElement;
  button: HTMLButtonElement;
  hint: HTMLElement;
  live: HTMLElement;
}

export function renderDictationControl(
  doc: Document,
  state: DictationState,
  options: DictationControlOptions = {},
): DictationControlElements {
  const prefix = options.idPrefix ?? "dictation";
  const description = describeDictationState(state);

  const root = doc.createElement("div");
  root.className = "dictation-control";
  root.dataset.tone = description.tone;

  const button = doc.createElement("button");
  button.type = "button";
  button.className = "dictation-button";
  button.setAttribute("aria-label", description.label);
  button.setAttribute("aria-pressed", String(description.pressed));
  button.setAttribute("aria-describedby", `${prefix}-hint`);
  button.disabled = description.disabled;
  button.dataset.phase = state.phase;
  button.textContent = description.pressed ? "Release" : "Hold to talk";

  const hint = doc.createElement("p");
  hint.id = `${prefix}-hint`;
  hint.className = "dictation-hint";
  hint.textContent = description.hint;

  const live = doc.createElement("p");
  live.className = "dictation-live";
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");
  live.textContent = description.liveMessage;

  root.append(button, hint, live);
  return { root, button, hint, live };
}
