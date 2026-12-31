import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { initI18n } from "../../app/i18n";
import { DesktopTelemetryConsent } from "./DesktopTelemetryConsent";
import { createTelemetryClient } from "./telemetryClient";
import type { ConsentStorage } from "./telemetryConsent";

beforeAll(() => {
  initI18n();
});
afterEach(cleanup);

function memoryStorage(): ConsentStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

describe("DesktopTelemetryConsent", () => {
  it("does not ask on a fresh profile until the first Turn finishes", () => {
    const client = createTelemetryClient({
      storage: memoryStorage(),
      transport: async () => false,
    });
    const { rerender } = render(
      <DesktopTelemetryConsent client={client} firstTurnComplete={false} />,
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.consent().status).toBe("needs-consent");

    rerender(<DesktopTelemetryConsent client={client} firstTurnComplete />);
    expect(
      screen.getByRole("alertdialog", { name: "Share anonymous usage data?" }),
    ).toBeTruthy();
  });
});
