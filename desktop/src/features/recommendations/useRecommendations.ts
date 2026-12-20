/**
 * React session for follow-up cards.
 *
 * One generation per finished Turn: a newer Turn, or a Turn that starts
 * streaming, drops the previous request and its result. Providers may be
 * async and may fail; a failure renders nothing, never a banner, because
 * suggestions are a convenience and the composer must stay unblocked.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Item, Turn } from "../../generated/app-server";
import {
  buildRecommendationContext,
  hasActiveTurn,
  latestFinishedTurn,
} from "./context";
import { createLocalRecommendationProvider } from "./localProvider";
import {
  MAX_RECOMMENDATIONS,
  RECOMMENDATION_KINDS,
  type Recommendation,
  type RecommendationContext,
  type RecommendationProvider,
} from "./types";

export type RecommendationStatus = "idle" | "loading" | "ready" | "failed";

export interface UseRecommendationsOptions {
  /** The open Session; dismissals do not travel between Sessions. */
  threadId: string | null;
  turns: readonly Turn[];
  items: readonly Item[];
  /** The shell's busy flag: no cards while anything is streaming. */
  busy: boolean;
  provider?: RecommendationProvider;
  enabled?: boolean;
}

export interface RecommendationSession {
  recommendations: Recommendation[];
  status: RecommendationStatus;
  /** Accepting hides the card; the host inserts the prompt it carries. */
  accept(recommendation: Recommendation): void;
  dismiss(recommendation: Recommendation): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isKind(value: unknown): value is Recommendation["kind"] {
  return (
    typeof value === "string" &&
    (RECOMMENDATION_KINDS as readonly string[]).includes(value)
  );
}

/**
 * What a provider returned, with anything unusable dropped: cards are prompts
 * someone will send, so a malformed one is discarded rather than rendered.
 */
export function normalizeRecommendations(value: unknown): Recommendation[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const cards: Recommendation[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { id, kind, title, prompt, path } = entry;
    if (!nonEmptyString(id) || !isKind(kind)) continue;
    if (!nonEmptyString(title) || !nonEmptyString(prompt)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    cards.push({
      id,
      kind,
      title: title.trim(),
      prompt: prompt.trim(),
      ...(nonEmptyString(path) ? { path: path.trim() } : {}),
    });
    if (cards.length === MAX_RECOMMENDATIONS) break;
  }
  return cards;
}

export function useRecommendations(
  options: UseRecommendationsOptions,
): RecommendationSession {
  const { threadId, turns, items, busy, provider, enabled = true } = options;
  const localProvider = useMemo(() => createLocalRecommendationProvider(), []);
  const activeProvider = provider ?? localProvider;

  const context = useMemo<RecommendationContext | null>(() => {
    if (!enabled || busy) return null;
    const threadTurns = threadId
      ? turns.filter((turn) => turn.threadId === threadId)
      : turns;
    if (hasActiveTurn(threadTurns)) return null;
    const finished = latestFinishedTurn(threadTurns);
    return finished ? buildRecommendationContext(finished, items) : null;
  }, [busy, enabled, items, threadId, turns]);
  const contextKey = context ? JSON.stringify(context) : null;

  const [generated, setGenerated] = useState<{
    key: string;
    cards: Recommendation[];
  } | null>(null);
  const [status, setStatus] = useState<RecommendationStatus>("idle");
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // A new Session starts with no memory of the last one's dismissals.
  const sessionRef = useRef(threadId);
  useEffect(() => {
    if (sessionRef.current === threadId) return;
    sessionRef.current = threadId;
    setDismissed(new Set());
  }, [threadId]);

  // The effect keys on the context's identity, not the object: a controller
  // update rebuilds `items`/`turns`, and re-asking on every rebuild would
  // abort a request that is already answering this exact context.
  const contextRef = useRef(context);
  contextRef.current = context;

  useEffect(() => {
    const currentContext = contextRef.current;
    if (!currentContext || !contextKey) {
      setGenerated(null);
      setStatus("idle");
      return;
    }
    let current = true;
    const controller = new AbortController();
    // Cards already shown for this exact context stay while it re-asks; only
    // a different context blanks the row, so the row does not flicker.
    setGenerated((previous) =>
      previous?.key === contextKey ? previous : null,
    );
    setStatus("loading");
    let request: Promise<Recommendation[]>;
    try {
      request = Promise.resolve(
        activeProvider.recommend({
          context: currentContext,
          signal: controller.signal,
        }),
      );
    } catch {
      setStatus("failed");
      return () => {
        current = false;
        controller.abort();
      };
    }
    request.then(
      (value) => {
        if (!current) return;
        setGenerated({ key: contextKey, cards: normalizeRecommendations(value) });
        setStatus("ready");
      },
      () => {
        if (!current) return;
        // Silent degradation: no cards, no error, composer untouched.
        setGenerated(null);
        setStatus("failed");
      },
    );
    return () => {
      current = false;
      controller.abort();
    };
  }, [activeProvider, contextKey]);

  const recommendations = useMemo(() => {
    if (!generated || generated.key !== contextKey) return [];
    return generated.cards.filter((card) => !dismissed.has(card.id));
  }, [contextKey, dismissed, generated]);

  const hide = useCallback((id: string) => {
    setDismissed((current) => {
      if (current.has(id)) return current;
      const next = new Set(current);
      next.add(id);
      return next;
    });
  }, []);

  const accept = useCallback(
    (recommendation: Recommendation) => hide(recommendation.id),
    [hide],
  );
  const dismiss = useCallback(
    (recommendation: Recommendation) => hide(recommendation.id),
    [hide],
  );

  return { recommendations, status, accept, dismiss };
}
