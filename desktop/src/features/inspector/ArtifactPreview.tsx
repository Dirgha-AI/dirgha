import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import type { Artifact } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { formatBytes } from "./inspectorFormat";
import styles from "./Inspector.module.css";

/**
 * Rendered artifact preview: the panel and the inline thread viewer both use
 * this, so an artifact reads the same way wherever it is opened.
 *
 * HTML and SVG render in a sandboxed iframe (no same-origin, so generated
 * content cannot reach the app's storage or RPC runtime). Everything else
 * falls back to the source view; binary artifacts without text content keep
 * their "recorded but not rendered" notice.
 */

type PreviewResult = {
  artifact: Artifact;
  content: string | null;
  directory: boolean;
  /** True while more chunks are still arriving; cleared on the final chunk. */
  truncated: boolean;
};

function isRenderableMedia(mediaType: string): boolean {
  return (
    mediaType === "text/html" ||
    mediaType === "image/svg+xml" ||
    mediaType.startsWith("image/")
  );
}

export function isRenderableArtifact(artifact: Artifact): boolean {
  return isRenderableMedia(artifact.mediaType);
}

/** Best-effort read of the artifact id an Item's payload carries. */
export function artifactIdFromPayload(
  payload: Record<string, unknown>,
): string | null {
  if (typeof payload.artifactId === "string") return payload.artifactId;
  const artifact = payload.artifact;
  if (
    artifact &&
    typeof artifact === "object" &&
    !Array.isArray(artifact) &&
    typeof (artifact as { id?: unknown }).id === "string"
  ) {
    return (artifact as { id: string }).id;
  }
  return null;
}

export function ArtifactPreview({
  runtime,
  artifact,
  onClose,
}: {
  runtime: ClientRuntime;
  artifact: Artifact;
  onClose?(): void;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Source first for non-renderable media; renderable media opens rendered.
  const [view, setView] = useState<"render" | "source">(
    isRenderableArtifact(artifact) ? "render" : "source",
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setResult(null);

    const readChunk = (offset: number): Promise<void> =>
      runtime
        .request("artifact/read", { artifactId: artifact.id, offset })
        .then((response) => {
          if (cancelled) return;
          setResult((current) => {
            const chunk = response.content;
            const content =
              current?.content != null && chunk != null
                ? current.content + chunk
                : chunk;
            return {
              artifact,
              content,
              directory: response.directory,
              truncated: response.truncated,
            } satisfies PreviewResult;
          });
          setLoading(false);
          return response.nextOffset != null
            ? readChunk(response.nextOffset)
            : Promise.resolve();
        })
        .catch((cause: unknown) => {
          if (cancelled) return;
          setError(cause instanceof Error ? cause.message : String(cause));
          setLoading(false);
        });

    void readChunk(0);
    return () => {
      cancelled = true;
    };
  }, [artifact, runtime]);

  const rendered = result !== null && !result.directory && isRenderableArtifact(artifact);
  const active = view === "render" && rendered ? "render" : "source";

  const renderFrame = useMemo(() => {
    const content = result?.content;
    if (rendered && content !== null && content !== undefined) {
      if (artifact.mediaType.startsWith("image/") && artifact.mediaType !== "image/svg+xml") {
        return (
          <img
            className={styles.artifactRender}
            src={`data:${artifact.mediaType};base64,${content}`}
            alt={artifact.name}
          />
        );
      }
      return (
        <iframe
          className={styles.artifactRender}
          // No same-origin: generated content stays sandboxed away from the
          // app's storage, cookies and RPC runtime.
          sandbox="allow-scripts"
          srcDoc={content}
          title={t("inspector.artifacts.renderTitle", "Rendered preview")}
        />
      );
    }
    return null;
  }, [artifact.mediaType, artifact.name, rendered, result, t]);

  const copySource = async () => {
    if (result?.content) {
      await navigator.clipboard.writeText(result.content);
    }
  };

  const download = () => {
    const content = result?.content;
    if (content === null || content === undefined) return;
    const binary =
      artifact.mediaType.startsWith("image/") &&
      artifact.mediaType !== "image/svg+xml";
    const href = binary
      ? `data:${artifact.mediaType};base64,${content}`
      : URL.createObjectURL(new Blob([content], { type: artifact.mediaType }));
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = artifact.name;
    anchor.click();
    if (!binary) URL.revokeObjectURL(href);
  };

  return (
    <div className={styles.artifactPreview}>
      <div className={styles.artifactPreviewBar}>
        <small>
          {artifact.mediaType}
          {artifact.byteSize !== null ? ` · ${formatBytes(artifact.byteSize)}` : ""}
        </small>
        <div className={styles.artifactPreviewActions}>
          {rendered ? (
            <div
              className={styles.artifactViewToggle}
              role="tablist"
              aria-label={t("inspector.artifacts.view", "Artifact view")}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active === "render"}
                data-active={active === "render"}
                onClick={() => setView("render")}
              >
                {t("inspector.artifacts.render", "Render")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={active === "source"}
                data-active={active === "source"}
                onClick={() => setView("source")}
              >
                {t("inspector.artifacts.source", "Source")}
              </button>
            </div>
          ) : null}
          {result?.content ? (
            <>
              <button type="button" onClick={() => void copySource()}>
                {t("inspector.artifacts.copy", "Copy")}
              </button>
              <button type="button" onClick={download}>
                {t("inspector.artifacts.download", "Download")}
              </button>
            </>
          ) : null}
          {onClose ? (
            <button type="button" onClick={onClose}>
              {t("inspector.artifacts.closePreview", "Close")}
            </button>
          ) : null}
        </div>
      </div>
      {loading ? (
        <p className={styles.artifactNotice} role="status">
          {t("inspector.artifacts.loading", "Loading artifact…")}
        </p>
      ) : null}
      {error ? <p className={styles.panelError}>{error}</p> : null}
      {!loading && !error && result ? (
        <>
          {result.directory ? (
            <p className={styles.artifactNotice}>
              {t(
                "inspector.artifacts.directory",
                "This artifact is a generated code directory. Browse it from Files.",
              )}
            </p>
          ) : active === "render" && renderFrame ? (
            renderFrame
          ) : result.content === null ? (
            <p className={styles.artifactNotice}>
              {t(
                "inspector.artifacts.binary",
                "Binary artifacts are recorded but not rendered as text.",
              )}
            </p>
          ) : (
            <pre>{result.content}</pre>
          )}
          {result.truncated ? (
            <small role="status">
              {t("inspector.artifacts.streaming", "Streaming more content…")}
            </small>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
