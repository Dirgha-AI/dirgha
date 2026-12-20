/** Safe release-notes surface for the Updates card. */

import type { ReleaseEntry } from "./updateChannel";
import { releaseNotesView } from "./releaseNotes";

/**
 * Renders release notes from a release entry. All notes text is rendered as
 * React text nodes (escaped by React); there is deliberately no
 * `dangerouslySetInnerHTML` path, and the outbound link is only emitted for a
 * URL that passed `isSafeReleaseNotesUrl`.
 */
export function ReleaseNotes({ release }: { release: ReleaseEntry }) {
  const view = releaseNotesView(release);
  if (!view) return null;
  return (
    <section
      aria-label={`Release notes for ${view.version}`}
      data-testid="release-notes"
    >
      <h3>{"What's new in "}{view.version}</h3>
      {view.body ? (
        <p style={{ whiteSpace: "pre-wrap" }}>{view.body}</p>
      ) : null}
      {view.notesUrl ? (
        <a href={view.notesUrl} target="_blank" rel="noopener noreferrer">
          Read the release notes for {view.version}
        </a>
      ) : null}
      {!view.body && !view.notesUrl ? (
        <p>{"No release notes are available for this version."}</p>
      ) : null}
    </section>
  );
}
