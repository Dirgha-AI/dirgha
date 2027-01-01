import type { TFunction } from "i18next";

import { serviceErrorText } from "../app/errorText";

/**
 * What the browser's own connection reports, by the codes it raises itself
 * (src/rpc/browserRuntime.ts): a title and a text in the user's language.
 * Only the browser host raises these meanings; the Desktop relay reuses some
 * codes for a slow service, and its message says so.
 */
function browserReport(
  code: string | null | undefined,
  serviceOffline: boolean,
  t: TFunction,
): [title: string, message: string] | null {
  switch (code) {
    case "AUTH_REQUIRED":
      return [
        t("runtime.browserAuthRequired", "Browser access required"),
        t("runtime.browserAuthHelp", "Run dirgha web in your terminal to open a new browser access link. No Dirgha account is needed."),
      ];
    case "CONNECTION_LOST":
      return [
        t("runtime.connectionLost", "Connection to Dirgha lost"),
        serviceOffline
          ? t("runtime.connectionLostOffline", "The service is unavailable. Reconnect when it is ready.")
          : t("runtime.connectionLostHelp", "Connection lost; the service may still be running."),
      ];
    case "RESPONSE_TIMEOUT":
      return [
        t("runtime.responseTimeout", "No response from Dirgha"),
        t("runtime.responseTimeoutHelp", "The response timed out; the task may still be running."),
      ];
    case "RESULT_UNKNOWN":
      return [
        t("runtime.resultUnknown", "The last action may have gone through"),
        t("runtime.resultUnknownHelp", "The connection dropped before Dirgha answered. Check the Session before trying again."),
      ];
    case "NOT_CONNECTED":
    case "DISCONNECTED":
      return [
        t("runtime.notConnected", "Not connected to Dirgha"),
        t("runtime.notConnectedHelp", "The request was not sent. Reconnect and try again."),
      ];
    case "CLIENT_BUSY":
      return [
        t("runtime.clientBusy", "Too many requests at once"),
        t("runtime.clientBusyHelp", "Wait for the pending requests to finish, then try again."),
      ];
    case "REQUEST_TOO_LARGE":
      return [
        t("runtime.requestTooLarge", "Request too large"),
        t("runtime.requestTooLargeHelp", "The request is larger than the service accepts. Send less at once."),
      ];
    case "WEB_BUILD_MISMATCH":
      return [
        t("runtime.buildMismatch", "This page is out of date"),
        t("runtime.buildMismatchHelp", "This page and the service come from different builds. Reload the page or reinstall the complete release."),
      ];
  }
  return null;
}

// App Server pipe and OS errors: the technical detail stays in diagnostics.
const TRANSPORT_FAILURE =
  /pipe is being closed|broken pipe|EPIPE|os error \d+|could not (?:write to|read from) the App Server/i;

/** The title and text of the runtime banner. */
export function runtimeNoticeText(
  code: string | null | undefined,
  serviceMessage: string,
  { serviceOffline, browser }: { serviceOffline: boolean; browser: boolean },
  t: TFunction,
): [title: string, message: string] {
  const report = browser ? browserReport(code, serviceOffline, t) : null;
  if (report) return report;
  if (code === "STARTUP_TIMEOUT") {
    return [
      t("runtime.startupTimeout", "The local app server did not start"),
      t(
        "runtime.startupTimeoutHelp",
        "It did not answer within 15 seconds. Retry; if it keeps happening, open Settings → General → Diagnostics and export a report.",
      ),
    ];
  }
  if (TRANSPORT_FAILURE.test(serviceMessage)) {
    return [
      t("runtime.serviceUnavailable", "Local service unavailable"),
      t(
        "runtime.transportClosed",
        "The local service stopped answering. Restart the service to reconnect.",
      ),
    ];
  }
  return (
    report ?? [
      serviceOffline
        ? t("runtime.serviceUnavailable", "Local service unavailable")
        : t("runtime.requestFailed", "Request failed"),
      serviceErrorText(serviceMessage, t),
    ]
  );
}
