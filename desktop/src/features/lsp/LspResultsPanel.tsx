import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { basenameOf, formatLocationSuffix } from "./locations";
import type { Range } from "./protocol";
import styles from "./LspOverlay.module.css";

export interface LspLocationItem {
  path: string;
  range: Range;
  label?: string;
  detail?: string;
}

interface LspResultsPanelProps {
  title: string;
  items: LspLocationItem[];
  loading: boolean;
  error: string | null;
  emptyMessage: string;
  onSelect(item: LspLocationItem): void;
  onClose(): void;
}

/**
 * Overlay list for references (and any other location result set). Keyboard:
 * ArrowUp/ArrowDown/Home/End move the active row, Enter jumps, Escape closes.
 */
export function LspResultsPanel({
  title,
  items,
  loading,
  error,
  emptyMessage,
  onSelect,
  onClose,
}: LspResultsPanelProps) {
  const { t } = useTranslation();
  const listId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    setActiveIndex((current) =>
      items.length === 0 ? 0 : Math.min(current, items.length - 1),
    );
  }, [items.length]);

  useEffect(() => {
    listRef.current?.focus();
  }, []);

  useEffect(() => {
    optionRefs.current[activeIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [activeIndex]);

  const move = (nextIndex: number) => {
    if (items.length === 0) return;
    setActiveIndex(Math.max(0, Math.min(nextIndex, items.length - 1)));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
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
        const item = items[activeIndex];
        if (item) onSelect(item);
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

  const activeId =
    items.length > 0 ? `${listId}-option-${activeIndex}` : undefined;

  return (
    <div className={styles.backdrop} data-lsp-overlay="references">
      <section className={styles.panel} aria-label={title}>
        <header className={styles.header}>
          <h3>{title}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("inspector.lsp.close", "Close")}
          >
            {t("inspector.lsp.close", "Close")}
          </button>
        </header>
        {loading ? (
          <p className={styles.state} role="status">
            {t("inspector.lsp.searching", "Searching…")}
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
            aria-label={title}
            aria-activedescendant={activeId}
            tabIndex={0}
            onKeyDown={handleKeyDown}
          >
            {items.map((item, index) => {
              const locationLabel = `${basenameOf(item.path)}:${formatLocationSuffix(item.range)}`;
              return (
                <button
                  key={`${item.path}:${item.range.start.line}:${item.range.start.character}:${index}`}
                  ref={(element) => {
                    optionRefs.current[index] = element;
                  }}
                  id={`${listId}-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={styles.option}
                  onClick={() => onSelect(item)}
                >
                  <span className={styles.optionMain}>
                    <strong>{item.label ?? locationLabel}</strong>
                    {item.detail ? <span>{item.detail}</span> : null}
                  </span>
                  <span className={styles.optionMeta} title={item.path}>
                    {item.path}:{formatLocationSuffix(item.range)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
