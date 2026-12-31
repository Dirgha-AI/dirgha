import { StrictMode, useState } from "react";
// Named import, so the bundle carries the version string and not the manifest.
import { version as packageVersion } from "../package.json";
import { createRoot } from "react-dom/client";

import { initI18n } from "./app/i18n";
import { App } from "./App";
import { DesktopTelemetryConsent } from "./features/telemetry/DesktopTelemetryConsent";
import { createTelemetryClient } from "./features/telemetry/telemetryClient";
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

// One client for the shell's lifetime. It reads the consent record, so the
// launch event below is dropped unless the user has opted in for the event
// list shipping now; the prompt asks when there is no current answer.
const telemetry = createTelemetryClient();
const runtime = createClientRuntime("desktop");

function DesktopShell() {
  // The consent question is asked after the first finished Turn, never over
  // the launchpad on a fresh profile.
  const [firstTurnComplete, setFirstTurnComplete] = useState(false);
  return (
    <>
      <App
        runtime={runtime}
        onFirstTurnComplete={() => setFirstTurnComplete(true)}
      />
      <DesktopTelemetryConsent
        client={telemetry}
        firstTurnComplete={firstTurnComplete}
      />
    </>
  );
}

createRoot(root).render(
  <StrictMode>
    <DesktopShell />
  </StrictMode>,
);

recordAppLaunch(telemetry, {
  appVersion: packageVersion,
  userAgent: navigator.userAgent,
  width: window.innerWidth,
  channel: "desktop",
});
void telemetry.flush();
