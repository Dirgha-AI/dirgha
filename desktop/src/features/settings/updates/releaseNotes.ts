/**
 * Release-notes view model for the desktop Updates card.
 *
 * Release notes are untrusted input: the manifest only carries a `notesUrl`
 * and plain release feeds may carry an inline `notes` string. This module
 * turns either into a strictly validated HTTPS link plus a plain-text body,
 * and the React surface renders both as text/attribute nodes — never as HTML.
 */

import type { ReleaseEntry } from "./updateChannel";

export interface ReleaseNotesView {
  version: string;
  /** Validated HTTPS URL from the verified manifest (or a plain feed URL). */
  notesUrl: string | null;
  /** Untrusted plain text; callers must render it as a text node, never HTML. */
  body: string | null;
}

/**
 * Same URL contract as the manifest validator: absolute HTTPS, no embedded
 * credentials and no fragment. Anything else (javascript:, data:, http:) is
 * refused so it can never become an anchor `href`.
 */
export function isSafeReleaseNotesUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() !== value || value === "") {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

/**
 * Derive the release-notes surface for a release. The verified manifest's
 * `notesUrl` wins; a plain feed entry may still point at an HTTPS page. Inline
 * notes are only exposed as text, and never duplicated when they are just the
 * feed's URL.
 */
export function releaseNotesView(
  release: ReleaseEntry | null | undefined,
): ReleaseNotesView | null {
  if (!release) return null;
  const rawNotes = typeof release.notes === "string" ? release.notes.trim() : "";
  const manifestUrl = release.manifest?.notesUrl;
  const notesUrl = isSafeReleaseNotesUrl(manifestUrl)
    ? manifestUrl
    : isSafeReleaseNotesUrl(rawNotes)
      ? rawNotes
      : null;
  const body =
    rawNotes !== "" && rawNotes !== manifestUrl && rawNotes !== notesUrl
      ? rawNotes
      : null;
  return { version: release.version, notesUrl, body };
}
