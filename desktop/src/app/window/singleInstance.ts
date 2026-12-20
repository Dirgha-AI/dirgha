/**
 * One Dirgha per user session: the second launch hands its request to the
 * running instance and focuses its window instead of opening a duplicate.
 *
 * The host (the native shell) owns the lock, the windows and the IPC; this
 * module decides what a launch means and who receives it, so the behavior is
 * testable with a fake app.
 */

/** What a launch asks the app to do. */
export type LaunchRequest =
  | { kind: "open"; paths: string[] }
  | { kind: "deep-link"; url: string; paths: string[] };

function pathsFromUrl(url: string): string[] {
  try {
    const parsed = new URL(url);
    const paths = [
      ...parsed.searchParams.getAll("path"),
      ...parsed.searchParams.getAll("folder"),
      ...parsed.searchParams.getAll("file"),
    ].filter((path) => path.length > 0);
    if (paths.length > 0) return paths;
    const pathname = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
    return pathname.length > 0 ? [pathname] : [];
  } catch {
    return [];
  }
}

function unique(paths: readonly string[]): string[] {
  return [...new Set(paths)];
}

/** Read a launch's argv (without the executable) into one request. Paths are
 * kept as given; the host resolves them against the launch directory. */
export function parseLaunchRequest(
  argv: readonly string[],
  scheme = "dirgha",
): LaunchRequest {
  const paths: string[] = [];
  let url: string | null = null;
  for (const argument of argv) {
    if (argument.length === 0) continue;
    if (url === null && argument.toLowerCase().startsWith(`${scheme}://`)) {
      url = argument;
      paths.push(...pathsFromUrl(argument));
    } else if (!argument.startsWith("-")) {
      paths.push(argument);
    }
  }
  return url
    ? { kind: "deep-link", url, paths: unique(paths) }
    : { kind: "open", paths: unique(paths) };
}

/** The native app, as this module needs it. A Tauri adapter implements it
 * with the single-instance plugin; tests implement it with a fake. */
export interface SingleInstanceHost {
  /** True when this process owns the instance lock. */
  acquireLock(): boolean;
  focusMainWindow(): boolean;
  /** Create the first window for a request. */
  openMainWindow(request: LaunchRequest): void;
  /** Hand a request to the already running window. */
  deliverToMainWindow(request: LaunchRequest): void;
  /** Send a request to the running instance over IPC; false when no
   * instance is listening (for example during its startup). */
  forwardToRunningInstance(request: LaunchRequest): boolean;
  /** Subscribe to requests forwarded by later launches. Returns an
   * unsubscribe function. */
  onSecondInstance(listener: (request: LaunchRequest) => void): () => void;
}

export interface SingleInstanceStart {
  role: "primary" | "secondary";
  request: LaunchRequest;
  /** Secondary only: the running instance took the request. */
  forwarded: boolean;
}

/**
 * Claim the instance lock or hand this launch to the owner.
 *
 * The primary instance opens its first window and listens for later
 * launches; a secondary instance never opens a window, it forwards its
 * request and (if forwarding was not possible) at least raises the existing
 * window.
 */
export function startSingleInstance(
  host: SingleInstanceHost,
  argv: readonly string[],
): SingleInstanceStart {
  const request = parseLaunchRequest(argv);
  if (host.acquireLock()) {
    host.onSecondInstance((forwarded) => {
      host.focusMainWindow();
      host.deliverToMainWindow(forwarded);
    });
    host.openMainWindow(request);
    return { role: "primary", request, forwarded: false };
  }
  const forwarded = host.forwardToRunningInstance(request);
  if (!forwarded) host.focusMainWindow();
  return { role: "secondary", request, forwarded };
}
