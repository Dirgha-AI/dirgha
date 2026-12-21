import {
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { parseChord } from "../../app/settings/chords";
import { effectiveChord } from "../../app/settings/keybindings";
import { isMacPlatform } from "../../platform/modKey";
import styles from "./PaneControls.module.css";

interface PaneControlsProps {
  sidebarCollapsed: boolean;
  onToggleSidebar(): void;
  threadExpanded: boolean;
  onToggleThreadExpanded(): void;
  /** The narrow drawer replaces the sidebar pane, so there is nothing to collapse. */
  canToggleSidebar?: boolean;
}

/**
 * Translate the bound pane-toggle chord into the ARIA `aria-keyshortcuts`
 * syntax (`Control+B`; `Meta+B` on macOS). Returns undefined when the command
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

/**
 * Pane expand/collapse for the threads view (T-235): collapse the navigation
 * pane away, or expand the thread pane over the review pane. The pressed
 * state is the pane's current arrangement, so the controls read as toggles.
 */
export function PaneControls({
  sidebarCollapsed,
  onToggleSidebar,
  threadExpanded,
  onToggleThreadExpanded,
  canToggleSidebar = true,
}: PaneControlsProps) {
  const { t } = useTranslation();
  const sidebarShortcut = ariaShortcutFor("view.toggle-sidebar");
  return (
    <div
      className={styles.controls}
      role="group"
      aria-label={t("shell.panes.label", "Pane layout")}
    >
      {canToggleSidebar ? (
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-pressed={sidebarCollapsed}
          aria-keyshortcuts={sidebarShortcut}
          aria-label={t(
            sidebarCollapsed
              ? "shell.panes.expandSidebar"
              : "shell.panes.collapseSidebar",
            sidebarCollapsed ? "Expand navigation pane" : "Collapse navigation pane",
          )}
          title={t(
            sidebarCollapsed
              ? "shell.panes.expandSidebar"
              : "shell.panes.collapseSidebar",
            sidebarCollapsed ? "Expand navigation pane" : "Collapse navigation pane",
          )}
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen size={15} />
          ) : (
            <PanelLeftClose size={15} />
          )}
        </button>
      ) : null}
      <button
        type="button"
        onClick={onToggleThreadExpanded}
        aria-pressed={threadExpanded}
        aria-label={t(
          threadExpanded
            ? "shell.panes.restoreThread"
            : "shell.panes.expandThread",
          threadExpanded ? "Restore thread pane" : "Expand thread pane",
        )}
        title={t(
          threadExpanded
            ? "shell.panes.restoreThread"
            : "shell.panes.expandThread",
          threadExpanded ? "Restore thread pane" : "Expand thread pane",
        )}
      >
        {threadExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
      </button>
    </div>
  );
}
