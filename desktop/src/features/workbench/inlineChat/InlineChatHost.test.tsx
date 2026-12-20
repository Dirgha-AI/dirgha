import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useMemo, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __resetDialogsForTests } from "../../../components/dialogStack";
import { __resetEscapeLayersForTests } from "../../../app/escapeLayer";
import { initI18n } from "../../../app/i18n";
import type {
  InlineEditAdapter,
  InlineEditRequest,
  InlineEditStream,
} from "./inlineEdit";
import { InlineChatHost, type InlineChatSurface } from "./InlineChatHost";
import { DEFAULT_INLINE_CHAT_KEYBINDING } from "./keybinding";
import { replaceRange } from "./lineDiff";

initI18n();

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
});

interface PendingCall {
  request: InlineEditRequest;
  stream: InlineEditStream;
  resolve(text: string): void;
  reject(error: Error): void;
}

function controlledAdapter() {
  const calls: PendingCall[] = [];
  const adapter: InlineEditAdapter = (request, stream) =>
    new Promise<string>((resolve, reject) => {
      calls.push({ request, stream, resolve, reject });
    });
  return { adapter, calls };
}

const instantAdapter: InlineEditAdapter = async (_request, { onChunk }) => {
  onChunk("const total");
  onChunk(" = 1;");
  return "const total = 1;";
};

const INITIAL = "const a = 1;\nconst b = 2;";
const PROPOSAL = "const total = 1;";

function EditorHarness({
  adapter,
  width = 768,
  anchor = null,
}: {
  adapter: InlineEditAdapter | null;
  width?: number;
  anchor?: { top: number; left: number } | null;
}) {
  const [value, setValue] = useState(INITIAL);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const surface = useMemo<InlineChatSurface>(
    () => ({
      readDocument: () => value,
      readSelection: () => {
        const editor = editorRef.current;
        if (!editor || editor.selectionStart === editor.selectionEnd) return null;
        return { start: editor.selectionStart, end: editor.selectionEnd };
      },
      readCursor: () => editorRef.current?.selectionStart ?? 0,
      readAnchor: () => anchor,
      applyEdit: ({ range, text }) =>
        setValue((current) => replaceRange(current, range.start, range.end, text)),
      focus: () => editorRef.current?.focus(),
    }),
    [anchor, value],
  );
  return (
    <InlineChatHost
      surface={surface}
      adapter={adapter}
      filePath="src/math.ts"
      language="typescript"
      keybinding={DEFAULT_INLINE_CHAT_KEYBINDING}
      availableWidth={width}
    >
      <textarea
        ref={editorRef}
        aria-label="Editor"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
    </InlineChatHost>
  );
}

function selectRange(start: number, end: number) {
  const editor = screen.getByLabelText("Editor") as HTMLTextAreaElement;
  editor.focus();
  editor.setSelectionRange(start, end);
  return editor;
}

function openPopover(editor: HTMLElement) {
  fireEvent.keyDown(editor, { key: "k", ctrlKey: true });
  return screen.getByLabelText(
    "Instruction for the inline edit",
  ) as HTMLTextAreaElement;
}

async function submit(prompt: HTMLTextAreaElement, text = "rename a to total") {
  fireEvent.change(prompt, { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(prompt, { key: "Enter" });
  });
}

describe("InlineChatHost keyboard entry", () => {
  it("opens on the configured chord and stops it before the window", () => {
    render(<EditorHarness adapter={instantAdapter} />);
    const editor = selectRange(0, 12);
    const windowListener = vi.fn();
    window.addEventListener("keydown", windowListener);
    try {
      fireEvent.keyDown(editor, { key: "k", ctrlKey: true });
    } finally {
      window.removeEventListener("keydown", windowListener);
    }
    expect(windowListener).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Inline chat" })).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByLabelText("Instruction for the inline edit"),
    );
  });

  it("ignores other chords", () => {
    render(<EditorHarness adapter={instantAdapter} />);
    const editor = selectRange(0, 12);
    fireEvent.keyDown(editor, { key: "j", ctrlKey: true });
    fireEvent.keyDown(editor, { key: "k" });
    expect(screen.queryByRole("dialog", { name: "Inline chat" })).toBeNull();
  });

  it("anchors the popover at the selection when the surface knows where it is", () => {
    render(<EditorHarness adapter={instantAdapter} anchor={{ top: 40, left: 120 }} />);
    openPopover(selectRange(0, 12));
    const dialog = screen.getByRole("dialog", { name: "Inline chat" });
    expect(dialog.style.top).toBe("48px");
    expect(dialog.style.left).toBe("120px");
  });
});

