import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SidecarStatus } from "../../rpc/contracts";
import { StatusBar } from "./StatusBar";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

function runtime(phase: SidecarStatus["phase"]): SidecarStatus {
  return { phase, message: null, launchSource: "test", serverInfo: null };
}

function bar(phase: SidecarStatus["phase"]) {
  return (
    <StatusBar
      runtime={runtime(phase)}
      hostKind="desktop"
      project={null}
      thread={null}
      activeTurns={0}
      queuedTurns={0}
    />
  );
}

it("announces meaningful runtime phase changes in a polite status region", () => {
  const { rerender } = render(bar("starting"));
  // The region exists before the first change so a screen reader sees it.
  expect(screen.getByRole("status").textContent).toBe("");
  rerender(bar("ready"));
  expect(screen.getByRole("status").textContent).toBe("Runtime ready.");
  rerender(bar("crashed"));
  expect(screen.getByRole("status").textContent).toBe(
    "Runtime stopped unexpectedly.",
  );
  rerender(bar("starting"));
  expect(screen.getByRole("status").textContent).toBe("Runtime starting…");
});

it("does not repeat the announcement when only turn counts change", () => {
  const { rerender } = render(bar("starting"));
  rerender(bar("ready"));
  const ready = screen.getByRole("status");
  expect(ready.textContent).toBe("Runtime ready.");
  rerender(
    <StatusBar
      runtime={runtime("ready")}
      hostKind="desktop"
      project={null}
      thread={null}
      activeTurns={2}
      queuedTurns={1}
    />,
  );
  expect(screen.getByRole("status")).toBe(ready);
});
