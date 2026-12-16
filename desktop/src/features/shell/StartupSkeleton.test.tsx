import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { StartupSkeleton } from "./StartupSkeleton";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

describe("StartupSkeleton", () => {
  it("is a busy status region with an accessible connecting label", () => {
    render(<StartupSkeleton />);

    const region = screen.getByRole("status", {
      name: "Connecting to the local App Server…",
    });
    expect(region.getAttribute("aria-busy")).toBe("true");
    expect(region.hasAttribute("data-startup-skeleton")).toBe(true);
  });

  it("accepts an explicit label and translates the default", () => {
    const { rerender } = render(<StartupSkeleton label="Warming up…" />);
    expect(screen.getByRole("status", { name: "Warming up…" })).toBeTruthy();

    rerender(<StartupSkeleton />);
    __setLocaleForTests("zh-CN");
    rerender(<StartupSkeleton />);
    expect(
      screen.getByRole("status", { name: "正在连接本地应用服务器…" }),
    ).toBeTruthy();
  });

  it("shows no fake data: the only text is the connecting label", () => {
    const { container } = render(<StartupSkeleton />);

    expect(container.textContent).toBe(
      "Connecting to the local App Server…",
    );
    // Decorative bars are hidden from assistive tech and carry no text.
    for (const bar of container.querySelectorAll(".dirgha-startup-bar")) {
      expect(bar.textContent).toBe("");
      expect(bar.closest("[aria-hidden='true']")).not.toBeNull();
    }
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("keeps the real shell's row structure so it can swap in without shift", () => {
    const { container } = render(<StartupSkeleton />);
    const skeleton = container.querySelector("[data-startup-skeleton]");
    expect(skeleton).not.toBeNull();

    // chrome row, thread header, conversation viewport, composer — the same
    // order as the workspace section in App.tsx, each exactly once.
    const rows = Array.from(skeleton!.children).filter(
      (child) => child.tagName === "DIV",
    );
    expect(rows.map((row) => row.className)).toEqual([
      "dirgha-startup-chrome",
      "dirgha-startup-header",
      "dirgha-startup-viewport",
      "dirgha-startup-composer",
    ]);
  });
});
