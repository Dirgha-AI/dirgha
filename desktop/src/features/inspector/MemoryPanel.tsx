import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  MemoryEntry,
  MemoryEntrySummary,
} from "../../generated/app-server";
import type { BridgeError, ClientRuntime } from "../../rpc/contracts";
import { InspectorEmpty } from "./InspectorEmpty";
import styles from "./Inspector.module.css";

interface MemoryPanelProps {
  runtime: ClientRuntime;
  onOpenTerminal(): void;
}

type ListState =
  | { phase: "loading" }
  | { phase: "unsupported" }
  | { phase: "error"; message: string }
  | { phase: "ready"; entries: MemoryEntrySummary[] };

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as BridgeError).message);
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * An older sidecar answers `memory/list` with JSON-RPC -32601 ("method
 * not found"); the Tauri/browser bridges may rewrap that as a string
 * code or nested data. Anything that still names the missing method
 * takes the honest-degradation path below instead of a fake empty list.
 */
function isMethodNotSupported(error: unknown): boolean {
  const parts: string[] = [];
  if (typeof error === "string") {
    parts.push(error);
  }
  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      code?: unknown;
      message?: unknown;
      data?: unknown;
    };
    if (typeof candidate.message === "string") parts.push(candidate.message);
    if (typeof candidate.code === "string" || typeof candidate.code === "number") {
      parts.push(String(candidate.code));
    }
    if (candidate.data != null) {
      try {
        parts.push(JSON.stringify(candidate.data));
      } catch {
        // Non-serializable error data carries no method signal.
      }
    }
  }
  return /-32601|method not found|unknown method|no such method|method not supported|method not implemented/i.test(
    parts.join(" "),
  );
}

