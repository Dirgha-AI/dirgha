/**
 * Typed voice errors and provider deadlines.
 *
 * Ported from Sancho's apps/api/src/providers/timeout.ts: an HTTP failure
 * keeps only its status (never the response body, which can echo request
 * content), 429 maps to a rate-limit code, and every provider call runs under
 * an AbortController deadline.
 */

export type VoiceErrorCode =
  | "no_recorder"
  | "recording_failed"
  | "no_api_key"
  | "provider_http"
  | "rate_limited"
  | "timeout"
  | "provider_error"
  | "provider_unavailable"
  | "empty_transcript"
  | "low_confidence"
  | "no_speech"
  | "unsupported_provider"
  | "unsupported_model"
  | "missing_model"
  | "missing_binary"
  | "missing_base_url"
  | "pack_not_found"
  | "pack_download_failed"
  | "tts_unavailable"
  | "tts_failed"
  | "audio_file_not_found"
  | "audio_file_too_large"
  | "invalid_audio"
  | "invalid_arguments";

export interface VoiceErrorOptions {
  readonly hint?: string;
  readonly status?: number;
  readonly cause?: unknown;
}

export class VoiceError extends Error {
  readonly code: VoiceErrorCode;
  readonly hint?: string;
  readonly status?: number;

  constructor(code: VoiceErrorCode, message: string, options: VoiceErrorOptions = {}) {
    super(message);
    this.name = "VoiceError";
    this.code = code;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.status !== undefined) this.status = options.status;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

/** An HTTP failure from a provider. Only the status is kept, never the body. */
export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("provider http error");
    this.name = "ProviderHttpError";
    this.status = status;
  }
}

/** Raised when the caller's signal aborts mid/post stream. */
export class ProviderStreamAbortedError extends Error {
  constructor() {
    super("provider stream aborted");
    this.name = "ProviderStreamAbortedError";
  }
}

export const PROVIDER_TIMEOUT_MS = 15_000;
export const ASR_TIMEOUT_MS = 30_000;
/** Local engines (whisper.cpp, parakeet-mlx) load model weights and run on CPU/GPU; give them room. */
export const LOCAL_ASR_TIMEOUT_MS = 120_000;
export const TTS_TIMEOUT_MS = 15_000;

/** Maps any provider failure to one typed VoiceError. */
export function mapProviderError(error: unknown): VoiceError {
  if (error instanceof VoiceError) return error;
  if (error instanceof ProviderStreamAbortedError) {
    return new VoiceError("timeout", "The transcription request was aborted.", { cause: error });
  }
  if (error instanceof ProviderHttpError) {
    if (error.status === 429) {
      return new VoiceError("rate_limited", "The speech provider rate-limited the request (HTTP 429).", {
        status: 429,
        hint: "Wait a moment and retry, or pick another provider with --provider.",
        cause: error,
      });
    }
    return new VoiceError("provider_http", `The speech provider answered HTTP ${error.status}.`, {
      status: error.status,
      hint: error.status === 401 || error.status === 403 ? "Check the API key for this provider." : undefined,
      cause: error,
    });
  }
  const name = (error as { name?: string } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new VoiceError("timeout", "The speech provider did not answer in time.", { cause: error });
  }
  return new VoiceError("provider_error", error instanceof Error ? error.message : String(error), { cause: error });
}

/**
 * Runs a provider call with a deadline. At the deadline the signal is aborted
 * and the call rejects with a typed timeout error.
 */
export async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number = PROVIDER_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new VoiceError("timeout", `The speech provider did not answer within ${Math.round(ms / 1000)}s.`));
    }, ms);
  });

  const call = run(controller.signal).catch((error: unknown) => {
    throw mapProviderError(error);
  });

  try {
    return await Promise.race([call, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** One-line user-facing rendering of a voice failure, including its hint. */
export function describeVoiceError(error: unknown): string {
  if (error instanceof VoiceError) {
    return error.hint ? `${error.message}\n${error.hint}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
