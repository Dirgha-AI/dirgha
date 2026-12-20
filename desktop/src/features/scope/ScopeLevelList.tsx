/**
 * One level of the scope popover: a labelled listbox with roving focus.
 *
 * Options are real buttons so pointer and assistive technology agree on what
 * is clickable; the parent owns the active index and moves focus, this file
 * only paints state. An empty level prints why it is empty rather than
 * rendering a blank column.
 */

import { Check } from "lucide-react";

import type { ScopeLevel, ScopeOptionLike } from "./scopeContract";
import styles from "./ScopeSelector.module.css";

export interface ScopeLevelListProps {
  level: ScopeLevel;
  label: string;
  options: ScopeOptionLike[];
  selectedId: string | null;
  activeIndex: number | null;
  emptyText: string;
  onChoose(level: ScopeLevel, optionId: string): void;
  registerOption(level: ScopeLevel, index: number, node: HTMLButtonElement | null): void;
}

export function ScopeLevelList({
  level,
  label,
  options,
  selectedId,
  activeIndex,
  emptyText,
  onChoose,
  registerOption,
}: ScopeLevelListProps) {
  return (
    <section className={styles.level} data-level={level}>
      <h3 className={styles.levelLabel}>{label}</h3>
      <div
        className={styles.options}
        role="listbox"
        aria-label={label}
        aria-orientation="vertical"
      >
        {options.length === 0 ? (
          <p className={styles.empty}>{emptyText}</p>
        ) : (
          options.map((option, index) => {
            const isSelected = option.id === selectedId;
            const isActive = activeIndex === index;
            return (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                tabIndex={isActive ? 0 : -1}
                data-selected={isSelected || undefined}
                data-active={isActive || undefined}
                className={styles.option}
                ref={(node) => registerOption(level, index, node)}
                onClick={() => onChoose(level, option.id)}
              >
                <span className={styles.optionText}>
                  <span className={styles.optionLabel}>{option.label}</span>
                  {option.detail ? (
                    <span className={styles.optionDetail}>{option.detail}</span>
                  ) : null}
                </span>
                {isSelected ? <Check size={14} aria-hidden="true" /> : null}
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
