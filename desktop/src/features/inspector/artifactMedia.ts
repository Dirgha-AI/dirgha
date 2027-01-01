/**
 * Pure helpers behind the artifact browser and preview.
 *
 * Everything here is DOM-free on purpose: the security-relevant rules
 * (sandbox flags, filename sanitisation, bounded previews) are plain
 * functions that can be tested without a browser.
 */

import type { Artifact } from "../../generated/app-server";

export type ArtifactMediaKind =
  | "html"
  | "markdown"
  | "image"
  | "pdf"
  | "video"
  | "model"
  | "office"
  | "text"
  | "unknown";

// The renderer registry: one place that maps a media type to its renderer.
// Family prefixes (image/, video/, text/) and extensions cover the rest.
export const ARTIFACT_RENDERER_BY_MEDIA_TYPE: Readonly<
  Record<string, ArtifactMediaKind>
> = {
  "text/html": "html",
  "application/xhtml+xml": "html",
  "application/pdf": "pdf",
  "text/markdown": "markdown",
  "text/x-markdown": "markdown",
  "model/gltf-binary": "model",
  "model/gltf+json": "model",
  "model/gltf": "model",
  "application/msword": "office",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "office",
  "application/vnd.ms-excel": "office",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
    "office",
  "application/vnd.ms-powerpoint": "office",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "office",
  "application/vnd.oasis.opendocument.text": "office",
  "application/vnd.oasis.opendocument.spreadsheet": "office",
  "application/vnd.oasis.opendocument.presentation": "office",
};

const OFFICE_EXTENSIONS = new Set([
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
]);

// A plain name for the format, so the fallback card says what was opened.
const OFFICE_FORMATS: Record<string, string> = {
  "application/msword": "Word document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "Word document",
  "application/vnd.ms-excel": "Excel workbook",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
    "Excel workbook",
  "application/vnd.ms-powerpoint": "PowerPoint presentation",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "PowerPoint presentation",
  "application/vnd.oasis.opendocument.text": "OpenDocument text",
  "application/vnd.oasis.opendocument.spreadsheet": "OpenDocument spreadsheet",
  "application/vnd.oasis.opendocument.presentation":
    "OpenDocument presentation",
};

/** The office format an artifact is, or null when it is not one. */
export function officeFormat(mediaType: string, name = ""): string | null {
  const mime = normalizeMediaType(mediaType);
  if (OFFICE_FORMATS[mime]) return OFFICE_FORMATS[mime];
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  return OFFICE_EXTENSIONS.has(extension) ? "Office document" : null;
}

const RENDERER_BY_EXTENSION: Readonly<Record<string, ArtifactMediaKind>> = {
  md: "markdown",
  markdown: "markdown",
  glb: "model",
  gltf: "model",
};

/**
 * The complete sandbox policy for rendered HTML artifacts.
 *
 * `allow-scripts` keeps a generated report interactive. Nothing else is
 * granted, and in particular there is no `allow-same-origin`: the framed
 * document gets an opaque origin, so it cannot reach the app's window,
 * node bridge, storage, cookies or RPC runtime. Granting both
 * `allow-scripts` and `allow-same-origin` would let the frame remove its own
 * sandbox, so the two never appear together.
 */
export const ARTIFACT_HTML_SANDBOX = "allow-scripts";

/** How much artifact text the preview keeps in memory and renders. */
export const ARTIFACT_PREVIEW_MAX_CHARS = 128 * 1024;

/** Files above this size are offered for download rather than previewed. */
export const ARTIFACT_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

const TEXTUAL_APPLICATION_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/x-javascript",
  "application/sql",
]);

