import i18n from "i18next";
import { afterEach, beforeEach, expect, it } from "vitest";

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

it("explains a desktop startup timeout with a retry and where to get diagnostics", () => {
  const t = i18n.t.bind(i18n);
  const [title, message] = runtimeNoticeText(
    "STARTUP_TIMEOUT",
    "The local app server did not start within 15 seconds.",
    { serviceOffline: true, browser: false },
    t,
  );
  expect(title).toBe("The local app server did not start");
  expect(message).toContain("15 seconds");
  expect(message).toContain("Retry");
  expect(message).toContain("Diagnostics");
});

it("turns a closed App Server pipe into a sentence, not a raw OS error", () => {
  const t = i18n.t.bind(i18n);
  const raw =
    "could not write to the App Server: The pipe is being closed (os error 232)";
  const [title, message] = runtimeNoticeText(
    null,
    raw,
    { serviceOffline: true, browser: false },
    t,
  );
  expect(title).toBe("Local service unavailable");
  expect(message).not.toMatch(/os error|pipe is being closed/i);
  expect(message).toContain("Restart");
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
