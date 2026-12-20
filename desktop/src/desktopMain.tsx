import { StrictMode } from "react";
// Named import, so the bundle carries the version string and not the manifest.
import { version as packageVersion } from "../package.json";
import { createRoot } from "react-dom/client";

import { initI18n } from "./app/i18n";
import { App } from "./App";
import { TelemetryConsentPrompt } from "./features/telemetry/TelemetryConsentPrompt";
import { createTelemetryClient } from "./features/telemetry/telemetryClient";
import { createRuntimeTelemetryConsentClient } from "./features/telemetry/telemetryConsentRpc";
import { recordAppLaunch } from "./features/telemetry/telemetryLaunch";
import { createClientRuntime } from "./rpc/adapter";
import { configureNativeDialogs } from "./rpc/tauriRuntime";
import "./styles/fonts.css";
import "./styles/tokens.css";

initI18n();
configureNativeDialogs();

const root = document.getElementById("root");

if (!root) {
  throw new Error("Dirgha desktop root element was not found");
}

const runtime = createClientRuntime("desktop");
// One client for the shell's lifetime, backed by `telemetry/consent/get|set`.
// It reads the consent record, so the launch event below is dropped unless
// the user has opted in for the event list shipping now; the prompt asks when
// there is no current answer.
const telemetry = createTelemetryClient({
  consent: createRuntimeTelemetryConsentClient(runtime),
});

createRoot(root).render(
  <StrictMode>
    <App runtime={runtime} telemetryClient={telemetry} />
    <TelemetryConsentPrompt client={telemetry} />
  </StrictMode>,
);

recordAppLaunch(telemetry, {
  appVersion: packageVersion,
  userAgent: navigator.userAgent,
  width: window.innerWidth,
  channel: "desktop",
});
void telemetry.flush();
