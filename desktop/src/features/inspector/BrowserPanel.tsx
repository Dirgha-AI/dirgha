import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import type { Artifact } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ArtifactPreview } from "./ArtifactPreview";
import { InspectorEmpty } from "./InspectorEmpty";
import styles from "./Inspector.module.css";

interface BrowserPanelProps {
  runtime: ClientRuntime;
  artifacts: Artifact[];
  /**
   * Send the selected capture to the conversation composer. Absent when
   * no composer is available for this thread (no thread selected, or a
   * paper Session with workflow controls instead of a composer): the
   * action renders disabled with its reason rather than pretending it
   * can insert a draft that nothing will receive.
   */
  onSendToConversation?(capture: Artifact): void;
}

/**
 * Which artifacts count as browser captures, using only the typed fields
 * the generated `Artifact` contract actually carries (`kind`, `name`,
 * `storagePath`, `mediaType` — there is no `title` or `updatedAt`, and
 * `metadata` is an untyped JSON object, so it is not guessed at):
 *
 * - an explicit producer tag: `kind` names browser/screenshot, or
 * - a specific capture name: `name`/`storagePath` names a screenshot or
 *   screen capture, or
 * - a browser-named visual/document capture: `name`/`storagePath` names
 *   the browser and the media type is image, PDF or HTML.
 *
 * A screenshot word is specific enough on its own; the weaker "browser"
 * word only counts with a capturable media type, so unrelated images and
 * plain text that merely mention a browser stay out.
 *
 * Browser tool-call `Item`s are deliberately not surfaced here: `Item`
 * carries only a generic `kind` plus an untyped `payload` JSON object, so
 * there is no reliable discriminator for `dirgha browser` calls (matching
 * on summary text would risk false positives). Captures are the artifact
 * record; the Trace tab already lists every step.
 */
function isBrowserCapture(artifact: Artifact): boolean {
  const kind = artifact.kind.toLowerCase();
  if (/browser|screenshot|screen[-_ ]?capture/.test(kind)) return true;
  const named = `${artifact.name} ${artifact.storagePath}`.toLowerCase();
  if (/screenshot|screen[-_ ]?capture/.test(named)) return true;
  const mediaType = artifact.mediaType.toLowerCase();
  const capturableMedia =
    mediaType.startsWith("image/") ||
    mediaType === "application/pdf" ||
    mediaType === "text/html";
  return capturableMedia && /browser/.test(named);
}

function formatCreatedAt(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * Browser captures produced by the gated `dirgha browser` CLI, derived
 * from the thread's artifacts. Live takeover is shown disabled: it is not
 * wired yet and the CLI drives the session, so the control must not
 * pretend to be usable. With no captures the panel says how captures get
 * here instead of inventing an error — an empty artifact list is the only
 * signal this surface has.
 *
 * A selected capture can be sent to the conversation: the parent inserts
 * a plain-text reference (name and storage path) into the composer draft.
 * It is deliberately not an attachment — captures are read back through
 * `artifact/read` by id, not picked as workspace files, so claiming an
 * attachment chip would fake a file the prompt builder cannot attach.
 */
export function BrowserPanel({
  runtime,
  artifacts,
  onSendToConversation,
}: BrowserPanelProps) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const captures = useMemo(
    () =>
      artifacts
        .filter(isBrowserCapture)
        .sort(
          (left, right) =>
            (new Date(right.createdAt).getTime() || 0) -
            (new Date(left.createdAt).getTime() || 0),
        ),
    [artifacts],
  );
  const selected = captures.find((artifact) => artifact.id === selectedId) ?? null;

  const toggle = (id: string) =>
    setSelectedId((current) => (current === id ? null : id));

  return (
    <div className={styles.content}>
      <p className={styles.eyebrow}>
        {t("inspector.browser.eyebrow", "Browser captures")}
      </p>
      <h2>{t("inspector.browser.title", "Browser")}</h2>
      <button className={styles.outlinedAction} type="button" disabled>
        {t("inspector.browser.takeover", "Take over live session")}
      </button>
      <p className={styles.note}>
        {t(
          "inspector.browser.takeoverReason",
          "Live takeover is not wired yet — the CLI drives the session.",
        )}
      </p>
      {captures.length === 0 ? (
        <InspectorEmpty
          label={t(
            "inspector.browser.empty",
            "No browser captures yet. Run `dirgha browser <url> --screenshot <path>` — each browser action is Lokahi-gated, and captures saved as artifacts in this thread appear here.",
          )}
          compact
        />
      ) : (
        <>
          <div className={styles.traceList}>
            {captures.map((artifact) => (
              <button
                type="button"
                key={artifact.id}
                className={styles.traceEntry}
                data-selected={selectedId === artifact.id}
                onClick={() => toggle(artifact.id)}
              >
                <span className={styles.traceEntryTop}>
                  <strong>{artifact.name}</strong>
                  <span className={styles.traceMeta}>
                    {formatCreatedAt(artifact.createdAt)}
                  </span>
                </span>
                <span className={styles.traceSummary}>
                  {[artifact.kind, artifact.mediaType].filter(Boolean).join(" · ")}
                </span>
              </button>
            ))}
          </div>
          {selected ? (
            <>
              <button
                className={styles.outlinedAction}
                type="button"
                disabled={!onSendToConversation}
                onClick={() => onSendToConversation?.(selected)}
              >
                {t(
                  "inspector.browser.sendToConversation",
                  "Send to conversation",
                )}
              </button>
              {!onSendToConversation ? (
                <p className={styles.note}>
                  {t(
                    "inspector.browser.sendToConversationReason",
                    "No conversation composer is available for this Session.",
                  )}
                </p>
              ) : null}
              <ArtifactPreview
                key={selected.id}
                runtime={runtime}
                artifact={selected}
                onClose={() => setSelectedId(null)}
              />
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
