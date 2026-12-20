/**
 * Bind this window's shell to its persisted target (DESK-27 follow-up).
 *
 * On launch the window reads the snapshot entry for its own host label and
 * opens that Session or file; a missing, corrupt or unopenable target falls
 * back to home. Once hydrated, switching Session or file inside the window
 * writes the new target back so the next launch reopens the last thing shown.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { DesktopUiController } from "../../app/useDesktopUi";
import type { WorkspaceController } from "../../app/workspace/types";
import type { WindowPlatform } from "../../app/window/platform";
import {
  HOME_TARGET,
  targetKey,
  type WindowTarget,
} from "../../app/window/targets";
import {
  hydrateWindowTarget,
  persistWindowTarget,
  type TargetHydration,
} from "../../app/window/targetHydration";
import type { StateStore } from "../../app/window/types";
import { windowPlatform, windowStore } from "./useWindowLifecycle";

type WindowController = Pick<
  WorkspaceController,
  "state" | "selectedThread" | "selectThread"
>;
type WindowUi = Pick<DesktopUiController, "destination" | "navigateTo" | "openInspector">;

export interface WindowTargetHydrationOptions {
  controller: WindowController;
  ui: WindowUi;
  /** Injectable platform/store for tests; the app shares the window singleton. */
  platform?: WindowPlatform;
  store?: StateStore;
  label?: string;
  now?: () => string;
  /** Check that a file target can still be read in the selected workspace. */
  verifyFile?: (path: string, threadId: string) => Promise<boolean>;
}

export interface WindowTargetHydrationView {
  hydrated: boolean;
  report: TargetHydration | null;
  /** File path to open in the inspector workbench after hydration. */
  launchFile: string | null;
  activeTarget: WindowTarget | null;
  /** Called by the workbench when the active editor file changes. */
  recognizeActiveFile(path: string | null): void;
}

