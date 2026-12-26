/** Licensed under the Apache License, Version 2.0. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState, type FormEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BusyButton } from "./BusyButton";

afterEach(cleanup);

describe("BusyButton", () => {
  it("forwards the real button ref and preserves native form submission", () => {
    const ref = createRef<HTMLButtonElement>();
    const onSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <BusyButton ref={ref} type="submit">Install</BusyButton>
      </form>,
    );
    expect(ref.current).toBe(screen.getByRole("button", { name: "Install" }));
    fireEvent.click(ref.current!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("retains focus and blocks repeated activation until the actual operation settles", async () => {
    let finish!: () => void;
    const operation = new Promise<void>((resolve) => { finish = resolve; });
    const onAsync = vi.fn(() => operation);
    render(
      <BusyButton busyLabel="Verifying…" onAsync={onAsync}>Verify</BusyButton>,
    );
    const button = screen.getByRole("button", { name: "Verify" });
    button.focus();

    // detail=0 is a keyboard-originated click; real Enter is probed in Chromium.
    fireEvent.click(button, { detail: 0 });
    const pending = screen.getByRole("button", { name: "Verifying…" });
    expect(document.activeElement).toBe(pending);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(pending.getAttribute("aria-busy")).toBe("true");
    expect(pending.hasAttribute("disabled")).toBe(false);

    fireEvent.click(pending, { detail: 0 });
    fireEvent.click(pending);
    await act(async () => { await Promise.resolve(); });
    expect(onAsync).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(pending);

    finish();
    await act(async () => { await operation; });
    expect(screen.getByRole("button", { name: "Verify" }).getAttribute("aria-busy")).toBeNull();
  });

  it("coordinates external pending state with the owner's operation", async () => {
    let finish!: () => void;
    const onAsync = vi.fn();
    function Harness() {
      const [busy, setBusy] = useState(false);
      return (
        <BusyButton
          busy={busy}
          busyLabel="Refreshing…"
          onAsync={async () => {
            setBusy(true);
            onAsync();
            await new Promise<void>((resolve) => { finish = resolve; });
            setBusy(false);
          }}
        >
          Refresh
        </BusyButton>
      );
    }
    render(<Harness />);
    const button = screen.getByRole("button", { name: "Refresh" });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "Refreshing…" }).getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(button);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(button);
    expect(onAsync).toHaveBeenCalledTimes(1);
    finish();
    await act(async () => { await Promise.resolve(); });
    expect(button.getAttribute("aria-busy")).toBeNull();
  });

  it("keeps genuinely unavailable operations natively disabled and does not start them", () => {
    const onAsync = vi.fn();
    render(
      <BusyButton disabled onAsync={onAsync}>Unavailable</BusyButton>,
    );
    const unavailable = screen.getByRole("button", { name: "Unavailable" });
    fireEvent.click(unavailable);
    expect(onAsync).not.toHaveBeenCalled();
    expect(unavailable.hasAttribute("disabled")).toBe(true);
    expect(unavailable.getAttribute("aria-busy")).toBeNull();
  });

  it("unlocks after a refusal so the same recovery action can be retried", async () => {
    const onAsync = vi.fn().mockRejectedValueOnce(new Error("fixture refusal")).mockResolvedValue(undefined);
    render(<BusyButton onAsync={onAsync}>Try again</BusyButton>);
    const button = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(button);
    await act(async () => { await Promise.resolve(); });
    expect(onAsync).toHaveBeenCalledTimes(1);
    fireEvent.click(button);
    await act(async () => { await Promise.resolve(); });
    expect(onAsync).toHaveBeenCalledTimes(2);
  });
});
