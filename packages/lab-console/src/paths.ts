/**
 * Request path validation for the read-only console APIs.
 *
 * Artifact paths are always relative, POSIX-style, and resolved against the
 * scanned inventory. Anything absolute, drive-qualified, containing a `..`
 * segment (plain or percent-decoded) or a NUL byte is refused before any file
 * system access.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type PathRejectionReason = "missing" | "forbidden";

export type PathResolution =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: PathRejectionReason; readonly error: string; readonly message: string };

const MISSING: PathResolution = {
  ok: false,
  reason: "missing",
  error: "missing_path",
  message: "Query parameter 'path' is required.",
};

const FORBIDDEN: PathResolution = {
  ok: false,
  reason: "forbidden",
  error: "forbidden_path",
  message: "Path must be relative to the console root and must not contain traversal segments.",
};

/** Normalize a requested artifact path or explain why it is refused. */
export function resolveArtifactPath(raw: string | null): PathResolution {
  if (raw === null || raw.trim() === "") return MISSING;
  if (raw.includes("\0")) return FORBIDDEN;

  const normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.startsWith("//") || /^[A-Za-z]:/.test(normalized)) {
    return FORBIDDEN;
  }

  const segments = normalized.split("/");
  if (segments.includes("..")) return FORBIDDEN;

  const cleaned = segments.filter((segment) => segment !== "" && segment !== ".").join("/");
  return { ok: true, path: cleaned };
}
