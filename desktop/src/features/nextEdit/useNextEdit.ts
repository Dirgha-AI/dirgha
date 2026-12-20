/**
 * React session for next-edit suggestions.
 *
 * Every prediction supersedes and aborts the previous one. When the shared
 * preference is off no provider call is made, and a result that resolves
 * after a newer edit, dismiss, accept, disable or unmount is dropped.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  runNextEditWithBudget,
  type TimerApi,
} from "./latency";
import type {
  CandidateLocation,
  CursorContext,
  NextEditProvider,
  NextEditRunStatus,
  NextEditSuggestion,
  RecentEdit,
} from "./types";

export interface NextEditInput {
  recentEdits: RecentEdit[];
  cursor: CursorContext;
  candidates: CandidateLocation[];
}

export interface UseNextEditOptions {
  provider: NextEditProvider;
  enabled: boolean;
  budgetMs?: number;
  now?: () => number;
  timers?: TimerApi;
  onAccept?(suggestion: NextEditSuggestion): void;
}

/** Injectable runtime overrides for hosts and tests. */
export interface NextEditConfig {
  provider?: NextEditProvider;
  now?: () => number;
  timers?: TimerApi;
}

export interface NextEditSession {
  suggestion: NextEditSuggestion | null;
  status: NextEditRunStatus | null;
  latencyMs: number | null;
  requestPrediction(input: NextEditInput): void;
  accept(): void;
  dismiss(): void;
  reset(): void;
}

export function useNextEdit(options: UseNextEditOptions): NextEditSession {
  const { budgetMs, enabled, now, onAccept, provider, timers } = options;
  const [suggestion, setSuggestion] = useState<NextEditSuggestion | null>(
    null,
  );
  const [status, setStatus] = useState<NextEditRunStatus | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const generation = useRef(0);
  const activeAbort = useRef<AbortController | null>(null);
  const onAcceptRef = useRef(onAccept);
  onAcceptRef.current = onAccept;

  const clear = useCallback(() => {
    generation.current += 1;
    activeAbort.current?.abort();
    activeAbort.current = null;
    setSuggestion(null);
    setStatus(null);
    setLatencyMs(null);
  }, []);

  useEffect(() => {
    if (!enabled) clear();
  }, [clear, enabled]);

  useEffect(
    () => () => {
      generation.current += 1;
      activeAbort.current?.abort();
      activeAbort.current = null;
    },
    [],
  );

  const requestPrediction = useCallback(
    (input: NextEditInput) => {
      if (!enabled) {
        clear();
        return;
      }
      const requestGeneration = ++generation.current;
      activeAbort.current?.abort();
      const controller = new AbortController();
      activeAbort.current = controller;
      const lastEditAt = (now ?? (() => Date.now()))();

      void runNextEditWithBudget(
        provider,
        { ...input, lastEditAt },
        { budgetMs, now, timers, signal: controller.signal },
      ).then((result) => {
        if (
          requestGeneration !== generation.current ||
          controller.signal.aborted
        ) {
          return;
        }
        setStatus(result.status);
        setLatencyMs(result.latencyMs);
        setSuggestion(
          result.status === "suggestion" ? result.suggestion : null,
        );
      });
    },
    [budgetMs, clear, enabled, now, provider, timers],
  );

  const accept = useCallback(() => {
    if (!suggestion) return;
    const accepted = suggestion;
    clear();
    onAcceptRef.current?.(accepted);
  }, [clear, suggestion]);

  const dismiss = useCallback(() => {
    clear();
  }, [clear]);

  return {
    suggestion,
    status,
    latencyMs,
    requestPrediction,
    accept,
    dismiss,
    reset: clear,
  };
}
