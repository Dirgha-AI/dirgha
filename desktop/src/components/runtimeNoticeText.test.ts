import i18n from "i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../app/i18n";
import { runtimeNoticeText } from "./runtimeNoticeText";

beforeEach(() => {
  initI18n();
});
afterEach(() => {
  __setLocaleForTests("en");
});

it("words every connection report of the browser runtime in Chinese", () => {
  __setLocaleForTests("zh-CN");
  const t = i18n.t.bind(i18n);
  // Every code src/rpc/browserRuntime.ts raises itself.
  const codes = [
    "AUTH_REQUIRED",
    "CONNECTION_LOST",
    "RESPONSE_TIMEOUT",
    "RESULT_UNKNOWN",
    "NOT_CONNECTED",
    "DISCONNECTED",
    "CLIENT_BUSY",
    "REQUEST_TOO_LARGE",
    "WEB_BUILD_MISMATCH",
  ];
  const texts = codes.flatMap((code) =>
    runtimeNoticeText(code, "service text", { serviceOffline: false, browser: true }, t),
  );
  // Names and units stay as they are: Dirgha, the command (dirgha web), MiB.
  const allowed = new Set(["Dirgha", "dirgha", "web", "MiB"]);
  const english = (text: string) =>
    (text.match(/[A-Za-z]{2,}/g) ?? []).filter((word) => !allowed.has(word));
  expect(texts.filter((text) => english(text).length)).toEqual([]);
});

it("keeps the Desktop service's own message for codes it reuses", () => {
  // The Desktop relay says CONNECTION_LOST for a slow read and RESULT_UNKNOWN
  // for a slow write (app_server/native_client.py); its message is accurate.
  const t = i18n.t.bind(i18n);
  const slow = "The Dirgha service did not answer within 30s; it may be busy. Try again in a moment.";
  for (const code of ["CONNECTION_LOST", "RESULT_UNKNOWN"]) {
    expect(
      runtimeNoticeText(code, slow, { serviceOffline: false, browser: false }, t)[1],
    ).toBe(slow);
  }
});

it("shows friendly copy instead of a raw HTML service body", () => {
  const t = i18n.t.bind(i18n);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const friendly =
    "The local service answered with something unexpected (check it is the Dirgha service). Reconnect or restart Dirgha.";
  try {
    // Whatever answered on the local port sent its error page as the message.
    const html =
      "<!DOCTYPE HTML>\n<html><head><title>404</title></head><body>Error code: 404</body></html>";
    const [title, message] = runtimeNoticeText(
      "HTTP_ERROR",
      html,
      { serviceOffline: true, browser: true },
      t,
    );
    expect(title).toBe("Local service unavailable");
    expect(message).toBe(friendly);
    expect(message).not.toContain("DOCTYPE");
    // The raw body survives only as a diagnostic.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("discarding unexpected"),
      html,
    );

    // An overlong body is substituted the same way, tag or no tag.
    expect(
      runtimeNoticeText(
        "HTTP_ERROR",
        "x".repeat(301),
        { serviceOffline: true, browser: true },
        t,
      )[1],
    ).toBe(friendly);
    expect(warn).toHaveBeenCalledTimes(2);

    // A known code still maps to its own copy, whatever the service sent,
    // and a short plain message for an unmapped code still passes through.
    expect(
      runtimeNoticeText("AUTH_REQUIRED", html, { serviceOffline: false, browser: true }, t),
    ).toEqual([
      "Browser access required",
      "Run dirgha web in your terminal to open a new browser access link. No Dirgha account is needed.",
    ]);
    expect(
      runtimeNoticeText(
        "HTTP_ERROR",
        "Service busy, try again shortly.",
        { serviceOffline: true, browser: true },
        t,
      )[1],
    ).toBe("Service busy, try again shortly.");
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
  }
});
