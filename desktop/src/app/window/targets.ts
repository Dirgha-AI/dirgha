/**
 * What a window is showing (DESK-27).
 *
 * A window owns exactly one target — a Session, a file, or the empty home
 * surface. The target is the dedupe key for the lifecycle manager: asking
 * for a target that is already open must focus that window, never open a
 * duplicate. Paths are normalized here once so "src/" and "src" (and
 * "C:\\Repo\\src" and "c:/repo/src") are the same target.
 */

export type WindowTarget =
  | { kind: "session"; id: string }
  | { kind: "file"; path: string }
  | { kind: "home" };

export const HOME_TARGET: WindowTarget = { kind: "home" };

/** Trailing separators are noise; backslashes are displayed as slashes. */
export function normalizeTargetPath(path: string): string {
  const trimmed = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : path.trim();
}

/** Drive-letter paths compare case-insensitively, as the host does. The
 * key is only for comparison; the target keeps the path as reported. */
function pathKey(path: string): string {
  return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
}

/** The target with whitespace and separators normalized, or null when the
 * caller passed an empty id/path (fail closed: no blank-session windows). */
export function normalizeWindowTarget(
  target: WindowTarget,
): WindowTarget | null {
  if (target.kind === "session") {
    const id = target.id.trim();
    return id.length > 0 ? { kind: "session", id } : null;
  }
  if (target.kind === "file") {
    const path = normalizeTargetPath(target.path);
    return path.length > 0 ? { kind: "file", path } : null;
  }
  if (target.kind === "home") return HOME_TARGET;
  return null;
}

/** Stable comparison key, or "" when the target is not usable. */
export function targetKey(target: WindowTarget): string {
  const normalized = normalizeWindowTarget(target);
  if (!normalized) return "";
  if (normalized.kind === "session") return `session:${normalized.id}`;
  if (normalized.kind === "file") return `file:${pathKey(normalized.path)}`;
  return "home";
}

/** Human-readable target for window lists and confirmation copy. */
export function describeTarget(target: WindowTarget): string {
  if (target.kind === "session") return `Session ${target.id}`;
  if (target.kind === "file") return target.path;
  return "Home";
}

/** The short kind label shown beside a window's target. */
export function targetKindLabel(target: WindowTarget): string {
  if (target.kind === "session") return "Session";
  if (target.kind === "file") return "File";
  return "Home";
}

/** Native window title for a target. */
export function windowTitleFor(target: WindowTarget): string {
  if (target.kind === "session") return `Dirgha — Session ${target.id}`;
  if (target.kind === "file") {
    const name = target.path.split("/").filter(Boolean).pop() ?? target.path;
    return `Dirgha — ${name}`;
  }
  return "Dirgha";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a persisted target. Unknown kinds and empty ids are rejected
 * instead of being guessed into a window. */
export function parseWindowTarget(value: unknown): WindowTarget | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  if (value.kind === "home") return HOME_TARGET;
  if (value.kind === "session" && typeof value.id === "string") {
    return normalizeWindowTarget({ kind: "session", id: value.id });
  }
  if (value.kind === "file" && typeof value.path === "string") {
    return normalizeWindowTarget({ kind: "file", path: value.path });
  }
  return null;
}
