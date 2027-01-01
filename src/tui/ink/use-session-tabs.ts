/**
 * useSessionTabs — React glue around the persisted `SessionTabs` model
 * (`src/tui/session-tabs.ts`) for the TUI.
 *
 * On mount it restores the persisted tab set (`~/.dirgha/session-tabs.json`),
 * makes sure the current session has a tab, and saves on every change.
 * Actions return the tab that became active so the caller can switch the
 * live session to it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  loadSessionTabs,
  renderSessionTabs,
  saveSessionTabs,
  SessionTabs,
  type SessionTab,
} from "../session-tabs.js";

export interface SessionTabsController {
  tabs: SessionTab[];
  activeId: string | null;
  /** One-line strip: `1:main*  2:review`. */
  strip: string;
  /** Open a fresh tab with a new session id and focus it. */
  openNew(name?: string): SessionTab | null;
  /** Focus an existing session (opening a tab for it when needed). */
  openSession(name: string, sessionId: string): SessionTab | null;
  /** Move the focus by delta (wraps); returns the newly active tab. */
  cycle(delta: number): SessionTab | null;
  /** Close the active tab; returns the tab that becomes active, if any. */
  closeActive(): SessionTab | null;
}

export function useSessionTabs(currentSessionId: string): SessionTabsController {
  const modelRef = useRef<SessionTabs | null>(null);
  const [tabs, setTabs] = useState<SessionTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [strip, setStrip] = useState("");

  const sync = useCallback((model: SessionTabs): void => {
    setTabs(model.list());
    setActiveId(model.active()?.id ?? null);
    setStrip(renderSessionTabs(model));
    void saveSessionTabs(model).catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadSessionTabs().then((model) => {
      if (cancelled) return;
      modelRef.current = model;
      try {
        model.open("main", currentSessionId);
      } catch {
        /* tab limit reached: keep the restored set as is */
      }
      sync(model);
    });
    return () => {
      cancelled = true;
    };
  }, [currentSessionId, sync]);

  const openNew = useCallback(
    (name?: string): SessionTab | null => {
      const model = modelRef.current;
      if (!model) return null;
      try {
        const tab = model.open(name ?? `session ${model.size + 1}`);
        sync(model);
        return tab;
      } catch {
        return null;
      }
    },
    [sync],
  );

  const openSession = useCallback(
    (name: string, sessionId: string): SessionTab | null => {
      const model = modelRef.current;
      if (!model) return null;
      try {
        const tab = model.open(name, sessionId);
        sync(model);
        return tab;
      } catch {
        return null;
      }
    },
    [sync],
  );

  const cycle = useCallback(
    (delta: number): SessionTab | null => {
      const model = modelRef.current;
      if (!model) return null;
      const list = model.list();
      if (list.length === 0) return null;
      const active = model.active();
      const index = list.findIndex((t) => t.id === active?.id);
      const target = list[(index + delta + list.length) % list.length]!;
      const tab = model.switchTo(target.id);
      sync(model);
      return tab;
    },
    [sync],
  );

  const closeActive = useCallback((): SessionTab | null => {
    const model = modelRef.current;
    if (!model) return null;
    const active = model.active();
    if (!active) return null;
    const { active: next } = model.close(active.id);
    sync(model);
    return next;
  }, [sync]);

  return { tabs, activeId, strip, openNew, openSession, cycle, closeActive };
}
