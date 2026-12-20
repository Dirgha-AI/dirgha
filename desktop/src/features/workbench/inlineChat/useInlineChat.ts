/**
 * The inline-chat lifecycle: prompt → streaming → proposed → accept/reject,
 * with retry and cancel.
 *
 * Captured context is immutable for one popover: the document, selection and
 * cursor are read once on open, so the diff, the retry and the accepted edit
 * all refer to the same snapshot. Every run carries a generation number, so
 * a late chunk or a late rejection from an aborted run can never leak into
 * the next one. Nothing here writes to the editor; accept is the only path
 * that hands an edit to the caller.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  editRangeFor,
  type InlineEditAdapter,
  type InlineEditContext,
  type InlineEditRequest,
  type InlineEditResult,
} from "./inlineEdit";

export type InlineChatPhase = "prompt" | "streaming" | "proposed" | "error";

export interface InlineChatState {
  open: boolean;
  phase: InlineChatPhase;
  prompt: string;
  /** Streamed proposal text, complete once the phase is "proposed". */
  proposal: string;
  error: string | null;
  context: InlineEditContext | null;
}

export interface InlineChatController extends InlineChatState {
  openChat(context: InlineEditContext): void;
  close(): void;
  setPrompt(prompt: string): void;
  submit(): void;
  retry(): void;
  accept(): void;
  reject(): void;
}

export interface UseInlineChatOptions {
  /** Null when no model path is available on this host. */
  adapter: InlineEditAdapter | null;
  /** Called once, on accept, with the edit and the document it targets. */
  onAccept(result: InlineEditResult): void;
}

const CLOSED: InlineChatState = {
  open: false,
  phase: "prompt",
  prompt: "",
  proposal: "",
  error: null,
  context: null,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useInlineChat({
  adapter,
  onAccept,
}: UseInlineChatOptions): InlineChatController {
  const [state, setState] = useState<InlineChatState>(CLOSED);
  const generation = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const latest = useRef({ adapter, onAccept });
  useEffect(() => {
    latest.current = { adapter, onAccept };
  });

  const stop = useCallback(() => {
    generation.current += 1;
    abort.current?.abort();
    abort.current = null;
  }, []);

  useEffect(() => stop, [stop]);

  const run = useCallback(
    (context: InlineEditContext, prompt: string) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      stop();
      const runGeneration = generation.current;
      const model = latest.current.adapter;
      if (!model) {
        setState((current) => ({
          ...current,
          phase: "error",
          proposal: "",
          error: "Inline chat is not available on this host.",
        }));
        return;
      }
      const range = editRangeFor(context);
      const request: InlineEditRequest = {
        ...context,
        prompt: trimmed,
        selectedText: context.document.slice(range.start, range.end),
        editRange: range,
      };
      const controller = new AbortController();
      abort.current = controller;
      setState((current) => ({
        ...current,
        phase: "streaming",
        prompt,
        proposal: "",
        error: null,
      }));
      model(request, {
        signal: controller.signal,
        onChunk: (chunk) => {
          if (generation.current !== runGeneration) return;
          setState((current) =>
            current.phase === "streaming"
              ? { ...current, proposal: current.proposal + chunk }
              : current,
          );
        },
      })
        .then((result) => {
          if (generation.current !== runGeneration) return;
          abort.current = null;
          setState((current) => ({
            ...current,
            phase: "proposed",
            proposal: result,
          }));
        })
        .catch((error) => {
          if (generation.current !== runGeneration) return;
          abort.current = null;
          setState((current) => ({
            ...current,
            phase: "error",
            error: errorMessage(error),
          }));
        });
    },
    [stop],
  );

  const openChat = useCallback(
    (context: InlineEditContext) => {
      stop();
      setState({ ...CLOSED, open: true, context });
    },
    [stop],
  );

  const close = useCallback(() => {
    stop();
    setState(CLOSED);
  }, [stop]);

  const setPrompt = useCallback((prompt: string) => {
    setState((current) => ({ ...current, prompt }));
  }, []);

  const submit = useCallback(() => {
    if (state.context) run(state.context, state.prompt);
  }, [run, state.context, state.prompt]);

  const retry = useCallback(() => {
    if (state.context) run(state.context, state.prompt);
  }, [run, state.context, state.prompt]);

  const accept = useCallback(() => {
    if (!state.context || state.phase !== "proposed") return;
    const result: InlineEditResult = {
      range: editRangeFor(state.context),
      text: state.proposal,
      document: state.context.document,
    };
    latest.current.onAccept(result);
    close();
  }, [close, state.context, state.phase, state.proposal]);

  const reject = useCallback(() => {
    close();
  }, [close]);

  return {
    ...state,
    openChat,
    close,
    setPrompt,
    submit,
    retry,
    accept,
    reject,
  };
}
