import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../../app/i18n";
import { LspResultsPanel } from "../LspResultsPanel";
import { LspSymbolPicker } from "../LspSymbolPicker";
import type { LspSymbol } from "../protocol";

initI18n();

afterEach(() => {
  cleanup();
});

const range = {
  start: { line: 2, character: 4 },
  end: { line: 2, character: 9 },
};

function symbol(name: string, overrides: Partial<LspSymbol> = {}): LspSymbol {
  return {
    name,
    kind: 12,
    uri: "file:///ws/src/main.ts",
    range,
    selectionRange: range,
    depth: 0,
    ...overrides,
  };
}

function renderAtWidth(
  ui: ReactElement,
  width: number,
): ReturnType<typeof render> {
  const result = render(<div style={{ width: `${width}px` }}>{ui}</div>);
  return result;
}

describe("LspResultsPanel", () => {
  const items = [
    { path: "src/a.ts", range, label: "src/a.ts:3:5" },
    { path: "src/b.ts", range, label: "src/b.ts:3:5" },
    { path: "src/c.ts", range, label: "src/c.ts:3:5" },
  ];

  it("lists locations with full paths and keyboard navigation", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <LspResultsPanel
        title="References"
        items={items}
        loading={false}
        error={null}
        emptyMessage="No references found."
        onSelect={onSelect}
        onClose={onClose}
      />,
    );
    const listbox = screen.getByRole("listbox", { name: "References" });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(screen.getAllByText(/src\/b\.ts:3:5/)).toHaveLength(2);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(listbox.getAttribute("aria-activedescendant")).toContain("option-0");

    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(listbox, { key: "ArrowUp" });
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(listbox, { key: "End" });
    expect(options[2]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(listbox, { key: "Home" });
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(listbox, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(items[0]);
    fireEvent.keyDown(listbox, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("selects on click and shows honest loading/empty/error states", () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <LspResultsPanel
        title="References"
        items={[]}
        loading
        error={null}
        emptyMessage="No references found."
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe("Searching…");

    rerender(
      <div style={{ width: "900px" }}>
        <LspResultsPanel
          title="References"
          items={[]}
          loading={false}
          error={null}
          emptyMessage="No references found."
          onSelect={onSelect}
          onClose={vi.fn()}
        />
      </div>,
    );
    expect(screen.getByText("No references found.")).toBeTruthy();

    rerender(
      <div style={{ width: "900px" }}>
        <LspResultsPanel
          title="References"
          items={items}
          loading={false}
          error="server exploded"
          emptyMessage="No references found."
          onSelect={onSelect}
          onClose={vi.fn()}
        />
      </div>,
    );
    expect(screen.getByRole("alert").textContent).toBe("server exploded");

    rerender(
      <div style={{ width: "900px" }}>
        <LspResultsPanel
          title="References"
          items={items}
          loading={false}
          error={null}
          emptyMessage="No references found."
          onSelect={onSelect}
          onClose={vi.fn()}
        />
      </div>,
    );
    fireEvent.click(screen.getByRole("option", { name: /src\/b\.ts:3:5/ }));
    expect(onSelect).toHaveBeenCalledWith(items[1]);
  });

  it("renders the same controls at three viewport widths", () => {
    for (const width of [390, 900, 1440]) {
      cleanup();
      renderAtWidth(
        <LspResultsPanel
          title="References"
          items={items}
          loading={false}
          error={null}
          emptyMessage="No references found."
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />,
        width,
      );
      expect(screen.getByRole("listbox", { name: "References" })).toBeTruthy();
      expect(screen.getAllByRole("option")).toHaveLength(3);
      expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    }
  });
});

describe("LspSymbolPicker", () => {
  it("loads document symbols, filters locally and selects by keyboard", async () => {
    const onSelect = vi.fn();
    const documentSymbols = vi.fn(async () => [
      symbol("parseConfig"),
      symbol("writeConfig"),
      symbol("Unused"),
    ]);
    render(
      <LspSymbolPicker
        documentSymbols={documentSymbols}
        workspaceSymbols={vi.fn(async () => [])}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.getAllByRole("option")).toHaveLength(3),
    );
    expect(screen.getByText("parseConfig")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Filter symbols"), {
      target: { value: "config" },
    });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);

    fireEvent.keyDown(screen.getByLabelText("Filter symbols"), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(screen.getByLabelText("Filter symbols"), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ name: "writeConfig" }),
    );
  });

  it("queries workspace symbols when the source tab switches", async () => {
    const workspaceSymbols = vi.fn(async () => [
      symbol("remoteHelper", {
        uri: "file:///ws/src/lib.ts",
      }),
    ]);
    const onSelect = vi.fn();
    render(
      <LspSymbolPicker
        documentSymbols={vi.fn(async () => [symbol("parseConfig")])}
        workspaceSymbols={workspaceSymbols}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(workspaceSymbols).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));
    await waitFor(() => expect(workspaceSymbols).toHaveBeenCalledWith(""));
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(1);
    expect(screen.getByText("remoteHelper")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Filter symbols"), {
      target: { value: "rem" },
    });
    await waitFor(() =>
      expect(workspaceSymbols).toHaveBeenLastCalledWith("rem"),
    );
    fireEvent.click(screen.getByRole("option", { name: /remoteHelper/ }));
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ name: "remoteHelper" }),
    );
  });

  it("shows honest empty and error states for both sources", async () => {
    const { rerender } = render(
      <div style={{ width: "900px" }}>
        <LspSymbolPicker
          documentSymbols={vi.fn(async () => [])}
          workspaceSymbols={vi.fn(async () => [])}
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />
      </div>,
    );
    await waitFor(() =>
      expect(screen.getByText("No document symbols found.")).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));
    await waitFor(() =>
      expect(screen.getByText("No workspace symbols found.")).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText("Filter symbols"), {
      target: { value: "zzz" },
    });
    await waitFor(() =>
      expect(
        screen.getByText('No workspace symbols found for “zzz”.'),
      ).toBeTruthy(),
    );

    rerender(
      <div style={{ width: "900px" }}>
        <LspSymbolPicker
          key="error"
          documentSymbols={vi.fn(async () => {
            throw new Error("symbols offline");
          })}
          workspaceSymbols={vi.fn(async () => [])}
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />
      </div>,
    );
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("symbols offline"),
    );
  });

  it("closes on Escape and renders at three viewport widths", async () => {
    for (const width of [390, 900, 1440]) {
      cleanup();
      const onClose = vi.fn();
      renderAtWidth(
        <LspSymbolPicker
          documentSymbols={vi.fn(async () => [symbol("alpha")])}
          workspaceSymbols={vi.fn(async () => [symbol("beta")])}
          onSelect={vi.fn()}
          onClose={onClose}
        />,
        width,
      );
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(1),
      );
      expect(screen.getByRole("tab", { name: "Document" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Workspace" })).toBeTruthy();
      expect(screen.getByLabelText("Filter symbols")).toBeTruthy();
      fireEvent.keyDown(screen.getByLabelText("Filter symbols"), {
        key: "Escape",
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    }
  });
});
