import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import styles from "./FileViewer.module.css";

/** One rendered code line, in px. The CSS keeps this 20px line-height. */
export const FILE_VIEWER_LINE_HEIGHT = 20;

const MINIMAP_WIDTH = 64;
const MINIMAP_MAX_BARS = 240;

interface FileViewerProps {
  /** The file being viewed; names the region when present. */
  path?: string | null;
  content: string;
}

interface MinimapBar {
  line: number;
  y: number;
  width: number;
}

/**
 * A read-only file viewer (T-236): numbered lines with a minimap strip on
 * the right edge. Each minimap bar is one line (bucketed when a file is
 * long), its width tracking the line's length; the outlined viewport
 * follows the code scroll position, and clicking the minimap jumps the
 * code to that line.
 */
export function FileViewer({ path, content }: FileViewerProps) {
  const { t } = useTranslation();
  const codeRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 1 });

  const lines = useMemo(() => content.split("\n"), [content]);
  const minimapHeight = Math.max(lines.length * 3, 3);
  const bars = useMemo<MinimapBar[]>(() => {
    const step = Math.max(1, Math.ceil(lines.length / MINIMAP_MAX_BARS));
    const result: MinimapBar[] = [];
    for (
      let start = 0;
      start < lines.length;
      start += step
    ) {
      let longest = 0;
      for (let index = start; index < Math.min(start + step, lines.length); index += 1) {
        longest = Math.max(longest, (lines[index] ?? "").trimEnd().length);
      }
      result.push({
        line: start + 1,
        y: (start / lines.length) * minimapHeight,
        width: Math.max(4, Math.min(56, longest * 2)),
      });
    }
    return result;
  }, [lines, minimapHeight]);

  const syncViewport = () => {
    const code = codeRef.current;
    if (!code || code.scrollHeight === 0) return;
    setViewport({
      top: (code.scrollTop / code.scrollHeight) * minimapHeight,
      height: Math.max(
        3,
        (code.clientHeight / code.scrollHeight) * minimapHeight,
      ),
    });
  };

  const jumpToMinimap = (event: React.MouseEvent<SVGSVGElement>) => {
    const code = codeRef.current;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!code || rect.height === 0) return;
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientY - rect.top) / rect.height),
    );
    const line = Math.floor(ratio * lines.length);
    code.scrollTop = line * FILE_VIEWER_LINE_HEIGHT;
    syncViewport();
  };

  return (
    <div className={styles.viewer} data-file-viewer={path ?? undefined}>
      <div
        ref={codeRef}
        className={styles.code}
        role="region"
        aria-label={path ?? t("shell.fileViewer.label", "File viewer")}
        tabIndex={0}
        onScroll={syncViewport}
      >
        {lines.map((line, index) => (
          <div
            key={index}
            className={styles.line}
            data-line={index + 1}
          >
            <span className={styles.gutter} aria-hidden="true">
              {index + 1}
            </span>
            <code className={styles.text}>{line === "" ? " " : line}</code>
          </div>
        ))}
      </div>
      <div className={styles.minimapWrap}>
        <svg
          className={styles.minimap}
          role="img"
          aria-label={t("shell.fileViewer.minimap", "File minimap")}
          data-minimap="true"
          viewBox={`0 0 ${MINIMAP_WIDTH} ${minimapHeight}`}
          preserveAspectRatio="none"
          onClick={jumpToMinimap}
        >
          {bars.map((bar) => (
            <rect
              key={bar.line}
              className={styles.bar}
              data-minimap-line={bar.line}
              x={3}
              y={bar.y}
              width={bar.width}
              height={2}
            />
          ))}
          <rect
            className={styles.viewport}
            data-minimap-viewport="true"
            x={0}
            y={viewport.top}
            width={MINIMAP_WIDTH}
            height={viewport.height}
          />
        </svg>
      </div>
    </div>
  );
}
