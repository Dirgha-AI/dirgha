import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import { initI18n } from "../../app/i18n";
import { __resetDialogsForTests } from "../../components/dialogStack";
import { RenameThreadDialog } from "./RenameThreadDialog";

initI18n();

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
});

describe("RenameThreadDialog", () => {
  it("prefills the title and submits the trimmed value", () => {
    const onSubmit = vi.fn();
    render(
      <RenameThreadDialog
        currentTitle="Recovered task"
        onCancel={vi.fn()}
        onSubmit={onSubmit}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Session title" });
    expect((input as HTMLInputElement).value).toBe("Recovered task");
    fireEvent.change(input, { target: { value: "  New name  " } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(onSubmit).toHaveBeenCalledWith("New name");
  });

  it("disables submit for an empty title and cancels on Escape", () => {
    const onCancel = vi.fn();
    render(
      <RenameThreadDialog
        currentTitle="Recovered task"
        onCancel={onCancel}
        onSubmit={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Session title" }), {
      target: { value: "   " },
    });
    expect(
      (screen.getByRole("button", { name: "Rename" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
