/**
 * The desktop window host boundary.
 *
 * The native shell (Tauri) owns windows, displays and durable storage; this
 * module keeps the decisions in TypeScript so they can be tested against a
 * fake host. Every adapter is injected: nothing here touches a real window or
 * the real filesystem.
 */

/** Geometry in logical screen pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One display as the host window manager reports it. */
export interface DisplayInfo {
  id: string;
  /** The part of the display windows may occupy (excludes taskbars). */
  workArea: Rect;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the host persists for one window between launches. */
export interface WindowState {
  bounds: WindowBounds;
  maximized: boolean;
  /** The display the window was last on, when the host reports one. */
  displayId: string | null;
}

/** Small durable storage: localStorage in the web shell, a store in the
 * native host. */
export interface StateStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * The narrowest window the native host allows. The web shell is laid out
 * from `MIN_SHELL_WIDTH` (320) in `../layout`, below this, so an embedded or
 * resized web view stays usable even where the native window cannot shrink.
 */
export const MIN_WINDOW_WIDTH = 360;

export const DEFAULT_WINDOW_WIDTH = 1440;

export const DEFAULT_WINDOW_HEIGHT = 900;

export const WINDOW_STATE_KEY = "dirgha.desktop.windowState";

export const SESSION_STATE_KEY = "dirgha.desktop.session";
