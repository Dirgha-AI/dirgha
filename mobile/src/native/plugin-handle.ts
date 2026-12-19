/**
 * Shared helper for native plugin listener handles.
 *
 * Capacitor plugins return either a handle object or a promise of one. Cleanup
 * should be synchronous when the handle is already available so callers can
 * observe the listener being removed immediately, and best-effort otherwise.
 */

export interface PluginListenerHandle {
  remove(): Promise<void> | void;
}

export type PluginListenerHandleLike =
  | PluginListenerHandle
  | Promise<PluginListenerHandle>
  | null
  | undefined;

export function removePluginListener(handle: PluginListenerHandleLike): void {
  if (!handle) return;
  if (typeof (handle as Promise<PluginListenerHandle>).then === "function") {
    void (handle as Promise<PluginListenerHandle>)
      .then((resolved) => resolved?.remove())
      .catch(() => {
        /* listener cleanup is best effort */
      });
    return;
  }
  try {
    void (handle as PluginListenerHandle).remove();
  } catch {
    /* listener cleanup is best effort */
  }
}