export function useWindowTargetHydration(
  options: WindowTargetHydrationOptions,
): WindowTargetHydrationView {
  const { controller, ui } = options;
  const platformRef = useRef(options.platform ?? windowPlatform());
  const storeRef = useRef(options.store ?? windowStore());
  const nowRef = useRef(options.now ?? (() => new Date().toISOString()));
  const verifyFileRef = useRef(options.verifyFile);
  verifyFileRef.current = options.verifyFile;
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const uiRef = useRef(ui);
  uiRef.current = ui;

  const [report, setReport] = useState<TargetHydration | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [launchFile, setLaunchFile] = useState<string | null>(null);
  const [activeTarget, setActiveTarget] = useState<WindowTarget | null>(null);

  const labelRef = useRef<string | null>(null);
  const targetRef = useRef<WindowTarget | null>(null);
  const hydratedRef = useRef(false);
  const attemptedRef = useRef(false);
  const lastThreadRef = useRef<string | null>(null);

  const persist = useCallback((target: WindowTarget) => {
    targetRef.current = target;
    setActiveTarget(target);
    const label = labelRef.current;
    if (!label) return;
    persistWindowTarget(storeRef.current, label, target, {
      now: nowRef.current,
    });
  }, []);

  // 1. Read the persisted target for this window label once at launch.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await hydrateWindowTarget(
        storeRef.current,
        platformRef.current,
        options.label,
      );
      if (cancelled) return;
      labelRef.current = result.label;
      targetRef.current = result.target;
      setReport(result);
      setActiveTarget(result.target);
      if (result.target.kind === "home") {
        hydratedRef.current = true;
        lastThreadRef.current = controllerRef.current.state.selectedThreadId;
        setHydrated(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // The launch target is read once; label/platform/store are fixed refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fallbackHome = useCallback(() => {
    attemptedRef.current = true;
    hydratedRef.current = true;
    persist(HOME_TARGET);
    setLaunchFile(null);
    lastThreadRef.current = controllerRef.current.state.selectedThreadId;
    setHydrated(true);
  }, [persist]);

  // 2. Hydrate the shell once the runtime and initial selection have loaded.
  const state = controller.state;
  const runtimeFailed =
    state.runtime.phase === "stopped" || state.runtime.phase === "crashed";
  const settled =
    runtimeFailed ||
    (state.runtime.phase === "ready" &&
      (state.settings !== null ||
        (state.error !== null && !state.busy && state.projects.length === 0)));

  useEffect(() => {
    if (!report || hydratedRef.current || report.target.kind === "home") return;
    if (!settled || attemptedRef.current) return;
    attemptedRef.current = true;
    const target = report.target;

    const hydrate = async (): Promise<void> => {
      if (runtimeFailed) {
        fallbackHome();
        return;
      }
      if (target.kind === "session") {
        const thread = state.threads.find((candidate) => candidate.id === target.id);
        if (!thread) {
          fallbackHome();
          return;
        }
        lastThreadRef.current = target.id;
        if (state.selectedThreadId !== target.id) {
          try {
            await controllerRef.current.selectThread(target.id);
          } catch {
            fallbackHome();
            return;
          }
        }
        if (uiRef.current.destination !== "threads") {
          await uiRef.current.navigateTo("threads").catch(() => false);
        }
        hydratedRef.current = true;
        setHydrated(true);
        return;
      }

      const thread = controllerRef.current.selectedThread;
      if (!thread) {
        fallbackHome();
        return;
      }
      let readable = true;
      if (verifyFileRef.current) {
        try {
          readable = await verifyFileRef.current(target.path, thread.id);
        } catch {
          readable = false;
        }
      }
      if (!readable) {
        fallbackHome();
        return;
      }
      if (uiRef.current.destination !== "threads") {
        await uiRef.current.navigateTo("threads").catch(() => false);
      }
      uiRef.current.openInspector("files");
      lastThreadRef.current = thread.id;
      setLaunchFile(target.path);
      hydratedRef.current = true;
      setHydrated(true);
    };

    void hydrate();
  }, [fallbackHome, report, runtimeFailed, settled, state]);

  // 3a. A Session switch inside this window becomes the persisted target.
  useEffect(() => {
    if (!hydratedRef.current) return;
    const id = state.selectedThreadId;
    if (id === lastThreadRef.current) return;
    lastThreadRef.current = id;
    if (!id) return;
    const next: WindowTarget = { kind: "session", id };
    if (targetKey(targetRef.current ?? HOME_TARGET) === targetKey(next)) return;
    persist(next);
    setLaunchFile(null);
  }, [persist, state.selectedThreadId]);

  // A frozen shell records its unreadable Session as home for the next launch.
  useEffect(() => {
    if (!hydratedRef.current) return;
    if (report?.target.kind !== "session") return;
    if (state.unreadableThreadId !== report.target.id) return;
    if (targetRef.current?.kind === "home") return;
    persist(HOME_TARGET);
  }, [persist, report, state.unreadableThreadId]);

  // 3b. A file switch in the workbench becomes the persisted target.
  const recognizeActiveFile = useCallback(
    (path: string | null) => {
      if (!hydratedRef.current) return;
      if (path) {
        const next: WindowTarget = { kind: "file", path };
        if (
          targetRef.current !== null &&
          targetKey(targetRef.current) === targetKey(next)
        ) {
          return;
        }
        persist(next);
        return;
      }
      if (targetRef.current?.kind !== "file") return;
      const threadId = controllerRef.current.state.selectedThreadId;
      if (!threadId) {
        persist(HOME_TARGET);
        return;
      }
      const next: WindowTarget = { kind: "session", id: threadId };
      if (
        targetRef.current !== null &&
        targetKey(targetRef.current) === targetKey(next)
      ) {
        return;
      }
      persist(next);
    },
    [persist],
  );

  return {
    hydrated,
    report,
    launchFile,
    activeTarget,
    recognizeActiveFile,
  };
}