function formatUpdatedAt(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * Long-term memory surface — read-only, over the scoped `memory/list` +
 * `memory/read` RPCs. The sidecar resolves `~/.dirgha/memory` itself;
 * no RPC parameter names a path, and the thread-scoped workspace file
 * RPCs (`file/list`, `file/read`) are deliberately not widened to the
 * home directory to reach it.
 *
 * States stay distinct so the panel never lies: loading while the
 * request is in flight, an honest empty state only when the store
 * really returns zero entries, a retryable error otherwise, and the
 * ux6 CLI-guidance block when an older sidecar has no memory method
 * at all (method-not-found), where this build genuinely cannot read.
 */
export function MemoryPanel({ runtime, onOpenTerminal }: MemoryPanelProps) {
  const { t } = useTranslation();
  const [listState, setListState] = useState<ListState>({ phase: "loading" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemoryEntry | null>(null);
  const [detailTruncated, setDetailTruncated] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);

  const load = useCallback(async () => {
    const generation = ++listGeneration.current;
    setListState({ phase: "loading" });
    try {
      const result = await runtime.request("memory/list", {});
      if (generation !== listGeneration.current) return;
      setListState({ phase: "ready", entries: result.entries });
    } catch (error) {
      if (generation !== listGeneration.current) return;
      setListState(
        isMethodNotSupported(error)
          ? { phase: "unsupported" }
          : { phase: "error", message: errorMessage(error) },
      );
    }
  }, [runtime]);

  useEffect(() => {
    void load();
  }, [load]);

  const openEntry = useCallback(
    async (id: string) => {
      const generation = ++detailGeneration.current;
      setSelectedId(id);
      setDetail(null);
      setDetailTruncated(false);
      setDetailError(null);
      setDetailLoading(true);
      try {
        const result = await runtime.request("memory/read", { id });
        if (generation !== detailGeneration.current) return;
        setDetail(result.entry);
        setDetailTruncated(result.truncated);
        setDetailLoading(false);
      } catch (error) {
        if (generation !== detailGeneration.current) return;
        setDetailError(errorMessage(error));
        setDetailLoading(false);
      }
    },
    [runtime],
  );

  const toggleEntry = (id: string) => {
    if (selectedId === id) {
      detailGeneration.current += 1;
      setSelectedId(null);
      setDetail(null);
      setDetailTruncated(false);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }
    void openEntry(id);
  };

  return (
    <div className={styles.content}>
      <p className={styles.eyebrow}>
        {t("inspector.memory.eyebrow", "Long-term memory")}
      </p>
      <h2>{t("inspector.memory.title", "Memory")}</h2>

      {listState.phase === "loading" ? (
        <p className={styles.note} role="status">
          {t("inspector.memory.loading", "Loading memory…")}
        </p>
      ) : null}

      {listState.phase === "unsupported" ? (
        <>
          <InspectorEmpty
            label={t(
              "inspector.memory.empty",
              "Memory is managed from the CLI: run `dirgha memory list` in a terminal. Entries live in ~/.dirgha/memory.",
            )}
            compact
          />
          <button
            className={styles.outlinedAction}
            type="button"
            onClick={onOpenTerminal}
          >
            {t("inspector.memory.openTerminal", "Open terminal")}
          </button>
          <p className={styles.note}>
            {t(
              "inspector.memory.note",
              "Desktop cannot read ~/.dirgha/memory yet, so this tab shows nothing rather than guessing. The CLI remains the source of truth.",
            )}
          </p>
        </>
      ) : null}

      {listState.phase === "error" ? (
        <div role="alert">
          <p className={styles.panelError}>
            {t(
              "inspector.memory.error",
              "Couldn't read memory from the app server.",
            )}{" "}
            {listState.message}
          </p>
          <button
            className={styles.outlinedAction}
            type="button"
            onClick={() => void load()}
          >
            {t("inspector.memory.retry", "Try again")}
          </button>
        </div>
      ) : null}

      {listState.phase === "ready" && listState.entries.length === 0 ? (
        <>
          <InspectorEmpty
            label={t(
              "inspector.memory.none",
              "No memories yet — add one with `dirgha memory add <id> <desc>`.",
            )}
            compact
          />
          <button
            className={styles.outlinedAction}
            type="button"
            onClick={onOpenTerminal}
          >
            {t("inspector.memory.openTerminal", "Open terminal")}
          </button>
        </>
      ) : null}

      {listState.phase === "ready" && listState.entries.length > 0 ? (
        <>
          <div className={styles.traceList}>
            {listState.entries.map((entry) => (
              <button
                type="button"
                key={entry.id}
                className={styles.traceEntry}
                data-selected={selectedId === entry.id}
                onClick={() => toggleEntry(entry.id)}
              >
                <span className={styles.traceEntryTop}>
                  <strong>{entry.name}</strong>
                  <span className={styles.traceMeta}>
                    {formatUpdatedAt(entry.updatedAt)}
                  </span>
                </span>
                {entry.description ? (
                  <span className={styles.traceSummary}>
                    {entry.description}
                  </span>
                ) : null}
              </button>
            ))}
          </div>

          {selectedId ? (
            <div className={styles.memoryDetail}>
              <h3>{detail?.name ?? selectedId}</h3>
              {detailLoading ? (
                <p className={styles.note} role="status">
                  {t(
                    "inspector.memory.loadingEntry",
                    "Loading memory entry…",
                  )}
                </p>
              ) : null}
              {detailError ? (
                <p className={styles.panelError}>
                  {t(
                    "inspector.memory.entryError",
                    "Couldn't read this memory entry.",
                  )}{" "}
                  {detailError}
                </p>
              ) : null}
              {detail ? (
                <>
                  <span className={styles.traceMeta}>
                    {[
                      detail.type,
                      detail.id,
                      formatUpdatedAt(detail.updatedAt),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  <pre>
                    {detail.body.trim()
                      ? detail.body
                      : t("inspector.memory.emptyBody", "(empty body)")}
                  </pre>
                  {detailTruncated ? (
                    <p className={styles.artifactNotice} role="status">
                      {t(
                        "inspector.memory.truncated",
                        "Preview truncated — this entry's body is larger than the display limit.",
                      )}
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
