/**
 * Tray and background-session coordination.
 *
 * The native tray is a host capability: the desktop shell injects a `TrayHost`
 * (`window.__DIRGHA_DESKTOP__.tray`), the browser gets a no-op, and tests get
 * an in-memory one. Everything the menu shows and every action it dispatches
 * is decided here, so the behaviour is testable without a window manager.
 *
 * Hiding the window never stops a Session: runs belong to the App Server, not
 * to the webview's visibility. Quitting is the only action that ends them.
 */

export type TrayAction = "show" | "new-session" | "quit";

export interface TrayMenuItem {
  action: TrayAction;
  label: string;
  enabled: boolean;
}

export interface TrayHost {
  setMenu(items: readonly TrayMenuItem[]): void;
  setBadge(count: number): void;
  setTooltip(text: string): void;
  onAction(listener: (action: TrayAction) => void): () => void;
  /** End the process; absent in hosts that cannot quit from the tray. */
  quit?(): void;
}

export interface TrayState {
  windowVisible: boolean;
  activeSessions: number;
  unread: number;
  canCreateSession: boolean;
}

export const EMPTY_TRAY_STATE: TrayState = {
  windowVisible: true,
  activeSessions: 0,
  unread: 0,
  canCreateSession: false,
};

export function trayMenu(state: TrayState): TrayMenuItem[] {
  return [
    {
      action: "show",
      label: "Show Dirgha",
      // Nothing to show when the window is already in front.
      enabled: !state.windowVisible,
    },
    {
      action: "new-session",
      label: "New Session",
      enabled: state.canCreateSession,
    },
    { action: "quit", label: "Quit Dirgha", enabled: true },
  ];
}

export function trayTooltip(state: TrayState): string {
  const running =
    state.activeSessions > 0
      ? ` · ${state.activeSessions} session${state.activeSessions === 1 ? "" : "s"} running`
      : "";
  const unread = state.unread > 0 ? ` · ${state.unread} unread` : "";
  return `Dirgha${running}${unread}`;
}

export interface TrayHandlers {
  showWindow(): void;
  newSession(): void;
  quit(): void;
}

export interface TrayController {
  sync(state: TrayState): void;
  current(): TrayState;
  dispose(): void;
}

export function createTrayController(
  host: TrayHost,
  handlers: TrayHandlers,
): TrayController {
  let state = EMPTY_TRAY_STATE;
  let synced = false;
  const unsubscribe = host.onAction((action) => {
    switch (action) {
      case "show":
        handlers.showWindow();
        break;
      case "new-session":
        if (state.canCreateSession) handlers.newSession();
        break;
      case "quit":
        host.quit?.();
        handlers.quit();
        break;
    }
  });
  return {
    sync(next) {
      if (
        synced &&
        next.windowVisible === state.windowVisible &&
        next.activeSessions === state.activeSessions &&
        next.unread === state.unread &&
        next.canCreateSession === state.canCreateSession
      ) {
        return;
      }
      synced = true;
      state = next;
      host.setMenu(trayMenu(state));
      host.setBadge(state.unread);
      host.setTooltip(trayTooltip(state));
    },
    current() {
      return state;
    },
    dispose() {
      unsubscribe();
    },
  };
}

export type SessionRunState =
  | "running"
  | "queued"
  | "waiting-approval"
  | "idle"
  | "finished"
  | "failed";

export interface BackgroundSession {
  id: string;
  state: SessionRunState;
}

const LIVE_STATES: ReadonlySet<SessionRunState> = new Set([
  "running",
  "queued",
  "waiting-approval",
]);

export function activeSessionCount(
  sessions: readonly BackgroundSession[],
): number {
  return sessions.filter((session) => LIVE_STATES.has(session.state)).length;
}

/**
 * Whether a Session keeps working. Hiding the window changes nothing; only a
 * quit ends a live run (and even then the App Server finishes or is stopped
 * by the host, not by this predicate).
 */
export function shouldKeepRunning(
  session: BackgroundSession,
  context: { windowVisible: boolean; quitting: boolean },
): boolean {
  if (context.quitting) return false;
  return LIVE_STATES.has(session.state);
}

export interface DesktopHostScope {
  __DIRGHA_DESKTOP__?: {
    tray?: TrayHost;
  };
}

export function createNoopTrayHost(): TrayHost {
  return {
    setMenu: () => undefined,
    setBadge: () => undefined,
    setTooltip: () => undefined,
    onAction: () => () => undefined,
  };
}

/** The shell's tray when injected, otherwise a host that does nothing. */
export function resolveTrayHost(scope: unknown = globalThis): TrayHost {
  return (scope as DesktopHostScope | null)?.__DIRGHA_DESKTOP__?.tray ?? createNoopTrayHost();
}

/** In-memory tray for tests and previews. */
export interface FakeTrayHost extends TrayHost {
  readonly menu: readonly TrayMenuItem[];
  readonly badge: number;
  readonly tooltip: string;
  readonly actionListeners: number;
  press(action: TrayAction): void;
  readonly quitCalls: number;
}

export function createFakeTrayHost(): FakeTrayHost {
  const listeners = new Set<(action: TrayAction) => void>();
  let menu: readonly TrayMenuItem[] = [];
  let badge = 0;
  let tooltip = "";
  let quitCalls = 0;
  return {
    get menu() {
      return menu;
    },
    get badge() {
      return badge;
    },
    get tooltip() {
      return tooltip;
    },
    get quitCalls() {
      return quitCalls;
    },
    get actionListeners() {
      return listeners.size;
    },
    setMenu(items) {
      menu = items;
    },
    setBadge(count) {
      badge = count;
    },
    setTooltip(text) {
      tooltip = text;
    },
    onAction(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    quit() {
      quitCalls += 1;
    },
    press(action) {
      for (const listener of listeners) listener(action);
    },
  };
}
