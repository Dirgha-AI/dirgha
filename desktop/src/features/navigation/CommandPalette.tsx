/**
 * Desktop command palette (⌘K / Ctrl+K).
 *
 * Uses cmdk (MIT) for filtering + keyboard listbox behaviour and the app's
 * existing Dialog primitive for focus trap, Escape-stack handling and focus
 * restoration. cmdk stays unstyled; the visuals consume the shared desktop
 * warm-mono tokens.
 */
import { Command } from "cmdk";
import { Search } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import type { DesktopDestination } from "../../app/useDesktopUi";
import { Dialog } from "../../components/Dialog";
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from "../settings/settingsSections";
import styles from "./CommandPalette.module.css";

interface DestinationEntry {
  id: DesktopDestination;
  labelKey: string;
  label: string;
  hint: string;
}

const DESTINATIONS: readonly DestinationEntry[] = [
  { id: "threads", labelKey: "sidebar.threads", label: "Threads", hint: "Sessions" },
  { id: "automations", labelKey: "sidebar.automations", label: "Automations", hint: "Routines" },
  { id: "skills", labelKey: "sidebar.skills", label: "Skills", hint: "Reusable capabilities" },
  { id: "plugins", labelKey: "sidebar.plugins", label: "Plugins", hint: "Extensions" },
  { id: "mcp", labelKey: "sidebar.mcp", label: "MCP", hint: "Servers & tools" },
  { id: "agents", labelKey: "sidebar.agents", label: "Agents", hint: "Avatars & teams" },
  { id: "science", labelKey: "sidebar.science", label: "Science", hint: "Workbench" },
  { id: "control-plane", labelKey: "sidebar.controlPlane", label: "Control Plane", hint: "Workspace API" },
  { id: "enterprise", labelKey: "sidebar.enterprise", label: "Enterprise", hint: "Identity, policy, members, billing, audit" },
  { id: "evidence", labelKey: "sidebar.evidence", label: "Evidence", hint: "Receipts & bundles" },
  { id: "issues", labelKey: "sidebar.issues", label: "Issues", hint: "Workspace findings" },
];

export function isCommandPaletteShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">,
): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.key.toLowerCase() === "k"
  );
}

export interface CommandPaletteProps {
  open: boolean;
  onClose(): void;
  onNavigate(destination: DesktopDestination): void;
  onOpenSettings(section?: SettingsSectionId): void;
  onCreateThread?(): void;
}

export function CommandPalette({
  open,
  onClose,
  onNavigate,
  onOpenSettings,
  onCreateThread,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const settingsItems = useMemo(
    () => SETTINGS_SECTIONS.filter((section) => section.availability === "available"),
    [],
  );
  if (!open) return null;

  return (
    <Dialog
      label={t("commandPalette.label", "Command palette")}
      className={styles.palette}
      backdropClassName={styles.backdrop}
      closeOnBackdrop
      onClose={onClose}
    >
      <Command className={styles.command} label={t("commandPalette.label", "Command palette")}>
        <div className={styles.searchRow}>
          <Search size={16} aria-hidden="true" />
          <Command.Input
            autoFocus
            className={styles.input}
            placeholder={t(
              "commandPalette.placeholder",
              "Jump to a destination or setting…",
            )}
            aria-label={t("commandPalette.search", "Search commands")}
          />
        </div>
        <Command.List className={styles.list}>
          <Command.Empty className={styles.empty}>
            {t("commandPalette.empty", "No matching commands.")}
          </Command.Empty>

          <Command.Group
            heading={t("commandPalette.group.navigate", "Navigate")}
            className={styles.group}
          >
            {DESTINATIONS.map((destination) => (
              <Command.Item
                key={destination.id}
                value={`${t(destination.labelKey, destination.label)} ${destination.hint}`}
                className={styles.item}
                onSelect={() => {
                  onNavigate(destination.id);
                  onClose();
                }}
              >
                <span>{t(destination.labelKey, destination.label)}</span>
                <span className={styles.hint}>{destination.hint}</span>
              </Command.Item>
            ))}
          </Command.Group>

          <Command.Group
            heading={t("commandPalette.group.settings", "Settings")}
            className={styles.group}
          >
            {settingsItems.map((section) => (
              <Command.Item
                key={section.id}
                value={`${t(section.labelKey, section.label)} settings`}
                className={styles.item}
                onSelect={() => {
                  onOpenSettings(section.id);
                  onClose();
                }}
              >
                <span>{t(section.labelKey, section.label)}</span>
                <span className={styles.hint}>{t("commandPalette.settingsHint", "Settings")}</span>
              </Command.Item>
            ))}
          </Command.Group>

          {onCreateThread ? (
            <Command.Group
              heading={t("commandPalette.group.actions", "Actions")}
              className={styles.group}
            >
              <Command.Item
                value={`${t("commandPalette.newThread", "New thread")} create session`}
                className={styles.item}
                onSelect={() => {
                  onCreateThread();
                  onClose();
                }}
              >
                <span>{t("commandPalette.newThread", "New thread")}</span>
                <span className={styles.hint}>{t("commandPalette.actionHint", "Action")}</span>
              </Command.Item>
            </Command.Group>
          ) : null}
        </Command.List>
        <div className={styles.footer}>
          <span>↑↓ navigate</span>
          <span>↵ select</span>
          <span>esc close</span>
        </div>
      </Command>
    </Dialog>
  );
}
