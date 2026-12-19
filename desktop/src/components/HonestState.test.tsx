import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../app/i18n";
import { HonestState, type HonestStateKind } from "./HonestState";

initI18n();

afterEach(cleanup);

const STATES: Array<[HonestStateKind, string, "status" | "alert"]> = [
  ["loading", "Loading…", "status"],
  ["empty", "Nothing here yet", "status"],
  ["error", "Something went wrong", "alert"],
  ["offline", "You're offline", "status"],
  ["unavailable", "Not available", "status"],
];

describe("HonestState", () => {
  it.each(STATES)("%s says what happened in words", (state, words, role) => {
    render(<HonestState state={state} />);
    const region = screen.getByRole(role);
    expect(region.getAttribute("data-state")).toBe(state);
    expect(region.textContent).toContain(words);
    // The icon is decoration; the sentence is the state.
    const icon = region.querySelector("svg");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
  });

  it("marks loading as busy and error as an assertive live region", () => {
    const { unmount } = render(<HonestState state="loading" />);
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").getAttribute("aria-live")).toBe("polite");
    unmount();
    render(<HonestState state="error" />);
    expect(screen.getByRole("alert").getAttribute("aria-live")).toBe("assertive");
  });

  it("renders a detail line and a caller-supplied title", () => {
    render(
      <HonestState
        state="offline"
        title="The control plane is unreachable"
        detail="Check the local App Server, then try again."
      />,
    );
    expect(screen.getByText("The control plane is unreachable")).toBeTruthy();
    expect(screen.getByText("Check the local App Server, then try again.")).toBeTruthy();
  });

  it("offers retry only when the caller can retry", () => {
    const onRetry = vi.fn();
    const { unmount } = render(<HonestState state="error" onRetry={onRetry} />);
    const retry = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();

    render(<HonestState state="offline" />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("never offers retry while a request is still in flight", () => {
    render(<HonestState state="loading" onRetry={() => undefined} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the retry control in the tab order", () => {
    render(<HonestState state="error" onRetry={() => undefined} />);
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry.tagName).toBe("BUTTON");
    expect(retry.getAttribute("type")).toBe("button");
    expect(retry.tabIndex).toBe(0);
    retry.focus();
    expect(document.activeElement).toBe(retry);
  });
});
