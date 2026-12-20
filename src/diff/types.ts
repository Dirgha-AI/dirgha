/**
 * Diff review model.
 *
 * Pure data shapes shared by the diff collector, the deterministic text
 * renderer, the `/diff` slash command and the Ink diff view component.
 * Nothing in this module performs I/O.
 */

export type DiffScope = 'working' | 'branch' | 'last-turn';

export type DiffLayout = 'auto' | 'unified' | 'split';

export type DiffFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'unknown';

export type DiffLineKind = 'context' | 'add' | 'del' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  binary?: boolean;
  /** True when the collector or renderer omitted content for this file. */
  truncated?: boolean;
  /** Optional human-readable note shown under the file header. */
  note?: string;
}

export interface DiffSnapshot {
  scope: DiffScope;
  /** Base ref used for `branch` scope (when resolved). */
  base?: string;
  files: DiffFile[];
  /** Set when there are no files but the view has an honest explanation. */
  emptyReason?: string;
  /** Set when the command was run outside a git work tree. */
  notRepo?: boolean;
  /** Set when collection failed (e.g. unknown base ref). */
  error?: string;
  /** True when the raw patch exceeded the collector's line cap. */
  truncated?: boolean;
  /** Number of raw patch lines omitted by the collector. */
  omittedLines?: number;
}
