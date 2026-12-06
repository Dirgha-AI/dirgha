import { ChevronRight, File, Folder } from "lucide-react";
import { useTranslation } from "react-i18next";

import styles from "./PathZoomBar.module.css";

export interface PathZoomEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
}

export interface PathZoomSegment {
  label: string;
  path: string;
}

/** The basename of a `/`- or `\`-separated path ("src/App.tsx" → "App.tsx"). */
export function basenameOfPath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}

/**
 * Breadcrumb segments for a path, root first. A leading slash or a Windows
 * drive becomes its own segment ("C:" / "/") so clicking it zooms back out
 * to the root; an empty path has no segments (the bar shows its root label).
 */
export function pathSegments(path: string): PathZoomSegment[] {
  const normalized = path.replace(/\\/g, "/");
  const drive = /^[A-Za-z]:/.test(normalized) ? normalized.slice(0, 2) : null;
  const absolute = normalized.startsWith("/") || drive !== null;
  const root = drive ?? (normalized.startsWith("/") ? "/" : null);
  const parts = normalized.split("/").filter(Boolean);
  const body = drive ? parts.slice(1) : parts;
  const segments: PathZoomSegment[] = root
    ? [{ label: root, path: root }]
    : [];
  let current = root ?? "";
  for (const part of body) {
    current = current
      ? current.endsWith("/")
        ? `${current}${part}`
        : `${current}/${part}`
      : part;
    segments.push({ label: part, path: current });
  }
  return segments;
}

interface PathZoomBarProps {
  /** The path the browser is currently zoomed into ("" is the root). */
  path: string;
  /** Direct children of `path`: folders zoom in, files open. */
  entries?: readonly PathZoomEntry[];
  onNavigate(path: string): void;
  onOpenFile?(path: string): void;
}

/**
 * Browser mode's path-zoom bar (T-236): a breadcrumb of the current path
 * over the zoomed folder's contents. Clicking a crumb zooms back out to
 * that ancestor; clicking a folder entry zooms in, and a file entry opens
 * the file (and zooms the breadcrumb to it).
 */
export function PathZoomBar({
  path,
  entries = [],
  onNavigate,
  onOpenFile,
}: PathZoomBarProps) {
  const { t } = useTranslation();
  const segments = pathSegments(path);
  const rootLabel = t("shell.pathZoom.workspace", "Workspace");
  return (
    <div className={styles.bar} data-zoom-path={path}>
      <nav
        className={styles.crumbs}
        aria-label={t("shell.pathZoom.label", "Current path")}
      >
        <button
          type="button"
          className={styles.crumb}
          data-root="true"
          aria-current={path === "" ? "location" : undefined}
          onClick={() => onNavigate("")}
        >
          {rootLabel}
        </button>
        {segments.map((segment) => (
          <span className={styles.segment} key={segment.path}>
            <ChevronRight size={12} aria-hidden="true" />
            <button
              type="button"
              className={styles.crumb}
              aria-current={segment.path === path ? "location" : undefined}
              onClick={() => onNavigate(segment.path)}
            >
              {segment.label}
            </button>
          </span>
        ))}
      </nav>
      {entries.length > 0 ? (
        <div
          className={styles.entries}
          aria-label={t("shell.pathZoom.contents", "Folder contents")}
        >
          {entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className={styles.entry}
              data-kind={entry.kind}
              onClick={() => {
                onNavigate(entry.path);
                if (entry.kind === "file") onOpenFile?.(entry.path);
              }}
            >
              {entry.kind === "directory" ? (
                <Folder size={13} aria-hidden="true" />
              ) : (
                <File size={13} aria-hidden="true" />
              )}
              {entry.name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
