/**
 * Wire the tray host to live shell state. The hook owns window visibility
 * (the webview's own signal) and re-syncs the tray menu, badge and tooltip on
 * every change; background Sessions are never stopped by hiding the window.
 */

import { useEffect, useRef, useState } from "react";

import {
  createTrayController,
  type TrayController,
  type TrayHost,
  type TrayState,
} from "./tray";

export interface DesktopTrayOptions {
  host: TrayHost;
  activeSessions: number;
  unread: number;
  canCreateSession: boolean;
  onShowWindow(): void;
  onNewSession(): void;
  onQuit(): void;
}

export function useDesktopTray(options: DesktopTrayOptions): {
  windowVisible: boolean;
  backgrounded: boolean;
} {
  const [windowVisible, setWindowVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const controllerRef = useRef<TrayController | null>(null);
  const handlersRef = useRef(options);
  handlersRef.current = options;

  const state: TrayState = {
    windowVisible,
    activeSessions: options.activeSessions,
    unread: options.unread,
    canCreateSession: options.canCreateSession,
  };
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const onChange = () =>
      setWindowVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  useEffect(() => {
    const controller = createTrayController(options.host, {
      showWindow: () => handlersRef.current.onShowWindow(),
      newSession: () => handlersRef.current.onNewSession(),
      quit: () => handlersRef.current.onQuit(),
    });
    controllerRef.current = controller;
    controller.sync(stateRef.current);
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, [options.host]);

  useEffect(() => {
    controllerRef.current?.sync(state);
  });

  return { windowVisible, backgrounded: !windowVisible };
}
