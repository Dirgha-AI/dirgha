import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  CheckpointFile,
  CheckpointSummary,
  JsonValue,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { confirmAction } from "../../platform/confirmAction";
import { InspectorEmpty } from "./InspectorEmpty";
import { formatBytes } from "./inspectorFormat";
import { useDesktopEvidenceSync } from "./useDesktopEvidenceSync";
import styles from "./Inspector.module.css";

interface CheckpointsPanelProps {
  runtime: ClientRuntime;
  threadId: string | null;
}

function messageText(message: JsonValue): string {
  if (message == null) return "";
  if (typeof message === "string") return message;
  if (typeof message === "object" && !Array.isArray(message)) {
    const record = message as Record<string, unknown>;
    if (typeof record.content === "string") return record.content;
    if (typeof record.text === "string") return record.text;
  }
  try {
    return JSON.stringify(message);
  } catch {
    return String(message);
  }
}

export function CheckpointsPanel({ runtime, threadId }: CheckpointsPanelProps) {
  const { t } = useTranslation();
  const [items, setItems] = useState<CheckpointSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<CheckpointFile | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rewindNotice, setRewindNotice] = useState<string | null>(null);
  const evidenceSync = useDesktopEvidenceSync();

  const load = useCallback(async () => {
    if (!threadId) {
      setItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await runtime.request("checkpoint/list", {
        sessionId: threadId,
      });
      setItems(result.checkpoints ?? []);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [runtime, threadId]);

  useEffect(() => {
    void load();
  }, [load]);

  const select = useCallback(
    async (id: string) => {
      setSelectedId(id);
      setPreview(null);
      setPreviewError(null);
      setPreviewLoading(true);
      try {
        const result = await runtime.request("checkpoint/read", { id });
        setPreview(result.checkpoint ?? null);
      } catch (cause: unknown) {
        setPreviewError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setPreviewLoading(false);
      }
    },
    [runtime],
  );

  const restore = useCallback(
    async (summary: CheckpointSummary) => {
      if (!threadId || busy) return;
      const label = summary.label ? ` "${summary.label}"` : "";
      const confirmed = await confirmAction(
        t(
          "inspector.checkpoints.restoreConfirm",
          "Restore checkpoint{{label}} ({{count}} messages) into this thread? Its messages are appended after the current history; existing history is kept.",
          { label, count: summary.messageCount },
        ),
        {
          confirmLabel: t("inspector.checkpoints.restore", "Restore"),
        },
      );
      if (!confirmed) return;
      setBusy(true);
      setActionError(null);
      try {
        await runtime.request("checkpoint/restore", {
          id: summary.id,
          sessionId: threadId,
        });
        setSelectedId(null);
        setPreview(null);
        await load();
      } catch (cause: unknown) {
        setActionError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [busy, load, runtime, t, threadId],
  );

  const rewind = useCallback(
    async (summary: CheckpointSummary) => {
      if (!threadId || busy) return;
      const label = summary.label ? ` "${summary.label}"` : "";
      const confirmed = await confirmAction(
        t(
          "inspector.checkpoints.rewindConfirm",
          "Rewind to checkpoint{{label}}? Files go back to the snapshot and a new thread is forked with only the messages up to then.",
          { label },
        ),
        {
          confirmLabel: t("inspector.checkpoints.rewind", "Rewind"),
        },
      );
      if (!confirmed) return;
      setBusy(true);
      setActionError(null);
      setRewindNotice(null);
      try {
        await runtime.request("checkpoint/restore", {
          id: summary.id,
          sessionId: threadId,
        });
        const forked = await runtime.request("thread/fork", {
          threadId,
          title: `${summary.label ?? "Rewind"} · rewound`,
          fromMessageIndex: summary.messageCount,
        });
        setSelectedId(null);
        setPreview(null);
        await load();
        setRewindNotice(
          t(
            "inspector.checkpoints.rewound",
            "Rewound — opened new thread {{title}}.",
            { title: forked.thread.title },
          ),
        );
      } catch (cause: unknown) {
        setActionError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [busy, load, runtime, t, threadId],
  );

  const remove = useCallback(
    async (summary: CheckpointSummary) => {
      if (busy) return;
      const label = summary.label ? ` "${summary.label}"` : "";
      const confirmed = await confirmAction(
        t(
          "inspector.checkpoints.deleteConfirm",
          "Delete checkpoint{{label}}? This removes the snapshot file; the session history is not changed.",
          { label },
        ),
        {
          confirmLabel: t("inspector.checkpoints.delete", "Delete"),
          destructive: true,
        },
      );
      if (!confirmed) return;
      setBusy(true);
      setActionError(null);
      try {
        await runtime.request("checkpoint/delete", { id: summary.id });
        if (selectedId === summary.id) {
          setSelectedId(null);
          setPreview(null);
        }
        await load();
      } catch (cause: unknown) {
        setActionError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [busy, load, runtime, selectedId, t],
  );

  const selected = items.find((item) => item.id === selectedId) ?? null;

  // A done/error verdict belongs to one checkpoint: switching clears it.
  const resetEvidenceSync = evidenceSync.reset;
  useEffect(() => {
    resetEvidenceSync();
  }, [selectedId, resetEvidenceSync]);

  const syncSelected = () => {
    if (!selected || !threadId) return;
    void evidenceSync.sync("checkpoint", threadId, {
      summary: selected,
      ...(preview ? { messages: preview.messages } : {}),
      messagesIncluded: preview !== null,
    });
  };

  return (
    <div className={styles.content}>
      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>
            {t("inspector.checkpoints.eyebrow", "Session snapshots")}
          </p>
          <h2>{t("inspector.checkpoints.title", "Checkpoints")}</h2>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading || !threadId}
        >
          {t("inspector.checkpoints.refresh", "Refresh")}
        </button>
      </div>

      {!threadId ? (
        <InspectorEmpty
          label={t("inspector.checkpoints.noThread", "No thread is open.")}
        />
      ) : loading ? (
        <p className={styles.artifactNotice} role="status">
          {t("inspector.checkpoints.loading", "Loading checkpoints…")}
        </p>
      ) : error ? (
        <p className={styles.panelError} role="alert">
          {error}
        </p>
      ) : items.length ? (
        <div className={styles.artifactList}>
          {items.map((item) => (
            <button
              type="button"
              key={item.id}
              data-active={selectedId === item.id}
              onClick={() => void select(item.id)}
            >
              <span>
                {t("inspector.checkpoints.messages", "{{count}} msgs", {
                  count: item.messageCount,
                })}
              </span>
              <strong title={item.id}>{item.label ?? item.id}</strong>
              <small>{formatBytes(item.bytes)}</small>
            </button>
          ))}
        </div>
      ) : (
        <InspectorEmpty
          label={t(
            "inspector.checkpoints.empty",
            "No checkpoints saved for this thread yet.",
          )}
          compact
        />
      )}

      {actionError ? (
        <p className={styles.panelError} role="alert">
          {actionError}
        </p>
      ) : null}
      {rewindNotice ? (
        <p className={styles.artifactNotice} role="status">
          {rewindNotice}
        </p>
      ) : null}

      {selected ? (
        <div className={styles.artifactPreview}>
          <div className={styles.artifactPreviewBar}>
            <small title={selected.id}>
              {selected.createdAt} · {selected.cwd} ·{" "}
              {formatBytes(selected.bytes)}
            </small>
            <div className={styles.artifactPreviewActions}>
              <button
                type="button"
                disabled={
                  busy || !evidenceSync.usable || evidenceSync.phase === "syncing"
                }
                title={
                  evidenceSync.usable
                    ? undefined
                    : t(
                        "inspector.checkpoints.syncUnavailable",
                        "Connect a control plane in Settings to sync evidence.",
                      )
                }
                onClick={syncSelected}
              >
                {evidenceSync.phase === "syncing"
                  ? t("inspector.checkpoints.syncing", "Syncing…")
                  : t("inspector.checkpoints.sync", "Sync to control plane")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void restore(selected)}
              >
                {t("inspector.checkpoints.restore", "Restore")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void rewind(selected)}
              >
                {t("inspector.checkpoints.rewind", "Rewind")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void remove(selected)}
              >
                {t("inspector.checkpoints.delete", "Delete")}
              </button>
              <button type="button" onClick={() => setSelectedId(null)}>
                {t("inspector.checkpoints.close", "Close")}
              </button>
            </div>
          </div>

          {evidenceSync.phase === "syncing" ? (
            <p className={styles.artifactNotice} role="status">
              {t("inspector.checkpoints.syncing", "Syncing…")}
            </p>
          ) : null}
          {evidenceSync.phase === "done" ? (
            <p className={styles.artifactNotice} role="status">
              {t("inspector.checkpoints.synced", "Synced to control plane.")}
            </p>
          ) : null}
          {evidenceSync.phase === "error" && evidenceSync.error ? (
            <p className={styles.panelError} role="alert">
              {evidenceSync.error}
            </p>
          ) : null}

          {previewLoading ? (
            <p className={styles.artifactNotice} role="status">
              {t("inspector.checkpoints.loadingPreview", "Loading preview…")}
            </p>
          ) : null}
          {previewError ? (
            <p className={styles.panelError} role="alert">
              {previewError}
            </p>
          ) : null}
          {!previewLoading && !previewError && preview ? (
            <>
              <p className={styles.artifactNotice}>
                {t("inspector.checkpoints.previewSummary", "{{count}} messages · {{cwd}}", {
                  count: preview.messageCount,
                  cwd: preview.cwd,
                })}
              </p>
              <pre>
                {preview.messages
                  .map((message) => messageText(message))
                  .join("\n\n")}
              </pre>
              <p className={styles.artifactNotice}>
                {t(
                  "inspector.checkpoints.additiveNote",
                  "Restore appends these messages after the current history; existing history is kept.",
                )}
              </p>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
