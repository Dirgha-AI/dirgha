/**
 * Worktree lanes (desktop parity surface).
 *
 * Sessions are grouped by worktree; each lane shows its branch, base,
 * ahead/behind and the pull request stack in bottom-to-top order. Data comes
 * through an injectable `LanesClient` (the desktop runtime client in the app,
 * a fake in tests). Offline, error, empty and "PR source unavailable" are
 * four different, plainly stated answers. The surface is read-only apart from
 * switching to a session and opening a reported http(s) PR link.
 */

import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useMediaQuery } from "../../app/useMediaQuery";
import { LaneCard } from "./LaneCard";
import {
  unavailableLanesClient,
  type LanesClient,
} from "./lanesClient";
import { buildLanes } from "./lanesModel";
import {
  LANE_COMPACT_QUERY,
  LANE_MEDIUM_QUERY,
  type Lane,
  type LaneLayout,
  type LaneWorktreeSource,
} from "./lanesTypes";
import styles from "./LanesPage.module.css";

export interface LanesPageProps {
  /** Injectable source; the app passes the runtime-backed client. */
  client?: LanesClient;
  /** Opens a session in the threads view. Absent means switching is disabled. */
  onSwitchLane?(threadId: string): void;
}

type Phase = "loading" | "ready" | "offline" | "error";

export function LanesPage({
  client = unavailableLanesClient,
  onSwitchLane,
}: LanesPageProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery(LANE_COMPACT_QUERY);
  const medium = useMediaQuery(LANE_MEDIUM_QUERY);
  const layout: LaneLayout = compact ? "compact" : medium ? "medium" : "wide";
  const [phase, setPhase] = useState<Phase>("loading");
  const [message, setMessage] = useState("");
  const [lanes, setLanes] = useState<Lane[]>([]);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [discarded, setDiscarded] = useState(0);
  const [worktreeSource, setWorktreeSource] =
    useState<LaneWorktreeSource>("rpc");
  const [refreshing, setRefreshing] = useState(false);
  const controller = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    setRefreshing(true);
    setPhase("loading");
    setMessage("");
    try {
      const result = await client.load(next.signal);
      if (next.signal.aborted) return;
      if (result.kind !== "ok") {
        setPhase(result.kind);
        setMessage(result.message);
        setLanes([]);
        setConflicts([]);
        setDiscarded(0);
        return;
      }
      const built = buildLanes(result.snapshot);
      setLanes(built.lanes);
      setConflicts(built.conflicts);
      setWorktreeSource(built.worktreeSource);
      setDiscarded(built.discarded);
      setPhase("ready");
    } catch (error) {
      if (next.signal.aborted) return;
      setPhase("error");
      setMessage(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Could not read worktree lanes.",
      );
      setLanes([]);
      setConflicts([]);
    } finally {
      if (!next.signal.aborted) setRefreshing(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
    return () => controller.current?.abort();
  }, [load]);

  return (
    <section
      className={styles.page}
      data-testid="lanes-page"
      data-layout={layout}
      aria-labelledby="lanes-title"
    >
      <header className={styles.pageHeader}>
        <div>
          <h1 id="lanes-title">{t("lanes.title", "Worktree lanes")}</h1>
          <p className={styles.description}>
            {t(
              "lanes.description",
              "Sessions grouped by worktree, with the branch facts and pull request stack each source reported. Read-only: switching lanes opens a session; nothing here reorders branches or changes pull requests.",
            )}
          </p>
        </div>
        <button
          type="button"
          className={styles.refreshButton}
          onClick={() => void load()}
          disabled={refreshing}
        >
          <RefreshCw aria-hidden="true" size={14} />
          {refreshing
            ? t("lanes.refreshing", "Reading…")
            : t("lanes.refresh", "Refresh")}
        </button>
      </header>

      {discarded > 0 ? (
        <p className={styles.note} role="status">
          {t("lanes.discarded", {
            count: discarded,
            defaultValue:
              "{{count}} malformed record was ignored instead of shown as fact.",
          })}
        </p>
      ) : null}

      {phase === "ready" && worktreeSource === "sessions" ? (
        <p className={styles.note} role="status" data-testid="lanes-source-fallback">
          {t(
            "lanes.worktreeSourceFallback",
            "The app server did not report a worktree list, so lanes are grouped from sessions only; worktrees without sessions are not listed.",
          )}
        </p>
      ) : null}

      {phase === "loading" && lanes.length === 0 ? (
        <p className={styles.state} role="status">
          {t("lanes.loading", "Reading worktree lanes…")}
        </p>
      ) : null}

      {phase === "offline" ? (
        <div className={styles.stateCard} role="alert">
          <h2>{t("lanes.offlineTitle", "The app server is offline")}</h2>
          <p>
            {message ||
              t(
                "lanes.offline",
                "Lanes can't be read until the app server reconnects.",
              )}
          </p>
          <button type="button" onClick={() => void load()}>
            {t("lanes.retry", "Retry")}
          </button>
        </div>
      ) : null}

      {phase === "error" ? (
        <div className={styles.stateCard} role="alert">
          <h2>{t("lanes.errorTitle", "Could not read lanes")}</h2>
          <p>{message || t("lanes.error", "Could not read worktree lanes.")}</p>
          <button type="button" onClick={() => void load()}>
            {t("lanes.retry", "Retry")}
          </button>
        </div>
      ) : null}

      {phase === "ready" && lanes.length === 0 ? (
        <div className={styles.stateCard} role="status">
          <h2>{t("lanes.emptyTitle", "No sessions yet")}</h2>
          <p>
            {t(
              "lanes.empty",
              "Sessions appear here once they run, grouped by the worktree they use.",
            )}
          </p>
        </div>
      ) : null}

      {conflicts.length > 0 ? (
        <div className={styles.conflictPanel} role="note">
          <h2>{t("lanes.conflictTitle", "Lane conflicts")}</h2>
          <ul>
            {conflicts.map((conflict) => (
              <li key={conflict}>{conflict}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {lanes.length > 0 ? (
        <ol className={styles.lanes}>
          {lanes.map((lane) => (
            <LaneCard
              key={lane.key}
              lane={lane}
              onSwitchLane={onSwitchLane}
            />
          ))}
        </ol>
      ) : null}
    </section>
  );
}
