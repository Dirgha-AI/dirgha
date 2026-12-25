/**
 * Licensed under the Apache License, Version 2.0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { OperationError } from "./OperationError";

initI18n();
beforeEach(async () => { await __setLocaleForTests("en"); });
afterEach(async () => {
  cleanup();
  await __setLocaleForTests("en");
});

describe("operation error presentation", () => {
  it("does not infer a retry from an unrelated busy operation", () => {
    const view = (failed: boolean, busy: boolean) => (
      <>
        <button type="button">Origin</button>
        <button type="button">Reload</button>
        {failed ? <OperationError error="host offline" retrying={busy} /> : null}
      </>
    );
    const { rerender } = render(view(true, false));
    const reload = screen.getByRole("button", { name: "Reload" });
    reload.focus();
    rerender(view(true, true));
    rerender(view(false, false));
    expect(document.activeElement).toBe(reload);
  });

  it("does not steal focus from a live control after a retry", () => {
    const retry = vi.fn();
    const view = (failed: boolean, retrying: boolean) => (
      <>
        <button type="button">Origin</button>
        <button type="button">Reload</button>
        {failed ? <OperationError error="host offline" onRetry={retry} retrying={retrying} /> : null}
      </>
    );
    const { rerender } = render(view(false, false));
    screen.getByRole("button", { name: "Origin" }).focus();
    rerender(view(true, false));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
    rerender(view(true, true));
    const reload = screen.getByRole("button", { name: "Reload" });
    reload.focus();
    rerender(view(false, false));
    expect(document.activeElement).toBe(reload);
  });

  it("separates recovery from technical detail and prevents duplicate retries", () => {
    render(<OperationError error="upstream unavailable" onRetry={vi.fn()} retrying />);
    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("aria-busy")).toBe("true");
    const pending = screen.getByRole("button", { name: "Retrying…" });
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    const details = alert.querySelector("details");
    expect(details).toBeTruthy();
    expect(details).not.toHaveProperty("open", true);
    expect(screen.getByText("upstream unavailable")).toBeTruthy();
  });

  it("keeps the alert and focus through retry, then restores the initiating control", () => {
    const retry = vi.fn();
    const view = (failed: boolean, retrying: boolean) => (
      <>
        <button type="button">Origin</button>
        {failed ? <OperationError error="host offline" onRetry={retry} retrying={retrying} /> : null}
      </>
    );
    const { rerender } = render(view(false, false));
    const origin = screen.getByRole("button", { name: "Origin" });
    origin.focus();

    rerender(view(true, false));
    const alert = screen.getByRole("alert");
    expect(document.activeElement).toBe(alert);
    const retryButton = screen.getByRole("button", { name: "Try again" });
    retryButton.focus();
    fireEvent.click(retryButton);
    rerender(view(true, true));

    expect(screen.getByRole("alert")).toBe(alert);
    expect(alert.getAttribute("aria-busy")).toBe("true");
    const pending = screen.getByRole("button", { name: "Retrying…" });
    expect(pending).toBe(retryButton);
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(pending);
    expect(retry).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(pending);

    rerender(view(false, false));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(origin);
  });

  it("allows a subsequent retry after a failed retry keeps the alert mounted", async () => {
    let attempt = 0;
    const retry = vi.fn(() => {
      attempt += 1;
      const current = attempt;
      return Promise.resolve().then(() => {
        if (current < 3) throw new Error(`attempt ${current} failed`);
      });
    });
    const view = (message: string | null) => (
      <>
        <button type="button">Origin</button>
        {message === null ? null : <OperationError error={message} onRetry={retry} />}
      </>
    );
    const { rerender } = render(view(null));
    screen.getByRole("button", { name: "Origin" }).focus();
    rerender(view("attempt 0 failed"));
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledOnce();
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledOnce();
    expect(button.getAttribute("aria-disabled")).toBe("true");
    rerender(view("attempt 1 failed"));
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(button);
    rerender(view("attempt 2 failed"));
    expect(retry).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(button);
    rerender(view(null));
    expect(retry).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Origin" }));
  });

  it("blocks a second attempt until the current retry settles", async () => {
    let release!: () => void;
    const retry = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    render(<OperationError error="host offline" onRetry={retry} />);
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledOnce();
    expect(button.textContent).toBe("Retrying…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledOnce();
    release();
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    expect(button.textContent).toBe("Try again");
  });

  it("uses explicit permission guidance without offering a bypass retry", async () => {
    render(<OperationError error="403" permissionDenied onRetry={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Permission required" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("alert").dataset.kind).toBe("permission");
    expect(screen.getByText(/workspace administrator/)).toBeTruthy();
  });

  it("does not infer permission from arbitrary message text", () => {
    render(<OperationError error="connection refused" />);
    expect(screen.getByRole("alert").dataset.kind).toBe("error");
  });

  it("renders the new recovery guidance in zh-CN", async () => {
    await __setLocaleForTests("zh-CN");
    render(<OperationError error="连接已关闭" />);
    expect(screen.getByRole("heading", { name: "无法完成此操作" })).toBeTruthy();
    expect(screen.getByRole("alert").dataset.kind).toBe("error");
  });
});
