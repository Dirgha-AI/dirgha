import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { ProviderTestResult } from "../../generated/app-server";
import type { ConnectionCatalogController } from "./useConnectionCatalog";
import { ConnectionProbe } from "./ConnectionProbe";

afterEach(cleanup);

test("unsaved probe uses current form and hides a result after edits", async () => {
  let complete!: (value: ProviderTestResult) => void;
  const probe = vi.fn(
    () =>
      new Promise<ProviderTestResult>((resolve) => {
        complete = resolve;
      }),
  );
  const controller = { test: probe } as unknown as ConnectionCatalogController;
  const connection = {
    id: "local",
    protocol: "openai_responses" as const,
    apiBase: "http://localhost:1234/v1",
  };
  const { rerender } = render(
    <ConnectionProbe connection={connection} controller={controller} />,
  );
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "model" } });
  fireEvent.click(
    screen.getByRole("button", { name: "Verify Agent compatibility" }),
  );
  await act(async () => { await Promise.resolve(); });
  expect(probe).toHaveBeenCalledWith("local", "model", {
    connection,
    mode: "agent",
  });
  rerender(
    <ConnectionProbe
      connection={{ ...connection, apiBase: "http://localhost:4321/v1" }}
      controller={controller}
    />,
  );
  await act(async () =>
    complete({
      connectionId: "local",
      status: "ready",
      ok: true,
      latencyMs: 1,
      modelCount: 1,
      error: null,
      stages: [
        {
          id: "credential",
          status: "passed",
          detail: "Credential",
          latencyMs: 0,
          modelCount: null,
          modelId: null,
        },
        {
          id: "catalog",
          status: "passed",
          detail: "Catalog",
          latencyMs: 0,
          modelCount: 1,
          modelId: null,
        },
        {
          id: "model",
          status: "passed",
          detail: "Model",
          latencyMs: 1,
          modelCount: null,
          modelId: "model",
        },
      ],
    }),
  );
  expect(screen.queryByText("Model request verified")).toBeNull();
  expect(
    screen.getByText(
      "Settings changed. Verify again to check this configuration.",
    ),
  ).toBeTruthy();
});

test("pending verification keeps focus, blocks duplicates, and remains retryable after failure", async () => {
  let rejectProbe!: (error: Error) => void;
  const requested = new Promise<ProviderTestResult>((_resolve, reject) => {
    rejectProbe = reject;
  });
  const probe = vi.fn(() => requested);
  const controller = { test: probe } as unknown as ConnectionCatalogController;
  const connection = {
    id: "local",
    protocol: "openai_responses" as const,
    apiBase: "http://localhost:1234/v1",
  };
  render(<ConnectionProbe connection={connection} controller={controller} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "model" } });
  const quick = screen.getByRole("button", { name: "Quick test" });
  quick.focus();
  fireEvent.click(quick, { detail: 0 });
  await act(async () => { await Promise.resolve(); });
  expect(quick.getAttribute("aria-disabled")).toBe("true");
  expect(quick.getAttribute("aria-busy")).toBe("true");
  expect(quick).toHaveProperty("disabled", false);
  expect(document.activeElement).toBe(quick);
  fireEvent.click(quick, { detail: 0 });
  const otherAction = screen.getAllByRole("button", { name: "Verifying…" })[1];
  fireEvent.click(otherAction, { detail: 0 });
  expect(probe).toHaveBeenCalledTimes(1);
  rejectProbe(new Error("fixture verification refused"));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "fixture verification refused",
  );
  await waitForButtonReady(quick);
  expect(document.activeElement).toBe(quick);
  expect(quick.getAttribute("aria-disabled")).toBeNull();
});

async function waitForButtonReady(button: HTMLElement): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(button.getAttribute("aria-busy")).toBeNull();
}
