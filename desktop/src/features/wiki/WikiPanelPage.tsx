/**
 * Repo Wiki panel: a navigable tree of generated pages and headings, a search
 * box over that tree, and a sanitized markdown reader. The panel owns only
 * presentation and selection; loading, validation and failure states come from
 * the injected `WikiClient`.
 */

import { FileText, LoaderCircle, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useMediaQuery } from "../../app/useMediaQuery";
import { WikiMarkdown } from "./WikiMarkdown";
import {
  WIKI_COMPACT_LAYOUT,
  findPage,
  firstPageId,
  searchWiki,
  type WikiGroup,
  type WikiPage,
  type WikiSearchGroup,
} from "./wikiModel";
import type { WikiClient, WikiLoadResult } from "./wikiClient";
import styles from "./WikiPanel.module.css";

export interface WikiPanelPageProps {
  client: WikiClient;
  projectName?: string | null;
  onOpenSource?(path: string): void;
}

type ReadyState = Extract<WikiLoadResult, { status: "ready" }>;

type ViewState =
  | { status: "loading" }
  | ({ status: "ready" } & ReadyState)
  | { status: "missing"; message: string }
  | {
      status: "offline";
      message: string;
      code: string | null;
      retryable: boolean;
    };

/** Stable empty lists so the search memo does not recompute every render. */
const NO_GROUPS: WikiGroup[] = [];
const NO_PAGES: WikiPage[] = [];

export function WikiPanelPage({
  client,
  projectName = null,
  onOpenSource,
}: WikiPanelPageProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery(WIKI_COMPACT_LAYOUT);
  const [state, setState] = useState<ViewState>({ status: "loading" });
  const [query, setQuery] = useState("");
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [activeHeading, setActiveHeading] = useState<string | null>(null);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const current = generation.current + 1;
    generation.current = current;
    setState({ status: "loading" });
    const result = await client.load();
    if (generation.current !== current) return;
    if (result.status === "ready") {
      setState({ ...result });
      setSelectedPageId((previous) =>
        previous && findPage(result.pages, previous)
          ? previous
          : firstPageId(result.groups),
      );
      return;
    }
    if (result.status === "missing") {
      setState({ status: "missing", message: result.message });
      return;
    }
    setState({
      status: "offline",
      message: result.message,
      code: result.code,
      retryable: result.retryable,
    });
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const groups = state.status === "ready" ? state.groups : NO_GROUPS;
  const pages = state.status === "ready" ? state.pages : NO_PAGES;
  const result = useMemo(() => searchWiki(groups, query), [groups, query]);
  const activePage = useMemo(
    () => findPage(pages, selectedPageId),
    [pages, selectedPageId],
  );

  const choose = (pageId: string, headingId?: string) => {
    setSelectedPageId(pageId);
    setActiveHeading(headingId ?? null);
  };

  useEffect(() => {
    if (!activeHeading) return;
    const target = document.getElementById(activeHeading);
    target?.scrollIntoView?.({ block: "start" });
  }, [activeHeading, selectedPageId]);

  const headerName =
    state.status === "ready"
      ? state.model.repo.name
      : projectName ?? null;

  return (
    <div
      className={styles.panel}
      data-layout={compact ? "compact" : "full"}
      data-status={state.status}
      data-testid="wiki-panel"
    >
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>{t("wiki.eyebrow", "Repository documentation")}</p>
          <h1>
            {t("wiki.title", "Repo wiki")}
            {headerName ? <span>{headerName}</span> : null}
          </h1>
        </div>
        {state.status === "ready" ? (
          <p className={styles.count} aria-live="polite">
            {t("wiki.pageCount", "{{count}} pages", { count: state.pages.length })}
          </p>
        ) : null}
      </header>

      {state.status === "loading" ? (
        <p className={styles.status} role="status">
          <LoaderCircle size={16} aria-hidden />
          {t("wiki.loading", "Reading the repo wiki…")}
        </p>
      ) : null}

      {state.status === "missing" ? (
        <section className={styles.empty} data-state="missing">
          <FileText size={22} aria-hidden />
          <h2>{t("wiki.empty.title", "No wiki yet")}</h2>
          <p>{state.message}</p>
          <p className={styles.hint}>
            {t(
              "wiki.empty.hint",
              "The artifact lives at .dirgha/wiki/wiki.json. This panel does not build it; it only reads what the CLI wrote.",
            )}
          </p>
        </section>
      ) : null}

      {state.status === "offline" ? (
        <section className={styles.empty} data-state="offline">
          <X size={22} aria-hidden />
          <h2>{t("wiki.offline.title", "Wiki unavailable")}</h2>
          <p role="status">{state.message}</p>
          {state.code ? <p className={styles.code}>{state.code}</p> : null}
          {state.retryable ? (
            <button
              type="button"
              className={styles.retry}
              onClick={() => void load()}
            >
              <RefreshCw size={14} aria-hidden />
              {t("wiki.retry", "Try again")}
            </button>
          ) : null}
        </section>
      ) : null}

      {state.status === "ready" ? (
        <div className={styles.layout}>
          <aside className={styles.sidebar}>
            <label className={styles.search}>
              <Search size={14} aria-hidden />
              <input
                type="search"
                value={query}
                placeholder={t("wiki.searchPlaceholder", "Search pages and headings")}
                aria-label={t("wiki.search", "Search wiki")}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {result.pageCount === 0 ? (
              <p className={styles.noResults} role="status">
                {t("wiki.noResults", "No pages match “{{query}}”.", {
                  query: result.query,
                })}
              </p>
            ) : (
              <WikiTree
                groups={result.groups}
                selectedPageId={selectedPageId}
                activeHeading={activeHeading}
                revealHeadings={result.query.length > 0}
                onChoose={choose}
              />
            )}
          </aside>
          <main className={styles.content}>
            {activePage ? (
              <article aria-label={activePage.title} data-page={activePage.id}>
                <WikiMarkdown
                  key={activePage.id}
                  markdown={activePage.markdown}
                  onOpenSource={onOpenSource}
                />
              </article>
            ) : (
              <p className={styles.status} role="status">
                {t("wiki.pickPage", "Pick a page from the tree.")}
              </p>
            )}
          </main>
        </div>
      ) : null}
    </div>
  );
}

