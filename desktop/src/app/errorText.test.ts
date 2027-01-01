import { beforeEach, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "./i18n";
import {
  connectionErrorText,
  connectionLabel,
  gitErrorText,
  serviceErrorText,
} from "./errorText";

const i18n = initI18n();
const t = i18n.t.bind(i18n);

beforeEach(async () => {
  await __setLocaleForTests("en");
});

describe("connectionErrorText", () => {
  it("maps the server's no-model error to a sentence with a next step", () => {
    expect(
      connectionErrorText(
        "ConfigError: No model configured for phase 'implementation'",
        {},
        t,
      ),
    ).toBe("No model is connected — connect one, then try again.");
  });

  it("tells the user to start Ollama when a local endpoint refuses the connection", () => {
    const text = connectionErrorText(
      "ConnectError: [Errno 111] Connection refused",
      { label: "Ollama", apiBase: "http://localhost:11434/v1", local: true },
      t,
    );
    expect(text).toContain("Ollama isn't running at http://localhost:11434");
    expect(text).toContain("ollama serve");
  });

  it("uses a generic local message for non-Ollama local runtimes", () => {
    const text = connectionErrorText(
      "ConnectError: [Errno 111] Connection refused",
      { label: "vLLM", apiBase: "http://127.0.0.1:8000/v1", local: true },
      t,
    );
    expect(text).toBe(
      "vLLM isn't running at http://127.0.0.1:8000 — start it, then refresh.",
    );
    expect(text).not.toContain("ollama serve");
  });

  it("maps the provider verification ConnectError to a next step", () => {
    expect(
      connectionErrorText(
        "ConnectError: model verification could not be completed",
        { label: "OpenAI", apiBase: "https://api.openai.com/v1" },
        t,
      ),
    ).toBe("Could not reach the provider — check the endpoint and key.");
  });

  it("maps browser fetch failures to the unreachable sentence", () => {
    expect(
      connectionErrorText("Failed to fetch", { label: "OpenAI" }, t),
    ).toBe("Could not reach the provider — check the endpoint and key.");
    expect(
      connectionErrorText(
        "TypeError: NetworkError when attempting to fetch resource.",
        { label: "OpenAI" },
        t,
      ),
    ).toBe("Could not reach the provider — check the endpoint and key.");
    expect(
      connectionErrorText("Load failed", { label: "OpenAI" }, t),
    ).toBe("Could not reach the provider — check the endpoint and key.");
    expect(
      connectionErrorText(
        "Failed to fetch",
        { label: "Ollama", apiBase: "http://localhost:11434/v1", local: true },
        t,
      ),
    ).toContain("Ollama isn't running at http://localhost:11434");
  });

  it("maps HTTP statuses to specific sentences", () => {
    expect(
      connectionErrorText("HTTP 401 from model catalog", { label: "OpenAI" }, t),
    ).toContain("rejected the API key (HTTP 401)");
    expect(
      connectionErrorText("HTTP 404 from model catalog", { label: "Custom" }, t),
    ).toContain("no model catalog at this address (HTTP 404)");
    expect(
      connectionErrorText("HTTP 429 from model catalog", { label: "OpenAI" }, t),
    ).toContain("rate-limiting requests (HTTP 429)");
    expect(
      connectionErrorText("HTTP 503 from model catalog", { label: "OpenAI" }, t),
    ).toContain("server error (HTTP 503)");
  });

  it("names the connection in the first-Turn missing-credential error", () => {
    expect(
      connectionErrorText(
        "LLM connection 'openai' is disabled or has no credential",
        {},
        t,
      ),
    ).toBe(
      "OpenAI isn't connected yet — add an API key or choose a local model.",
    );
  });

  it("maps timeouts and passes unknown errors through unchanged", () => {
    expect(
      connectionErrorText("TimeoutException: request timed out", {}, t),
    ).toContain("did not respond in time");
    expect(connectionErrorText("something unusual happened", {}, t)).toBe(
      "something unusual happened",
    );
    expect(connectionErrorText("", {}, t)).toBe("");
  });

  it("labels known provider ids", () => {
    expect(connectionLabel("openai")).toBe("OpenAI");
    expect(connectionLabel("custom-endpoint")).toBe("custom-endpoint");
  });
});

describe("gitErrorText", () => {
  it("turns raw git stderr into a sentence with a next step", () => {
    const text = gitErrorText(
      "fatal: not a git repository (or any parent up to mount point /) Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
      t,
    );
    expect(text).toBe(
      "This folder isn't a Git repository yet. Run `git init` in it, then Refresh.",
    );
  });

  it("keeps other git errors as they are", () => {
    expect(gitErrorText("fatal: bad revision 'HEAD'", t)).toBe(
      "fatal: bad revision 'HEAD'",
    );
  });
});

describe("serviceErrorText", () => {
  it("rewrites a closed-pipe app-server error into a sentence with a next step", () => {
    const text = serviceErrorText(
      "could not write to the App Server: The pipe is being closed. (os error 232)",
      t,
    );
    expect(text).not.toContain("os error");
    expect(text).toContain("Restart the service");
    expect(text).toContain("Diagnostics");
  });

  it("keeps an unrecognised message as it is", () => {
    expect(serviceErrorText("permission denied", t)).toBe("permission denied");
    expect(serviceErrorText("", t)).toBe("");
  });
});
