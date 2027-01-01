import { TelemetryConsentPrompt } from "./TelemetryConsentPrompt";
import type { TelemetryClient } from "./telemetryClient";

export interface DesktopTelemetryConsentProps {
  client?: TelemetryClient;
  /** True once the first Turn has finished; until then nothing is asked. */
  firstTurnComplete: boolean;
}

/**
 * The desktop shell asks for telemetry consent after the first finished Turn,
 * never over the launchpad on a fresh profile (audit row 114). Before that the
 * answer stays open and telemetry stays off; Settings → Usage data records
 * the same choice at any time.
 */
export function DesktopTelemetryConsent({
  client,
  firstTurnComplete,
}: DesktopTelemetryConsentProps) {
  if (!firstTurnComplete) return null;
  return <TelemetryConsentPrompt client={client} />;
}
