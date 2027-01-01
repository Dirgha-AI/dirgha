import { Plus } from "lucide-react";
import { useMemo, useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { parseChord } from "../../app/settings/chords";
import { nextTabIndex } from "../../components/rovingTabs";
import { effectiveChord } from "../../app/settings/keybindings";
import { isMacPlatform } from "../../platform/modKey";
import type { Thread } from "../../generated/app-server";
import styles from "./TabStrip.module.css";

/**
 * Translate the bound new-Session chord into the ARIA `aria-keyshortcuts`
 * syntax (`Control+N`; `Meta+N` on macOS). Returns undefined when the command
 * has no valid binding, so an attribute is never invented.
 */
function ariaShortcutFor(commandId: string): string | undefined {
  const text = effectiveChord(commandId);
  const chord = text ? parseChord(text) : null;
  if (!chord) return undefined;
  const mac = isMacPlatform();
  const modifiers = new Set<string>();
  if (chord.mod) modifiers.add(mac ? "Meta" : "Control");
  if (chord.ctrl) modifiers.add("Control");
  if (chord.meta) modifiers.add("Meta");
  if (chord.alt) modifiers.add("Alt");
  if (chord.shift) modifiers.add("Shift");
  return [...modifiers, chord.key].join("+");
}

interface TabStripProps {
  threads: readonly Thread[];
  selectedThreadId: string | null;
  busy: boolean;
  onSelectThread(threadId: string): void;
  onCreateThread?(): void;
}

/**
 * The Capy-style tab strip over the thread pane (T-235): one tab per Session
 * of the open project, newest first (the sidebar's order), each carrying the
 * same status dot SessionRow paints — the tab is chrome, the dot is the
 * Session's live state. Renders nothing when the project has no Sessions.
 */
export function TabStrip({
  threads,
  selectedThreadId,
  busy,
  onSelectThread,
  onCreateThread,
}: TabStripProps) {
  const { t } = useTranslation();
  const newSessionShortcut = ariaShortcutFor("action.new-thread");
  const visible = useMemo(
    () =>
      [...threads]
        .filter((thread) => !thread.archivedAt)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
    [threads],
  );
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = nextTabIndex(event.key, index, visible.length);
    if (next === null) return;
    event.preventDefault();
    const target = visible[next];
    if (!target) return;
    onSelectThread(target.id);
    tabRefs.current[next]?.focus();
  };
  if (visible.length === 0) return null;

  return (
    <div className={styles.strip} aria-busy={busy}>
      <div
        className={styles.tabs}
        role="tablist"
        aria-label={t("shell.tabs.label", "Open Sessions")}
        aria-busy={busy}
      >
        {visible.map((thread, index) => {
          const active = thread.id === selectedThreadId;
          return (
            <button
              key={thread.id}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              data-active={active || undefined}
              className={styles.tab}
              title={`${thread.title}\n${thread.workspacePath}`}
              disabled={busy}
              onClick={() => onSelectThread(thread.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              <span
                className={styles.dot}
                data-status={thread.status}
                aria-label={t(
                  `session.status.${thread.status}`,
                  thread.status,
                )}
              />
              <span className={styles.title}>{thread.title}</span>
            </button>
          );
        })}
      </div>
      {onCreateThread ? (
        <button
          type="button"
          className={styles.newTab}
          onClick={onCreateThread}
          disabled={busy}
          aria-label={t("shell.tabs.newTab", "New tab")}
          aria-keyshortcuts={newSessionShortcut}
          title={t("shell.tabs.newSession", "New Session")}
        >
          <Plus size={14} />
        </button>
      ) : null}
    </div>
  );
}
