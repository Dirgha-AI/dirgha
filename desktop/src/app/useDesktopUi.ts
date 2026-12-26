import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { confirmAction } from "../platform/confirmAction";
import type { SettingsSectionId } from "../features/settings/settingsSections";
import {
  defaultMarketplaceRoute,
  type MarketplaceRoute,
} from "../features/marketplace/routes";

export type DesktopDestination =
  | "threads"
  | "automations"
  | "skills"
  | "plugins"
  | "extensions"
  | "mcp"
  | "agents"
  | "tasks"
  | "wiki"
  | "science"
  | "control-plane"
  | "enterprise"
  | "evidence"
  | "marketplace"
  | "issues"
  | "notifications"
  | "lanes";
export type DesktopInspectorTab =
  | "changes"
  | "files"
  | "verify"
  | "artifacts"
  | "browser"
  | "computer"
  | "tests"
  | "checkpoints"
  | "terminal"
  | "details"
  | "git";
/** The right side pane's own tabs (T-236); Overview hosts the inspector. */
export type DesktopSidePaneTab = "overview" | "issues" | "file";

export interface DesktopUiState {
  destination: DesktopDestination;
  /** The active Marketplace sub-view and detail target (deep-linkable). */
  marketplaceRoute: MarketplaceRoute;
  sessionQuery: string;
  inspectorOpen: boolean;
  inspectorTab: DesktopInspectorTab;
  sidePaneTab: DesktopSidePaneTab;
  inspectorDirty: boolean;
  /** The settings dialog overlays the current destination (dsh style). */
  settingsOpen: boolean;
  settingsInitialSection: SettingsSectionId | undefined;
  /** The navigation pane is collapsed (Capy-style pane chrome, T-235). */
  sidebarCollapsed: boolean;
  /** The thread pane is expanded over the review pane. */
  threadExpanded: boolean;
}

export interface DesktopUiController extends DesktopUiState {
  setDestination(destination: DesktopDestination): void;
  navigateTo(destination: DesktopDestination): Promise<boolean>;
  openMarketplace(route?: MarketplaceRoute): Promise<boolean>;
  setMarketplaceRoute(route: MarketplaceRoute): void;
  setSessionQuery(query: string): void;
  openSettings(section?: SettingsSectionId): void;
  closeSettings(): void;
  openInspector(tab?: DesktopInspectorTab): void;
  closeInspector(): Promise<void>;
  toggleInspector(): Promise<void>;
  toggleSidebar(): void;
  toggleThreadExpanded(): void;
  setInspectorTab(tab: DesktopInspectorTab): void;
  setSidePaneTab(tab: DesktopSidePaneTab): void;
  setInspectorDirty(dirty: boolean): void;
  confirmDiscardInspectorDraft(): Promise<boolean>;
}

export function useDesktopUi(): DesktopUiController {
  const { t } = useTranslation();
  const [destination, setDestination] = useState<DesktopDestination>("threads");
  const [marketplaceRoute, setMarketplaceRouteState] = useState<MarketplaceRoute>(
    defaultMarketplaceRoute,
  );
  const [sessionQuery, setSessionQuery] = useState("");
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] =
    useState<DesktopInspectorTab>("changes");
  const [sidePaneTab, setSidePaneTab] =
    useState<DesktopSidePaneTab>("overview");
  const [inspectorDirty, setInspectorDirty] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionId | undefined>();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [threadExpanded, setThreadExpanded] = useState(false);
  const openSettings = useCallback((section?: SettingsSectionId) => {
    setSettingsInitialSection(section);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  const confirmDiscardInspectorDraft = useCallback(async () => {
    if (
      inspectorDirty &&
      !(await confirmAction(
        t(
          "confirm.discardDraft.continue",
          "Discard the unsaved editor draft and continue? Your edits cannot be recovered.",
        ),
        {
          confirmLabel: t("confirm.discardDraft.confirm", "Discard draft"),
        },
      ))
    ) {
      return false;
    }
    setInspectorDirty(false);
    return true;
  }, [inspectorDirty, t]);
  const navigateTo = useCallback(
    async (nextDestination: DesktopDestination) => {
      if (!(await confirmDiscardInspectorDraft())) return false;
      setDestination(nextDestination);
      if (nextDestination !== "threads") {
        setInspectorOpen(false);
        // The pane chrome lives in the threads view; leaving it restores the
        // ordinary layout so a collapsed sidebar can never strand the user
        // in a management destination with no navigation back.
        setSidebarCollapsed(false);
        setThreadExpanded(false);
        setSidePaneTab("overview");
      }
      return true;
    },
    [confirmDiscardInspectorDraft],
  );

  const setMarketplaceRoute = useCallback((route: MarketplaceRoute) => {
    setMarketplaceRouteState(route);
  }, []);

  const openMarketplace = useCallback(
    async (route?: MarketplaceRoute) => {
      if (!(await confirmDiscardInspectorDraft())) return false;
      if (route) setMarketplaceRouteState(route);
      setDestination("marketplace");
      setInspectorOpen(false);
      setSidebarCollapsed(false);
      setThreadExpanded(false);
      setSidePaneTab("overview");
      return true;
    },
    [confirmDiscardInspectorDraft],
  );

  const openInspector = useCallback((tab?: DesktopInspectorTab) => {
    if (tab) setInspectorTab(tab);
    setInspectorOpen(true);
  }, []);
  const closeInspector = useCallback(async () => {
    if (await confirmDiscardInspectorDraft()) setInspectorOpen(false);
  }, [confirmDiscardInspectorDraft]);
  const toggleInspector = useCallback(async () => {
    if (inspectorOpen) {
      if (await confirmDiscardInspectorDraft()) setInspectorOpen(false);
      return;
    }
    setInspectorOpen(true);
  }, [confirmDiscardInspectorDraft, inspectorOpen]);

  const toggleSidebar = useCallback(
    () => setSidebarCollapsed((current) => !current),
    [],
  );
  const toggleThreadExpanded = useCallback(
    () => setThreadExpanded((current) => !current),
    [],
  );

  return useMemo(
    () => ({
      destination,
      marketplaceRoute,
      sessionQuery,
      inspectorOpen,
      inspectorTab,
      sidePaneTab,
      inspectorDirty,
      settingsOpen,
      settingsInitialSection,
      sidebarCollapsed,
      threadExpanded,
      setDestination,
      navigateTo,
      openMarketplace,
      setMarketplaceRoute,
      setSessionQuery,
      openSettings,
      closeSettings,
      openInspector,
      closeInspector,
      toggleInspector,
      toggleSidebar,
      toggleThreadExpanded,
      setInspectorTab,
      setSidePaneTab,
      setInspectorDirty,
      confirmDiscardInspectorDraft,
    }),
    [
      closeInspector,
      closeSettings,
      destination,
      inspectorOpen,
      inspectorTab,
      sidePaneTab,
      inspectorDirty,
      marketplaceRoute,
      navigateTo,
      openMarketplace,
      openInspector,
      openSettings,
      sessionQuery,
      setMarketplaceRoute,
      settingsOpen,
      settingsInitialSection,
      sidebarCollapsed,
      threadExpanded,
      toggleInspector,
      toggleSidebar,
      toggleThreadExpanded,
      confirmDiscardInspectorDraft,
    ],
  );
}
