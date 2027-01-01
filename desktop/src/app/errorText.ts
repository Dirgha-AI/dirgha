/**
 * Raw sidecar errors → sentences with a next step.
 *
 * The app-server reports provider failures as `ConnectError: [Errno 111]
 * Connection refused`, `HTTP 401 from model catalog`, or
 * `LLM connection 'openai' is disabled or has no credential`, and git
 * failures as raw `fatal: not a git repository …` stderr. Those strings are
 * useful in diagnostics but not to someone trying to connect a model. Every
 * user-facing error surface maps through this module; an unrecognised error
 * passes through unchanged so nothing is hidden.
 */

import type { TFunction } from "i18next";

export interface ConnectionErrorContext {
  /** Human label of the connection (e.g. "OpenAI", "Ollama"). */
  label?: string | null;
  /** Base URL the connection points at, when known. */
  apiBase?: string | null;
  /** True for local runtimes (Ollama, vLLM) that need no API key. */
  local?: boolean;
}

const KNOWN_LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  google: "Google",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  groq: "Groq",
  mistral: "Mistral",
  xai: "xAI",
};

/** A connection id as a person reads it ("openai" → "OpenAI"). */
export function connectionLabel(id: string): string {
  return KNOWN_LABELS[id.toLowerCase()] ?? id;
}

function endpointBase(context: ConnectionErrorContext): string {
  const base = context.apiBase?.trim();
  if (!base) return "http://127.0.0.1:11434";
  return base.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
}

function isOllama(context: ConnectionErrorContext): boolean {
  const label = (context.label ?? "").toLowerCase();
  const base = (context.apiBase ?? "").toLowerCase();
  return label.includes("ollama") || base.includes("11434");
}

function isLocalRuntime(context: ConnectionErrorContext): boolean {
  if (context.local) return true;
  const base = (context.apiBase ?? "").toLowerCase();
  return (
    isOllama(context) ||
    base.includes("localhost") ||
    base.includes("127.0.0.1")
  );
}

/**
 * Turn a raw provider/connection error string into a sentence with a next
 * step. Unknown errors pass through unchanged so diagnostics are never lost.
 */
export function connectionErrorText(
  raw: string | null | undefined,
  context: ConnectionErrorContext,
  t: TFunction,
): string {
  const message = (raw ?? "").trim();
  if (!message) return "";
  const label =
    context.label?.trim() || t("error.connection.provider", "The provider");

  if (/No model configured for phase/i.test(message)) {
    return t(
      "error.connection.noModel",
      "No model is connected — connect one, then try again.",
    );
  }

  const missing =
    /LLM connection ['"]([^'"]+)['"] is disabled or has no credential/i.exec(
      message,
    );
  if (missing) {
    const name = connectionLabel(missing[1] ?? label);
    return t(
      "error.connection.notConnected",
      "{{label}} isn't connected yet — add an API key or choose a local model.",
      { label: name },
    );
  }

  const http = /\bHTTP (\d{3})\b/.exec(message);
  if (http) {
    const status = Number(http[1]);
    if (status === 401 || status === 403) {
      return t(
        "error.connection.auth",
        "The provider rejected the API key (HTTP {{status}}) — check the key in Settings → Agent config.",
        { status },
      );
    }
    if (status === 404) {
      return t(
        "error.connection.notFound",
        "The provider has no model catalog at this address (HTTP 404) — check the endpoint URL.",
      );
    }
    if (status === 429) {
      return t(
        "error.connection.rateLimit",
        "The provider is rate-limiting requests (HTTP 429) — try again shortly.",
      );
    }
    if (status >= 500) {
      return t(
        "error.connection.server",
        "The provider returned a server error (HTTP {{status}}) — try again shortly.",
        { status },
      );
    }
  }

  if (
    /ConnectError|Connection refused|Errno 111|actively refused|Failed to connect|ECONNREFUSED|Failed to fetch|NetworkError|Load failed|Network request failed|fetch failed/i.test(
      message,
    )
  ) {
    if (isOllama(context)) {
      return t(
        "error.connection.ollamaDown",
        "{{label}} isn't running at {{base}} — start it with `ollama serve`, then refresh.",
        {
          label: label === t("error.connection.provider", "The provider") ? "Ollama" : label,
          base: endpointBase(context),
        },
      );
    }
    if (isLocalRuntime(context)) {
      return t(
        "error.connection.localDown",
        "{{label}} isn't running at {{base}} — start it, then refresh.",
        { label, base: endpointBase(context) },
      );
    }
    return t(
      "error.connection.unreachable",
      "Could not reach the provider — check the endpoint and key.",
    );
  }

  if (/TimeoutException|timed out|timeout/i.test(message)) {
    return t(
      "error.connection.timeout",
      "The provider did not respond in time — check the endpoint and network.",
    );
  }

  return serviceErrorText(message, t);
}

/**
 * Raw app-server bridge errors (a closed pipe, a missing state path) → a
 * sentence with a next step. Anything else passes through unchanged.
 */
export function serviceErrorText(
  raw: string | null | undefined,
  t: TFunction,
): string {
  const message = (raw ?? "").trim();
  if (!message) return "";
  if (/os error 232|pipe is being closed|broken pipe|\bEPIPE\b/i.test(message)) {
    return t(
      "error.service.stopped",
      "The local App Server stopped answering. Restart the service; if it keeps happening, open Settings → General → Diagnostics.",
    );
  }
  return message;
}

/** Raw git stderr → a sentence with a next step. */
export function gitErrorText(
  raw: string | null | undefined,
  t: TFunction,
): string {
  const message = (raw ?? "").trim();
  if (!message) return "";
  if (/not a git repository/i.test(message)) {
    return t(
      "error.git.notRepository",
      "This folder isn't a Git repository yet. Run `git init` in it, then Refresh.",
    );
  }
  return message;
}
