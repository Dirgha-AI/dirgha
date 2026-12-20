import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type {
  InlineEditAdapter,
  InlineEditRequest,
  InlineEditStream,
} from "./inlineEdit";
import { useInlineChat } from "./useInlineChat";

const context = {
  document: "const a = 1;\nconst b = 2;",
  selection: { start: 0, end: 12 },
  cursor: 0,
  filePath: "src/math.ts",
  language: "typescript",
};

interface PendingCall {
  request: InlineEditRequest;
  stream: InlineEditStream;
  resolve(text: string): void;
  reject(error: Error): void;
}

/** An adapter whose runs settle only when the test says so. */
function controlledAdapter() {
  const calls: PendingCall[] = [];
  const adapter: InlineEditAdapter = (request, stream) =>
    new Promise<string>((resolve, reject) => {
      calls.push({ request, stream, resolve, reject });
    });
  return { adapter, calls };
}

function setup(adapter: InlineEditAdapter | null = controlledAdapter().adapter) {
  const onAccept = vi.fn();
  const view = renderHook((props: { adapter: InlineEditAdapter | null }) =>
    useInlineChat({ adapter: props.adapter, onAccept }),
  { initialProps: { adapter } },
  );
  return { ...view, onAccept };
}

async function openWithPrompt(
  result: { current: ReturnType<typeof useInlineChat> },
  prompt = "rename a to total",
) {
  act(() => result.current.openChat(context));
  act(() => result.current.setPrompt(prompt));
  act(() => result.current.submit());
}

describe("useInlineChat", () => {
  it("captures the context on open and starts closed", () => {
    const { result } = setup();
    expect(result.current.open).toBe(false);
    act(() => result.current.openChat(context));
    expect(result.current.open).toBe(true);
    expect(result.current.context).toEqual(context);
    expect(result.current.phase).toBe("prompt");
    expect(result.current.proposal).toBe("");
  });

  it("accumulates streamed chunks and keeps the adapter's final text", async () => {
    const fake = controlledAdapter();
    const { result } = setup(fake.adapter);
    await openWithPrompt(result);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].request.prompt).toBe("rename a to total");
    expect(fake.calls[0].request.selectedText).toBe("const a = 1;");
    expect(fake.calls[0].request.editRange).toEqual({ start: 0, end: 12 });
    expect(result.current.phase).toBe("streaming");

    act(() => fake.calls[0].stream.onChunk("const "));
    act(() => fake.calls[0].stream.onChunk("total = 1;"));
    expect(result.current.proposal).toBe("const total = 1;");

    await act(async () => fake.calls[0].resolve("const total = 1;"));
    expect(result.current.phase).toBe("proposed");
    expect(result.current.proposal).toBe("const total = 1;");
  });

  it("accept hands the edit over exactly once and closes", async () => {
    const fake = controlledAdapter();
    const { result, onAccept } = setup(fake.adapter);
    await openWithPrompt(result);
    act(() => fake.calls[0].stream.onChunk("const total = 1;"));
    await act(async () => fake.calls[0].resolve("const total = 1;"));

    act(() => result.current.accept());
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith({
      range: { start: 0, end: 12 },
      text: "const total = 1;",
      document: context.document,
    });
    expect(result.current.open).toBe(false);
    act(() => result.current.accept());
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it("does not accept before the proposal settles", async () => {
    const fake = controlledAdapter();
    const { result, onAccept } = setup(fake.adapter);
    await openWithPrompt(result);
    act(() => fake.calls[0].stream.onChunk("partial"));
    act(() => result.current.accept());
    expect(onAccept).not.toHaveBeenCalled();
    expect(result.current.open).toBe(true);
  });

  it("reject discards the proposal and closes", async () => {
    const fake = controlledAdapter();
    const { result, onAccept } = setup(fake.adapter);
    await openWithPrompt(result);
    await act(async () => fake.calls[0].resolve("const total = 1;"));
    act(() => result.current.reject());
    expect(onAccept).not.toHaveBeenCalled();
    expect(result.current.open).toBe(false);
    expect(result.current.proposal).toBe("");
  });

  it("retry reruns the same prompt and ignores the abandoned run", async () => {
    const fake = controlledAdapter();
    const { result } = setup(fake.adapter);
    await openWithPrompt(result);
    act(() => fake.calls[0].stream.onChunk("old draft"));
    act(() => result.current.retry());
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].request.prompt).toBe("rename a to total");
    expect(fake.calls[1].request.editRange).toEqual({ start: 0, end: 12 });
    expect(result.current.proposal).toBe("");

    act(() => fake.calls[0].stream.onChunk(" late"));
    await act(async () => fake.calls[0].resolve("old draft late"));
    expect(result.current.proposal).toBe("");

    act(() => fake.calls[1].stream.onChunk("new draft"));
    await act(async () => fake.calls[1].resolve("new draft"));
    expect(result.current.phase).toBe("proposed");
    expect(result.current.proposal).toBe("new draft");
  });

  it("cancel aborts the active run and closes", async () => {
    const fake = controlledAdapter();
    const { result } = setup(fake.adapter);
    await openWithPrompt(result);
    expect(fake.calls[0].stream.signal.aborted).toBe(false);
    act(() => result.current.close());
    expect(fake.calls[0].stream.signal.aborted).toBe(true);
    expect(result.current.open).toBe(false);
  });

  it("reports a missing adapter honestly instead of faking a proposal", async () => {
    const { result } = setup(null);
    await openWithPrompt(result);
    expect(result.current.phase).toBe("error");
    expect(result.current.error).toMatch(/not available/);
    expect(result.current.proposal).toBe("");
  });

  it("surfaces an adapter failure and can retry it", async () => {
    const fake = controlledAdapter();
    const { result } = setup(fake.adapter);
    await openWithPrompt(result);
    await act(async () => fake.calls[0].reject(new Error("connection lost")));
    expect(result.current.phase).toBe("error");
    expect(result.current.error).toBe("connection lost");
    act(() => result.current.retry());
    expect(fake.calls).toHaveLength(2);
    expect(result.current.phase).toBe("streaming");
    expect(result.current.error).toBeNull();
  });

  it("aborts the run on unmount", async () => {
    const fake = controlledAdapter();
    const { result, unmount } = setup(fake.adapter);
    await openWithPrompt(result);
    unmount();
    expect(fake.calls[0].stream.signal.aborted).toBe(true);
  });
});
