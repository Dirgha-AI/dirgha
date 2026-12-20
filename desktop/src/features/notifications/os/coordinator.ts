/**
 * End-to-end coordinator for the OS delivery and tray lane.
 *
 * Resolves the adapters once from the injected scope, records every
 * notification attempt for the in-app center whatever the OS answered,
 * forwards resolved deep links, and keeps the tray snapshot in step with
 * shell state. A missing host surfaces as `available: false` and every call
 * returns the adapter's honest unsupported result.
 */

import type { OsNotificationRequest } from "../types";
import { resolveOsNotificationAdapter } from "./adapter";
import type { DeepLinkPayload } from "./deepLink";
import { resolveTrayAdapter, type TrayAdapter, type TraySyncResult } from "./trayAdapter";
import type { BackgroundSession, TrayCommand, TraySnapshot } from "./trayModel";
import type {
  OsClickResolution,
  OsDeliveryResult,
  OsDismissResult,
  OsNotificationsAdapter,
} from "./types";

export interface DesktopOsHosts {
  notifications: OsNotificationsAdapter;
  tray: TrayAdapter;
}

export function resolveDesktopOsHosts(scope: unknown = globalThis): DesktopOsHosts {
  return {
    notifications: resolveOsNotificationAdapter(scope),
    tray: resolveTrayAdapter(scope),
  };
}

export interface TrayShellState {
  windowVisible: boolean;
  sessions: readonly BackgroundSession[];
  unread: number;
  canCreateSession: boolean;
}

export interface DesktopOsCoordinatorOptions {
  /**
   * Called for every notify attempt, whatever the OS answered, so the in-app
   * center records the signal even when the OS refused or is absent.
   */
  onRecord?(request: OsNotificationRequest, result: OsDeliveryResult): void;
  /** Called after each tray sync with the honest applied/unsupported/failed result. */
  onTraySync?(result: TraySyncResult): void;
}

export interface DesktopOsCoordinator {
  readonly available: { notifications: boolean; tray: boolean };
  notify(request: OsNotificationRequest): Promise<OsDeliveryResult>;
  dismiss(id: string): Promise<OsDismissResult>;
  syncTray(state: TrayShellState): Promise<TraySyncResult>;
  tray(): TraySnapshot;
  onClick(listener: (resolution: OsClickResolution) => void): () => void;
  onDeepLink(listener: (payload: DeepLinkPayload, id: string) => void): () => void;
  onTrayCommand(listener: (command: TrayCommand) => void): () => void;
  dispose(): void;
}

export function createDesktopOsCoordinator(
  hosts: DesktopOsHosts,
  options: DesktopOsCoordinatorOptions = {},
): DesktopOsCoordinator {
  const trayListeners = new Set<(command: TrayCommand) => void>();
  const offTray = hosts.tray.onAction((command) => {
    for (const listener of trayListeners) listener(command);
  });

  return {
    available: {
      notifications: hosts.notifications.hostPresent,
      tray: hosts.tray.hostPresent,
    },
    async notify(request) {
      const result = await hosts.notifications.show(request);
      options.onRecord?.(request, result);
      return result;
    },
    dismiss(id) {
      return hosts.notifications.dismiss(id);
    },
    async syncTray(state) {
      const result = await hosts.tray.sync(state);
      options.onTraySync?.(result);
      return result;
    },
    tray() {
      return hosts.tray.snapshot();
    },
    onClick(listener) {
      return hosts.notifications.onClick(listener);
    },
    onDeepLink(listener) {
      return hosts.notifications.onClick((resolution) => {
        if (resolution.kind === "deep-link") {
          listener(resolution.link, resolution.id);
        }
      });
    },
    onTrayCommand(listener) {
      trayListeners.add(listener);
      return () => {
        trayListeners.delete(listener);
      };
    },
    dispose() {
      trayListeners.clear();
      offTray();
      hosts.tray.dispose();
    },
  };
}
