import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { Artifact, ArtifactReceipt } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { MarkdownContent } from "../thread/MarkdownContent";
import {
  ARTIFACT_HTML_SANDBOX,
  ARTIFACT_PREVIEW_MAX_BYTES,
  ARTIFACT_PREVIEW_MAX_CHARS,
  artifactDataUrl,
  boundPreview,
  classifyArtifact,
  normalizeMediaType,
  officeFormat,
  planArtifactDownload,
  sanitizeArtifactFilename,
} from "./artifactMedia";
import { formatBytes } from "./inspectorFormat";
import { Model3DViewer } from "./Model3DViewer";
import styles from "./Inspector.module.css";

/**
 * Rendered artifact preview: the panel and the inline thread viewer both use
 * this, so an artifact reads the same way wherever it is opened.
 *
 * HTML renders in a sandboxed iframe (scripts only, never same-origin), so
 * generated content cannot reach the app's storage, node bridge or RPC
 * runtime. Markdown, images, PDF, video and text each get their own
 * renderer; anything else falls back honestly instead of rendering blank.
 * Reads are bounded at ARTIFACT_PREVIEW_MAX_CHARS.
 */

type PreviewResult = {
  content: string | null;
  directory: boolean;
  /** The server says more chunks are available for this artifact. */
  truncated: boolean;
  /** The preview stopped at its size bound instead of reading everything. */
  bounded: boolean;
  receipt: ArtifactReceipt;
};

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
  const kind = classifyArtifact(artifact.mediaType, artifact.name);
  const artifactId = artifact.id;
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"render" | "source">(
    kind === "html" ||
      kind === "markdown" ||
      kind === "image" ||
      kind === "pdf" ||
      kind === "video" ||
      kind === "model" ||
      kind === "office"
      ? "render"
      : "source",
  );
  const [pathCopied, setPathCopied] = useState(false);

  useEffect(() => {
    setView(
      kind === "html" ||
        kind === "markdown" ||
        kind === "image" ||
        kind === "pdf" ||
        kind === "video" ||
        kind === "model" ||
        kind === "office"
        ? "render"
        : "source",
    );
  }, [artifactId, kind]);

  useEffect(() => {
    let cancelled = false;
    let accumulated: string | null = null;
    let receipt: ArtifactReceipt | null = null;
    setLoading(true);
    setError(null);
    setResult(null);

    const readChunk = async (offset: number): Promise<void> => {
      let response;
      try {
        response = await runtime.request("artifact/read", {
          artifactId,
          offset,
        });
      } catch (cause: unknown) {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
        return;
      }
      if (cancelled) return;
      receipt = receipt ?? response.receipt;
      if (response.content != null) {
        accumulated =
          accumulated === null
            ? response.content
            : accumulated + response.content;
      }
      const bounded = boundPreview(accumulated, ARTIFACT_PREVIEW_MAX_CHARS);
      setResult({
        content: bounded.text,
        directory: response.directory,
        truncated: response.truncated || bounded.truncated,
        bounded: bounded.truncated,
        receipt: receipt ?? response.receipt,
      });
      setLoading(false);
      // Stop at the bound (or when the server has nothing more): a huge
      // artifact must never pull its whole body into the renderer.
      if (
        bounded.truncated ||
        response.content == null ||
        response.nextOffset == null
      ) {
        return;
      }
      return readChunk(response.nextOffset);
    };

    void readChunk(0);
    return () => {
      cancelled = true;
    };
  }, [artifactId, runtime]);

  const rendered = result !== null && !result.directory && result.content !== null;
  const active = view === "render" && rendered ? "render" : "source";
  const canToggle =
    rendered && (kind === "html" || kind === "markdown" || kind === "image");

  const copyContent = async () => {
    if (result?.content && navigator.clipboard) {
      await navigator.clipboard.writeText(result.content);
    }
  };

  const copyPath = async () => {
    if (!navigator.clipboard) return;
    await navigator.clipboard.writeText(artifact.storagePath);
    setPathCopied(true);
    window.setTimeout(() => setPathCopied(false), 1600);
  };

  const download = () => {
    const content = result?.content;
    if (content === null || content === undefined) return;
    const plan = planArtifactDownload(artifact, content);
    const href =
      plan.kind === "data"
        ? plan.href
        : URL.createObjectURL(new Blob([plan.content], { type: plan.mimeType }));
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = plan.filename;
    anchor.rel = "noopener";
    anchor.click();
    if (plan.kind === "blob") URL.revokeObjectURL(href);
  };

  const renderBody = () => {
    const content = result?.content;
    if (!rendered || content === null || content === undefined) return null;
    if (kind === "image") {
      const mime = normalizeMediaType(artifact.mediaType);
      // SVG artifacts arrive as text; every other image is base64. An
      // `<img>` never executes SVG scripts, unlike a frame or inline node.
      const src =
        mime === "image/svg+xml"
          ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`
          : artifactDataUrl(mime, content);
      return (
        <img
          className={styles.artifactRender}
          src={src}
          alt={artifact.name}
        />
      );
    }
    if (kind === "html") {
      return (
        <iframe
          className={styles.artifactRender}
          // Scripts only, never same-origin: generated content stays away
          // from the app's storage, cookies, node bridge and RPC runtime.
          sandbox={ARTIFACT_HTML_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={content}
          title={t("inspector.artifacts.renderTitle", "Rendered preview")}
        />
      );
    }
    if (kind === "markdown") {
      return (
        <div className={styles.artifactMarkdown}>
          <MarkdownContent>{content}</MarkdownContent>
        </div>
      );
    }
    if (kind === "pdf") {
      const href = artifactDataUrl("application/pdf", content);
      return (
        <div className={styles.artifactEmbed}>
          <embed
            className={styles.artifactEmbedFrame}
            type="application/pdf"
            src={href}
            title={artifact.name}
          />
          <p className={styles.artifactNotice}>
            {t(
              "inspector.artifacts.pdfFallback",
              "If the PDF does not display, open it directly:",
            )}{" "}
            <a
              href={href}
              download={sanitizeArtifactFilename(artifact.name, "application/pdf")}
            >
              {artifact.name}
            </a>
          </p>
        </div>
      );
    }
    if (kind === "model") {
      return (
        <Model3DViewer
          content={content}
          mediaType={artifact.mediaType}
          name={artifact.name}
        />
      );
    }
    if (kind === "office") {
      return (
        <div className={styles.artifactEmbed}>
          <p className={styles.artifactNotice}>
            {t(
              "inspector.artifacts.officeFallback",
              "{{format}} cannot be previewed here. Download it to open it in its own application.",
              {
                format:
                  officeFormat(artifact.mediaType, artifact.name) ??
                  "This document",
              },
            )}
          </p>
        </div>
      );
    }
    if (kind === "video") {
      return (
        <video className={styles.artifactRender} controls preload="metadata">
          <source
            src={artifactDataUrl(artifact.mediaType, content)}
            type={artifact.mediaType}
          />
          {t(
            "inspector.artifacts.videoFallback",
            "This video format cannot play here; download it instead.",
          )}
        </video>
      );
    }
    return null;
  };

  const oversized =
    artifact.byteSize !== null && artifact.byteSize > ARTIFACT_PREVIEW_MAX_BYTES;
  const renderFrame = oversized ? null : renderBody();

  return (
    <div className={styles.artifactPreview} data-media-kind={kind}>
      <div className={styles.artifactPreviewBar}>
        <small>
          {artifact.mediaType}
          {artifact.byteSize !== null ? ` · ${formatBytes(artifact.byteSize)}` : ""}
        </small>
        <div className={styles.artifactPreviewActions}>
          {canToggle ? (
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
            <button type="button" onClick={() => void copyContent()}>
              {t("inspector.artifacts.copy", "Copy")}
            </button>
          ) : null}
          {result?.content ? (
            <button type="button" onClick={download}>
              {t("inspector.artifacts.download", "Download")}
            </button>
          ) : null}
          <button type="button" onClick={() => void copyPath()}>
            {pathCopied
              ? t("inspector.artifacts.pathCopied", "Path copied")
              : t("inspector.artifacts.copyPath", "Copy path")}
          </button>
          {onClose ? (
            <button type="button" onClick={onClose}>
              {t("inspector.artifacts.closePreview", "Close")}
            </button>
          ) : null}
        </div>
      </div>
      {result?.receipt ? (
        <p
          className={styles.artifactReceipt}
          data-testid="artifact-receipt"
          title={result.receipt.sha256}
        >
          <span>sha256</span>
          <code>{result.receipt.sha256}</code>
          <small>
            {t(
              "inspector.artifacts.receipt",
              "v{{version}} · {{threadId}} · {{name}} · {{bytes}} · read {{at}}",
              {
                version: result.receipt.version,
                threadId: result.receipt.threadId,
                name: result.receipt.name,
                bytes: formatBytes(result.receipt.byteSize),
                at: result.receipt.recordedAt,
              },
            )}
          </small>
        </p>
      ) : null}
      {loading ? (
        <p className={styles.artifactNotice} role="status">
          {t("inspector.artifacts.loading", "Loading artifact…")}
        </p>
      ) : null}
      {error ? <p className={styles.panelError}>{error}</p> : null}
      {oversized ? (
        <p className={styles.artifactNotice}>
          {t(
            "inspector.artifacts.tooLarge",
            "This file is larger than the 25 MB preview cap. Download it to open it.",
          )}
        </p>
      ) : null}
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
              {kind === "unknown"
                ? t(
                    "inspector.artifacts.unknownBinary",
                    "No preview for {{mediaType}}. Download it, or copy its path and open it elsewhere.",
                    { mediaType: artifact.mediaType },
                  )
                : t(
                    "inspector.artifacts.binary",
                    "Binary artifacts are recorded but not rendered as text.",
                  )}
            </p>
          ) : (
            <>
              {kind === "unknown" ? (
                <p className={styles.artifactNotice}>
                  {t(
                    "inspector.artifacts.unknown",
                    "No preview for {{mediaType}}; showing its text content instead.",
                    { mediaType: artifact.mediaType },
                  )}
                </p>
              ) : null}
              <pre>{result.content}</pre>
            </>
          )}
          {result.bounded ? (
            <small role="status">
              {t(
                "inspector.artifacts.truncated",
                "Preview truncated at 128 KiB.",
              )}
            </small>
          ) : result.truncated ? (
            <small role="status">
              {t("inspector.artifacts.streaming", "Streaming more content…")}
            </small>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
