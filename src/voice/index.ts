/**
 * Voice engine barrel — ASR providers, streaming plumbing, TTS, dictation
 * state machine, voice intents, speech packs, endpointing and telemetry.
 *
 * Ported from Sancho's voice engineering for the Dirgha CLI. The realtime
 * session spike (`realtime.ts` + `localFallback.ts`) is unchanged and still
 * simulated-only.
 */

export * from "./types.js";
export * from "./args.js";
export * from "./errors.js";
export * from "./asr-stream.js";
export * from "./audio-format.js";
export * from "./telemetry.js";
export * from "./tts-adapter.js";
export * from "./voice-ux.js";
export * from "./dictation.js";
export * from "./voice-intent.js";
export * from "./speech-packs.js";
export * from "./endpointing.js";
export * from "./recorder.js";
export * from "./tts.js";
export * from "./registry.js";
export * from "./providers/whisper.js";
export * from "./providers/openrouter-audio.js";
export * from "./providers/sancho-speech.js";
export * from "./providers/sarvam.js";
export * from "./providers/local.js";
export * from "./providers/tts.js";