export function normalizeMediaType(mediaType: string): string {
  return mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function classifyArtifact(
  mediaType: string,
  name = "",
): ArtifactMediaKind {
  const mime = normalizeMediaType(mediaType);
  const registered = ARTIFACT_RENDERER_BY_MEDIA_TYPE[mime];
  if (registered) return registered;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  // A model or a markdown document served as generic bytes (or no type) is
  // still what its extension says; other text never guesses past the family.
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  const byExtension = RENDERER_BY_EXTENSION[extension];
  const generic = mime === "" || mime === "application/octet-stream";
  if (byExtension === "model" && generic) return "model";
  if (generic && OFFICE_EXTENSIONS.has(extension)) return "office";
  if (byExtension === "markdown" && (generic || mime.startsWith("text/"))) {
    return "markdown";
  }
  if (mime.startsWith("text/") || TEXTUAL_APPLICATION_TYPES.has(mime)) {
    return "text";
  }
  return "unknown";
}

export function isRenderableArtifact(artifact: Artifact): boolean {
  const kind = classifyArtifact(artifact.mediaType, artifact.name);
  return (
    kind === "html" ||
    kind === "markdown" ||
    kind === "image" ||
    kind === "pdf" ||
    kind === "video" ||
    kind === "model"
  );
}

/** Media whose `artifact/read` content is base64 rather than text. */
export function isBinaryMedia(mediaType: string): boolean {
  const mime = normalizeMediaType(mediaType);
  if (mime === "image/svg+xml") return false;
  return (
    mime.startsWith("image/") ||
    mime.startsWith("video/") ||
    mime === "application/pdf" ||
    mime === "model/gltf-binary"
  );
}

// Blob URL for a glTF/GLB artifact: GLB is base64 from `artifact/read`,
// a .gltf document is UTF-8 JSON. The caller revokes the URL when done.
export function modelObjectUrl(content: string, mediaType: string): string {
  const mime = normalizeMediaType(mediaType);
  const gltf = mime === "model/gltf+json" || mime === "model/gltf";
  const body = gltf
    ? content
    : Uint8Array.from(atob(content), (char) => char.charCodeAt(0));
  return URL.createObjectURL(
    new Blob([body], { type: gltf ? "model/gltf+json" : "model/gltf-binary" }),
  );
}

export function artifactDataUrl(mediaType: string, content: string): string {
  return `data:${normalizeMediaType(mediaType)};base64,${content}`;
}

export function extensionForMediaType(mediaType: string): string {
  const mime = normalizeMediaType(mediaType);
  const known: Record<string, string> = {
    "text/markdown": ".md",
    "text/x-markdown": ".md",
    "text/html": ".html",
    "application/xhtml+xml": ".html",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "application/json": ".json",
    "application/xml": ".xml",
    "application/pdf": ".pdf",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "model/gltf-binary": ".glb",
    "model/gltf+json": ".gltf",
  };
  const exact = known[mime];
  if (exact) return exact;
  if (mime.startsWith("image/")) {
    return `.${mime.slice("image/".length).replace(/[^a-z0-9]/g, "") || "img"}`;
  }
  if (mime.startsWith("video/")) {
    return `.${mime.slice("video/".length).replace(/[^a-z0-9]/g, "") || "video"}`;
  }
  if (mime.startsWith("text/")) return ".txt";
  return ".bin";
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const FILENAME_MAX = 120;

/**
 * A filename that is safe to hand to the platform save dialog.
 *
 * Directory components are dropped (so `../../etc/passwd` can never escape
 * the chosen folder), control characters and Windows-reserved punctuation
 * are replaced, leading dots/spaces are stripped, reserved device names get
 * a prefix, and a missing extension is filled in from the media type.
 */
export function sanitizeArtifactFilename(
  name: string,
  mediaType: string,
): string {
  const fallback = `artifact${extensionForMediaType(mediaType)}`;
  if (!name) return fallback;
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  let safe = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/\.{2,}/g, ".");
  safe = safe.replace(/^[.\s]+/, "").replace(/\s+$/, "");
  if (!safe || safe === "." || safe === "..") return fallback;
  if (WINDOWS_RESERVED.test(safe)) safe = `_${safe}`;
  if (!/\.[a-z0-9]{1,8}$/i.test(safe)) {
    safe += extensionForMediaType(mediaType);
  }
  if (safe.length > FILENAME_MAX) {
    const dot = safe.lastIndexOf(".");
    const extension = dot > 0 && safe.length - dot <= 12 ? safe.slice(dot) : "";
    safe = safe.slice(0, FILENAME_MAX - extension.length) + extension;
  }
  return safe;
}

/**
 * What a Download action will produce: a base64 `data:` URL for binary media
 * (so the bytes are not re-decoded) or inline text for a typed Blob.
 */
export type ArtifactDownloadPlan =
  | { kind: "data"; filename: string; mimeType: string; href: string }
  | { kind: "blob"; filename: string; mimeType: string; content: string };

export function planArtifactDownload(
  artifact: Pick<Artifact, "name" | "mediaType">,
  content: string,
): ArtifactDownloadPlan {
  const mimeType =
    normalizeMediaType(artifact.mediaType) || "application/octet-stream";
  const filename = sanitizeArtifactFilename(artifact.name, mimeType);
  if (isBinaryMedia(mimeType)) {
    return {
      kind: "data",
      filename,
      mimeType,
      href: artifactDataUrl(mimeType, content),
    };
  }
  return { kind: "blob", filename, mimeType, content };
}

/**
 * The part of an artifact preview that is safe to render: capped at
 * `limit` characters, with the omitted count reported so the UI can say the
 * preview is bounded instead of pretending it is complete.
 */
export function boundPreview(
  content: string | null,
  limit = ARTIFACT_PREVIEW_MAX_CHARS,
): { text: string | null; truncated: boolean; omitted: number } {
  if (content === null || content.length <= limit) {
    return { text: content, truncated: false, omitted: 0 };
  }
  return {
    text: content.slice(0, limit),
    truncated: true,
    omitted: content.length - limit,
  };
}

export interface ArtifactTurnGroup {
  key: string;
  turnId: string | null;
  workflowRunId: string | null;
  /** Newest artifact timestamp in the group, used for latest-first order. */
  latestAt: string;
  artifacts: Artifact[];
}

function newestFirst(left: Artifact, right: Artifact): number {
  const byTime = (right.createdAt ?? "").localeCompare(left.createdAt ?? "");
  if (byTime !== 0) return byTime;
  return left.id.localeCompare(right.id);
}

/**
 * Artifacts grouped by the turn that produced them, newest group first and
 * newest artifact first inside each group. Artifacts with no turn fall back
 * to their workflow run, then to one "unassigned" group.
 */
export function groupArtifactsByTurn(
  artifacts: Artifact[],
): ArtifactTurnGroup[] {
  const groups = new Map<string, ArtifactTurnGroup>();
  for (const artifact of artifacts) {
    const key = artifact.turnId
      ? `turn:${artifact.turnId}`
      : artifact.workflowRunId
        ? `workflow:${artifact.workflowRunId}`
        : "unassigned";
    const existing = groups.get(key);
    if (existing) {
      existing.artifacts.push(artifact);
    } else {
      groups.set(key, {
        key,
        turnId: artifact.turnId,
        workflowRunId: artifact.workflowRunId,
        latestAt: artifact.createdAt,
        artifacts: [artifact],
      });
    }
  }
  const result = [...groups.values()];
  for (const group of result) {
    group.artifacts.sort(newestFirst);
    group.latestAt = group.artifacts[0]?.createdAt ?? "";
  }
  return result.sort((left, right) => {
    const byTime = (right.latestAt ?? "").localeCompare(left.latestAt ?? "");
    return byTime !== 0 ? byTime : left.key.localeCompare(right.key);
  });
}

/** Union by id; incoming records win, existing order is kept. */
export function mergeArtifacts(
  current: Artifact[],
  incoming: Artifact[],
): Artifact[] {
  const byId = new Map<string, Artifact>();
  for (const artifact of current) byId.set(artifact.id, artifact);
  for (const artifact of incoming) byId.set(artifact.id, artifact);
  return [...byId.values()];
}

export function shortenId(id: string, length = 8): string {
  return id.length <= length ? id : id.slice(0, length);
}
