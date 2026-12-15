import {
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { useTranslation } from "react-i18next";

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
