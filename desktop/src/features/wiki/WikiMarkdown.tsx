/**
 * Sanitized markdown renderer for the Repo Wiki panel.
 *
 * The wiki is generated from repository text, which we still treat as
 * untrusted: `react-markdown` runs with `skipHtml` and no `rehype-raw`, so raw
 * HTML tags are dropped rather than injected. Links are re-checked here (only
 * http, https, mailto and relative URLs survive), remote images are not loaded,
 * and `dirgha-source:` links become callbacks instead of navigation.
 */

import type { ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";

import { parseSourceHref, slugifyHeading } from "./wikiModel";
import styles from "./WikiPanel.module.css";

export interface WikiMarkdownProps {
  markdown: string;
  onOpenSource?(path: string): void;
}

/** Plain text of a heading's children, for a stable anchor id. */
function nodeText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child) => nodeText(child)).join("");
  return "";
}

const SAFE_SCHEMES = new Set(["http", "https", "mailto"]);

/** Allow only schemes and shapes that cannot execute or smuggle content. */
export function safeHref(href: string | undefined): string | null {
  if (!href) return null;
  const value = href.trim();
  if (value.length === 0) return null;
  if (
    value.startsWith("#") ||
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../")
  ) {
    return value;
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme === undefined) return value;
  return SAFE_SCHEMES.has(scheme) ? value : null;
}

function Heading({
  level,
  children,
}: {
  level: 1 | 2 | 3;
  children: ReactNode;
}) {
  const text = nodeText(children).trim();
  const id = text.length > 0 ? slugifyHeading(text) : undefined;
  const Tag = level === 1 ? "h1" : level === 2 ? "h2" : "h3";
  return <Tag id={id}>{children}</Tag>;
}

/** Keep our internal source scheme; let react-markdown vet every other URL. */
function wikiUrlTransform(url: string): string {
  return parseSourceHref(url) !== null ? url : defaultUrlTransform(url);
}

export function WikiMarkdown({ markdown, onOpenSource }: WikiMarkdownProps) {
  return (
    <div className={styles.markdown}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={wikiUrlTransform}
        components={{
          h1: ({ children }) => <Heading level={1}>{children}</Heading>,
          h2: ({ children }) => <Heading level={2}>{children}</Heading>,
          h3: ({ children }) => <Heading level={3}>{children}</Heading>,
          // Remote images are a tracking and content-injection surface; the
          // wiki does not need them, so they are not rendered at all.
          img: () => null,
          a: ({ href, children }) => {
            const source = parseSourceHref(href);
            if (source) {
              return (
                <button
                  type="button"
                  className={styles.sourceLink}
                  onClick={() => onOpenSource?.(source)}
                >
                  {children}
                </button>
              );
            }
            const safe = safeHref(href);
            if (!safe) return <span>{children}</span>;
            if (safe.startsWith("#") || safe.startsWith("/")) {
              return <a href={safe}>{children}</a>;
            }
            return (
              <a href={safe} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            );
          },
        }}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