function WikiTree({
  groups,
  selectedPageId,
  activeHeading,
  revealHeadings,
  onChoose,
}: {
  groups: readonly WikiSearchGroup[];
  selectedPageId: string | null;
  activeHeading: string | null;
  revealHeadings: boolean;
  onChoose(pageId: string, headingId?: string): void;
}) {
  const { t } = useTranslation();
  return (
    <nav className={styles.tree} aria-label={t("wiki.tree", "Wiki pages")}>
      {groups.map(({ group, pages }) => (
        <section key={group.id} className={styles.group}>
          <h2 className={styles.groupTitle}>{group.title}</h2>
          <ul className={styles.pages}>
            {pages.map(({ page, headings }) => {
              const expanded = page.id === selectedPageId;
              return (
                <li key={page.id}>
                  <button
                    type="button"
                    className={styles.pageButton}
                    data-active={expanded || undefined}
                    aria-current={expanded ? "page" : undefined}
                    aria-expanded={
                      headings.length > 0 ? expanded || revealHeadings : undefined
                    }
                    onClick={() => onChoose(page.id)}
                  >
                    {page.title}
                  </button>
                  {headings.length > 0 && (expanded || revealHeadings) ? (
                    <ul className={styles.headings}>
                      {headings.map((heading) => {
                        const current = heading.id === activeHeading;
                        return (
                          <li key={heading.id}>
                            <button
                              type="button"
                              className={styles.headingButton}
                              data-active={current || undefined}
                              aria-current={current ? "location" : undefined}
                              onClick={() => onChoose(page.id, heading.id)}
                            >
                              {heading.text}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </nav>
  );
}