describe("InlineChat lifecycle", () => {
  it("streams chunks into the diff and only mutates the document on accept", async () => {
    const fake = controlledAdapter();
    render(<EditorHarness adapter={fake.adapter} />);
    const editor = selectRange(0, 12);
    const prompt = openPopover(editor);

    await submit(prompt);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].request.selectedText).toBe("const a = 1;");
    expect(fake.calls[0].request.editRange).toEqual({ start: 0, end: 12 });

    act(() => fake.calls[0].stream.onChunk("const total"));
    expect(screen.getByText("const total")).toBeTruthy();
    expect(editor.value).toBe(INITIAL);

    act(() => fake.calls[0].stream.onChunk(" = 1;"));
    expect(screen.getByText(PROPOSAL)).toBeTruthy();
    expect(editor.value).toBe(INITIAL);

    await act(async () => fake.calls[0].resolve(PROPOSAL));
    expect(editor.value).toBe(INITIAL);

    fireEvent.keyDown(prompt, { key: "Enter", ctrlKey: true });
    expect(editor.value).toBe(`${PROPOSAL}\nconst b = 2;`);
    expect(screen.queryByRole("dialog", { name: "Inline chat" })).toBeNull();
  });

  it("reject discards the proposal without touching the document", async () => {
    const fake = controlledAdapter();
    render(<EditorHarness adapter={fake.adapter} />);
    const editor = selectRange(0, 12);
    const prompt = openPopover(editor);
    await submit(prompt);
    await act(async () => fake.calls[0].resolve(PROPOSAL));

    fireEvent.click(screen.getByRole("button", { name: /Reject/ }));
    expect(editor.value).toBe(INITIAL);
    expect(screen.queryByRole("dialog", { name: "Inline chat" })).toBeNull();
  });

  it("retry reruns the same prompt and applies the newer proposal", async () => {
    const fake = controlledAdapter();
    render(<EditorHarness adapter={fake.adapter} />);
    const editor = selectRange(0, 12);
    const prompt = openPopover(editor);
    await submit(prompt);
    await act(async () => fake.calls[0].resolve("const wrong = 1;"));

    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].request.prompt).toBe("rename a to total");
    act(() => fake.calls[1].stream.onChunk(PROPOSAL));
    await act(async () => fake.calls[1].resolve(PROPOSAL));

    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    expect(editor.value).toBe(`${PROPOSAL}\nconst b = 2;`);
  });

  it("Escape closes without side effects and returns focus to the editor", async () => {
    const fake = controlledAdapter();
    render(<EditorHarness adapter={fake.adapter} />);
    const editor = selectRange(0, 12);
    const prompt = openPopover(editor);
    await submit(prompt);
    act(() => fake.calls[0].stream.onChunk("partial"));

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Inline chat" })).toBeNull();
    expect(editor.value).toBe(INITIAL);
    expect(fake.calls[0].stream.signal.aborted).toBe(true);
    expect(document.activeElement).toBe(editor);
  });

  it("keeps the selection across open, stream and dismiss", async () => {
    const fake = controlledAdapter();
    render(<EditorHarness adapter={fake.adapter} />);
    const editor = selectRange(3, 12);
    const prompt = openPopover(editor);
    expect(editor.selectionStart).toBe(3);
    expect(editor.selectionEnd).toBe(12);
    await submit(prompt);
    act(() => fake.calls[0].stream.onChunk("partial"));
    expect(editor.selectionStart).toBe(3);
    expect(editor.selectionEnd).toBe(12);

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Inline chat" })).toBeNull();
    expect(editor.selectionStart).toBe(3);
    expect(editor.selectionEnd).toBe(12);
    expect(document.activeElement).toBe(editor);
  });

  it("says so honestly when no adapter is available", async () => {
    render(<EditorHarness adapter={null} />);
    const editor = selectRange(0, 12);
    const prompt = openPopover(editor);
    await submit(prompt);
    expect(screen.getByRole("alert").textContent).toMatch(/not available/);
    expect(editor.value).toBe(INITIAL);
  });
});

describe("InlineChat responsive layout", () => {
  const cases = [
    { width: 320, density: "compact", rows: "2", lineNumbers: false, path: false },
    { width: 768, density: "regular", rows: "3", lineNumbers: true, path: false },
    { width: 1440, density: "wide", rows: "3", lineNumbers: true, path: true },
  ] as const;

  for (const expected of cases) {
    it(`renders the ${expected.density} layout at ${expected.width}px`, async () => {
      render(<EditorHarness adapter={instantAdapter} width={expected.width} />);
      const editor = selectRange(0, 12);
      const prompt = openPopover(editor);
      expect(prompt.getAttribute("rows")).toBe(expected.rows);
      await submit(prompt);

      const rows = document.querySelectorAll('[data-kind="added"]');
      expect(rows.length).toBeGreaterThan(0);
      expect(
        document.querySelectorAll("[data-line-no]").length > 0,
      ).toBe(expected.lineNumbers);
      expect(screen.queryByText("src/math.ts") !== null).toBe(expected.path);
      expect(screen.getByRole("dialog", { name: "Inline chat" })).toBeTruthy();
    });
  }
});
