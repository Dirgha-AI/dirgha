/**
 * Scope selector: organization → project → workspace, for the sidebar.
 *
 * It is deliberately not a data surface. It reads one catalog (organization
 * and workspaces, through the injected client), takes projects from the shell
 * it sits in, and remembers the selection per workspace in the machine-local
 * settings store. When no control plane answers, it says which of the three
 * levels it cannot fill and still lets the local project switch.
 *
 * Keyboard: the trigger opens with Enter/Space; inside, Arrow keys move within
 * a level and Left/Right move between levels, Home/End jump, Enter chooses and
 * Escape closes back onto the trigger.
 */

import { ChevronDown, RefreshCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { NARROW_LAYOUT } from "../../app/layout";
import { useMediaQuery } from "../../app/useMediaQuery";
import type { Project } from "../../generated/app-server";
import type { ControlPlaneConnection } from "../controlplane/controlPlaneConnection";
import { ScopeLevelList } from "./ScopeLevelList";
import { createControlPlaneScopeClient, type ScopeClient } from "./scopeClient";
import {
  SCOPE_LEVELS,
  scopeSummary,
  type ScopeLevel,
} from "./scopeContract";
import {
  emptyFor,
  levelLabelFor,
  noticeFor,
  phaseLabelFor,
} from "./scopeLabels";
import type { ScopeSettingsStorage } from "./scopeSettings";
import { useScopeCatalog } from "./useScopeCatalog";
import { useScopeSelection } from "./useScopeSelection";
import {
  controlPlaneWorkspaceStore,
  type ScopeWorkspaceStore,
} from "./scopeWorkspaceStore";
import styles from "./ScopeSelector.module.css";

interface ActiveOption {
  level: ScopeLevel;
  index: number;
}

export interface ScopeSelectorProps {
  projects: Project[];
  selectedProjectId: string | null;
  onSelectProject(projectId: string): void;
  /** Injected catalog source; production passes nothing and gets the
   * control-plane-backed client. */
  client?: ScopeClient;
  /** The connection the default client reads; defaults to the saved one. */
  connection?: ControlPlaneConnection;
  /** The settings store; defaults to the webview's local storage. */
  storage?: ScopeSettingsStorage | null;
  /** Where a workspace choice is written; defaults to the saved connection. */
  workspaceStore?: ScopeWorkspaceStore;
}

function optionIndex(options: { id: string }[], id: string | null): number {
  const index = options.findIndex((option) => option.id === id);
  return index >= 0 ? index : 0;
}

function step(index: number, delta: number, length: number): number {
  if (length === 0) return 0;
  return (index + delta + length) % length;
}

export function ScopeSelector({
  projects,
  selectedProjectId,
  onSelectProject,
  client,
  connection,
  storage,
  workspaceStore = controlPlaneWorkspaceStore,
}: ScopeSelectorProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery(NARROW_LAYOUT);
  // Read once: the connection identifies the account and the starting
  // workspace; a later token change must not rebuild the catalog mid-session.
  const [initialConnection] = useState<ControlPlaneConnection | undefined>(
    () => connection,
  );
  const defaultClient = useMemo(
    () => createControlPlaneScopeClient({ connection: initialConnection }),
    [initialConnection],
  );
  const catalog = useScopeCatalog(client ?? defaultClient);
  const scope = useScopeSelection({
    projects,
    selectedProjectId,
    onSelectProject,
    catalog,
    storage,
    workspaceStore,
  });

  const [open, setOpen] = useState(false);
  const [panelPosition, setPanelPosition] = useState({ left: 8, top: 44 });
  const [active, setActive] = useState<ActiveOption>({ level: "project", index: 0 });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef(new Map<string, HTMLButtonElement | null>());

  const summary = scopeSummary(
    scope.selection,
    scope.organizations,
    projects,
    scope.workspaces,
  );
  const phaseLabel = phaseLabelFor(catalog.phase, t);
  const notice = noticeFor(catalog.phase, catalog.error, scope.workspaces.length, t);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const openPanel = useCallback(() => {
    // The sidebar clips its own overflow, so the panel is fixed to the
    // viewport from the trigger's rectangle rather than nested inside it.
    const rect = triggerRef.current?.getBoundingClientRect();
    const viewport = typeof window === "undefined" ? 1024 : window.innerWidth;
    const width = Math.min(380, Math.max(240, viewport - 16));
    setPanelPosition({
      left: Math.max(8, Math.min(rect?.left ?? 8, viewport - width - 8)),
      top: (rect?.bottom ?? 40) + 6,
    });
    setActive({
      level: "project",
      index: optionIndex(scope.optionsFor("project"), selectedProjectId),
    });
    setOpen(true);
  }, [scope, selectedProjectId]);

  // Focus the active option whenever it moves, so the keyboard's position is
  // also the visible focus ring.
  useEffect(() => {
    if (!open) return;
    optionRefs.current.get(`${active.level}:${active.index}`)?.focus();
  }, [active, open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const choose = useCallback(
    (level: ScopeLevel, optionId: string) => {
      if (level === "organization") scope.chooseOrganization(optionId);
      else if (level === "project") scope.chooseProject(optionId);
      else scope.chooseWorkspace(optionId);
      close();
    },
    [scope, close],
  );

  const moveWithin = useCallback(
    (delta: number) => {
      const options = scope.optionsFor(active.level);
      if (options.length === 0) return;
      setActive((current) => ({
        ...current,
        index: step(current.index, delta, options.length),
      }));
    },
    [active.level, scope],
  );

  const moveLevel = useCallback(
    (delta: number) => {
      const populated = SCOPE_LEVELS.filter(
        (level) => scope.optionsFor(level).length > 0,
      );
      if (populated.length === 0) return;
      const currentAt = populated.indexOf(active.level);
      const nextLevel =
        currentAt < 0
          ? populated[0]
          : populated[step(currentAt, delta, populated.length)];
      setActive({
        level: nextLevel,
        index: optionIndex(scope.optionsFor(nextLevel), scope.selectedIdFor(nextLevel)),
      });
    },
    [active.level, scope],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        moveWithin(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        moveLevel(event.key === "ArrowRight" ? 1 : -1);
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const options = scope.optionsFor(active.level);
        if (options.length === 0) return;
        setActive((current) => ({
          ...current,
          index: event.key === "Home" ? 0 : options.length - 1,
        }));
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        const option = scope.optionsFor(active.level)[active.index];
        if (option) choose(active.level, option.id);
      }
    },
    [active, choose, close, moveLevel, moveWithin, scope],
  );

  const registerOption = useCallback(
    (level: ScopeLevel, index: number, node: HTMLButtonElement | null) => {
      const key = `${level}:${index}`;
      if (node) optionRefs.current.set(key, node);
      else optionRefs.current.delete(key);
    },
    [],
  );

  const renderLevel = (level: ScopeLevel) => {
    const options = scope.optionsFor(level);
    const selectedId = scope.selectedIdFor(level);
    // One tabbable option per list: the active one in the focused level, the
    // selected one elsewhere.
    const tabbableIndex =
      active.level === level
        ? active.index
        : Math.max(0, options.findIndex((option) => option.id === selectedId));
    return (
      <ScopeLevelList
        key={level}
        level={level}
        label={levelLabelFor(level, t)}
        options={options}
        selectedId={selectedId}
        activeIndex={options.length === 0 ? null : tabbableIndex}
        emptyText={emptyFor(level, catalog.phase, t)}
        onChoose={choose}
        registerOption={registerOption}
      />
    );
  };

  return (
    <div className={styles.root} data-phase={catalog.phase}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("scope.trigger", "Scope: {{scope}}", { scope: summary })}
        onClick={() => (open ? setOpen(false) : openPanel())}
      >
        <span className={styles.dot} data-phase={catalog.phase} aria-hidden="true" />
        <span className={styles.triggerText}>{summary}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <span className={styles.srOnly} role="status">
        {phaseLabel}
      </span>

      {open ? (
        <div
          ref={panelRef}
          className={styles.panel}
          role="dialog"
          aria-label={t("scope.panel", "Choose scope")}
          data-layout={compact ? "compact" : "wide"}
          style={{ left: panelPosition.left, top: panelPosition.top }}
          onKeyDown={onKeyDown}
        >
          <header className={styles.panelHeader}>
            <div>
              <strong>{t("scope.title", "Scope")}</strong>
              <span className={styles.phase} data-phase={catalog.phase}>
                {phaseLabel}
              </span>
            </div>
            <button
              type="button"
              className={styles.close}
              onClick={close}
              aria-label={t("scope.close", "Close scope selector")}
            >
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          </header>

          <div className={styles.levels}>{SCOPE_LEVELS.map(renderLevel)}</div>

          {notice ? (
            <div className={styles.notice} data-phase={catalog.phase} role="status">
              <strong>{notice.title}</strong>
              <p>{notice.body}</p>
              {notice.canRetry ? (
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={catalog.refresh}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  {t("scope.retry", "Retry")}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
