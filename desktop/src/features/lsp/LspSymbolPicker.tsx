import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { basenameOf, fileUriToPath, formatLocationSuffix } from "./locations";
import { symbolKindLabel, type LspSymbol } from "./protocol";
import styles from "./LspOverlay.module.css";

export interface LspSymbolPickerProps {
  documentSymbols(): Promise<LspSymbol[]>;
  workspaceSymbols(query: string): Promise<LspSymbol[]>;
  onSelect(symbol: LspSymbol): void;
  onClose(): void;
  locationLabel?(symbol: LspSymbol): string;
}

type SymbolSource = "document" | "workspace";

/**
 * Symbol quick pick: document symbols from the active file and workspace
 * symbols from the server. Keyboard: ArrowUp/ArrowDown/Home/End move, Enter
 * jumps, Escape closes; the source tabs are ordinary buttons.
 */
export function LspSymbolPicker({
  documentSymbols,
  workspaceSymbols,
  onSelect,
  onClose,
  locationLabel,
}: LspSymbolPickerProps) {
  const { t } = useTranslation();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const callbacksRef = useRef({ documentSymbols, workspaceSymbols });
  callbacksRef.current = { documentSymbols, workspaceSymbols };
  const requestGeneration = useRef(0);

  const [source, setSource] = useState<SymbolSource>("document");
  const [query, setQuery] = useState("");
  const [documentItems, setDocumentItems] = useState<LspSymbol[]>([]);
  const [documentLoaded, setDocumentLoaded] = useState(false);
  const [workspaceItems, setWorkspaceItems] = useState<LspSymbol[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const loadDocumentSymbols = useCallback(() => {
    const generation = ++requestGeneration.current;
    setLoading(true);
    setError(null);
    void callbacksRef
      .current.documentSymbols()
      .then((symbols) => {
        if (generation !== requestGeneration.current) return;
        setDocumentItems(symbols);
        setDocumentLoaded(true);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (generation !== requestGeneration.current) return;
        setDocumentItems([]);
        setDocumentLoaded(true);
        setError(reason instanceof Error ? reason.message : String(reason));
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    loadDocumentSymbols();
  }, [loadDocumentSymbols]);

  useEffect(() => {
    if (source !== "workspace") return;
    const generation = ++requestGeneration.current;
    setLoading(true);
    setError(null);
    void callbacksRef
      .current.workspaceSymbols(query)
      .then((symbols) => {
        if (generation !== requestGeneration.current) return;
        setWorkspaceItems(symbols);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (generation !== requestGeneration.current) return;
        setWorkspaceItems([]);
        setError(reason instanceof Error ? reason.message : String(reason));
        setLoading(false);
      });
  }, [query, source]);

  const items = useMemo(() => {
    if (source === "workspace") return workspaceItems;
    const needle = query.trim().toLowerCase();
    if (needle === "") return documentItems;
    return documentItems.filter((symbol) =>
      [symbol.name, symbol.detail ?? "", symbol.containerName ?? ""].some(
        (value) => value.toLowerCase().includes(needle),
      ),
    );
  }, [documentItems, query, source, workspaceItems]);

  useEffect(() => {
    setActiveIndex((current) =>
      items.length === 0 ? 0 : Math.min(current, items.length - 1),
    );
  }, [items.length]);

  useEffect(() => {
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  const move = (nextIndex: number) => {
    if (items.length === 0) return;
    setActiveIndex(Math.max(0, Math.min(nextIndex, items.length - 1)));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(activeIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(activeIndex - 1);
        break;
      case "Home":
        event.preventDefault();
        move(0);
        break;
      case "End":
        event.preventDefault();
        move(items.length - 1);
        break;
      case "Enter": {
        event.preventDefault();
        const symbol = items[activeIndex];
        if (symbol) onSelect(symbol);
        break;
      }
      case "Escape":
        event.preventDefault();
        onClose();
        break;
      default:
        break;
    }
  };

  const labelFor = (symbol: LspSymbol): string => {
    if (locationLabel) return locationLabel(symbol);
    const filePath = symbol.uri.startsWith("file://")
      ? fileUriToPath(symbol.uri)
      : symbol.uri;
    return `${basenameOf(filePath)}:${formatLocationSuffix(symbol.selectionRange)}`;
  };

  const activeId =
    items.length > 0 ? `${listId}-option-${activeIndex}` : undefined;
  const emptyMessage =
    source === "workspace"
      ? query.trim() === ""
        ? t("inspector.lsp.noWorkspaceSymbols", "No workspace symbols found.")
        : t("inspector.lsp.noWorkspaceSymbolsQuery", "No workspace symbols found for “{{query}}”.", { query })
      : t("inspector.lsp.noDocumentSymbols", "No document symbols found.");

  return (
    <div className={styles.backdrop} data-lsp-overlay="symbols">
      <section
        className={styles.panel}
        aria-label={t("inspector.lsp.symbolsTitle", "Go to symbol")}
      >
        <header className={styles.header}>
          <h3>{t("inspector.lsp.symbolsTitle", "Go to symbol")}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("inspector.lsp.close", "Close")}
          >
            {t("inspector.lsp.close", "Close")}
          </button>
        </header>
        <div className={styles.tabs} role="tablist" aria-label="Symbol source">
          <button
            type="button"
            role="tab"
            aria-selected={source === "document"}
            onClick={() => {
              requestGeneration.current += 1;
              setSource("document");
              setActiveIndex(0);
              if (documentLoaded) {
                setLoading(false);
                setError(null);
              } else {
                loadDocumentSymbols();
              }
            }}
          >
            {t("inspector.lsp.documentTab", "Document")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={source === "workspace"}
            onClick={() => {
              setSource("workspace");
              setActiveIndex(0);
            }}
          >
            {t("inspector.lsp.workspaceTab", "Workspace")}
          </button>
        </div>
        <input
          ref={inputRef}
          className={styles.search}
          type="search"
          aria-label={t("inspector.lsp.filterSymbols", "Filter symbols")}
          placeholder={t("inspector.lsp.filterSymbols", "Filter symbols")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={handleKeyDown}
        />
        {loading ? (
          <p className={styles.state} role="status">
            {t("inspector.lsp.loadingSymbols", "Loading symbols…")}
          </p>
        ) : error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : items.length === 0 ? (
          <p className={styles.state} role="status">
            {emptyMessage}
          </p>
        ) : (
          <div
            ref={listRef}
            className={styles.list}
            role="listbox"
            aria-label={t("inspector.lsp.symbolsList", "Symbols")}
            aria-activedescendant={activeId}
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                move(activeIndex + 1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                move(activeIndex - 1);
              } else if (event.key === "Enter") {
                event.preventDefault();
                const symbol = items[activeIndex];
                if (symbol) onSelect(symbol);
              } else if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
          >
            {items.map((symbol, index) => (
              <button
                key={`${symbol.uri}:${symbol.name}:${symbol.selectionRange.start.line}:${index}`}
                ref={(element) => {
                  optionRefs.current[index] = element;
                }}
                id={`${listId}-option-${index}`}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={styles.option}
                onClick={() => onSelect(symbol)}
              >
                <span
                  className={styles.optionMain}
                  style={{ paddingLeft: `${symbol.depth * 10}px` }}
                >
                  <span>{symbolKindLabel(symbol.kind)}</span>
                  <strong>{symbol.name}</strong>
                  {symbol.containerName ? (
                    <span>{symbol.containerName}</span>
                  ) : null}
                </span>
                <span className={styles.optionMeta} title={symbol.uri}>
                  {labelFor(symbol)}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
