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

import {
  buildTraySnapshot,
  type TrayCommand,
  type TraySnapshot,
} from "./os/trayModel";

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

/**
 * The native host injected by the Rust shell (`notifications.rs` INIT_SCRIPT)
 * exposes the newer OS tray contract: `apply(TraySnapshot)` + `onAction`. Map
 * the legacy TrayHost calls onto it so the shell keeps working with the
 * injected host instead of throwing `setMenu is not a function`.
 */
interface NativeTrayHost {
  apply(snapshot: TraySnapshot): Promise<unknown> | unknown;
  onAction(
    listener: (command: TrayCommand) => void,
  ): (() => void) | Promise<() => void>;
}

function createNativeTrayHostAdapter(native: NativeTrayHost): TrayHost {
  const listeners = new Set<(action: TrayAction) => void>();
  let windowVisible = true;
  let unread = 0;
  let canCreateSession = false;
  let stopped = false;
  let stopNative: (() => void) | null = null;

  try {
    const subscription = native.onAction((command) => {
      if (stopped) return;
      const action: TrayAction | null =
        command.type === "show-window"
          ? "show"
          : command.type === "new-session"
            ? "new-session"
            : command.type === "quit"
              ? "quit"
              : null;
      if (!action) return;
      for (const listener of listeners) listener(action);
    });
    if (typeof subscription === "function") {
      stopNative = subscription;
    } else if (subscription && typeof subscription.then === "function") {
      void subscription
        .then((cleanup) => {
          if (stopped) cleanup();
          else stopNative = cleanup;
        })
        .catch(() => undefined);
    }
  } catch {
    stopNative = null;
  }

  const apply = () => {
    const snapshot = buildTraySnapshot({
      windowVisible,
      sessions: [],
      unread,
      canCreateSession,
      trayHostPresent: true,
    });
    try {
      void Promise.resolve(native.apply(snapshot)).catch(() => undefined);
    } catch {
      // A refused tray update must never take down the shell.
    }
  };

  return {
    setMenu(items) {
      const show = items.find((item) => item.action === "show");
      if (show) windowVisible = !show.enabled;
      const next = items.find((item) => item.action === "new-session");
      if (next) canCreateSession = next.enabled;
      apply();
    },
    setBadge(count) {
      unread = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      apply();
    },
    setTooltip() {
      // Tooltip text is derived from the snapshot by the native tray model.
    },
    onAction(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    quit() {
      stopped = true;
      try {
        stopNative?.();
      } catch {
        // ignore cleanup errors
      }
      stopNative = null;
    },
  };
}

/** The shell's tray when injected, otherwise a host that does nothing. */
export function resolveTrayHost(scope: unknown = globalThis): TrayHost {
  const injected = (scope as DesktopHostScope | null)?.__DIRGHA_DESKTOP__?.tray as
    | unknown;
  if (injected && typeof injected === "object") {
    if (typeof (injected as TrayHost).setMenu === "function") {
      return injected as TrayHost;
    }
    const native = injected as Partial<NativeTrayHost>;
    if (
      typeof native.apply === "function" &&
      typeof native.onAction === "function"
    ) {
      return createNativeTrayHostAdapter(native as NativeTrayHost);
    }
  }
  return createNoopTrayHost();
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
